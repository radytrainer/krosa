import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { OwnerDeletionResult } from '@ssrs/database';
import type { GenerationDeletionCounts, GenerationDeletionPreview } from '@ssrs/shared';
import { AuthService } from '../auth/auth.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { SessionService } from '../auth/session.service.js';
import { mapOwnerFunctionError } from '../common/owner-function-errors.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';

/** Deletion runs in one owner-function call; give it room beyond Prisma's 5 s default. */
const DELETION_TX = { maxWait: 10_000, timeout: 60_000 } as const;

const NOT_FOUND = 'Generation not found';

type CountRow = { [K in keyof GenerationDeletionCounts]: bigint | number } & { busy: boolean };

/**
 * Deleting an archived generation for good (docs/decisions.md GL). The deletion itself is the
 * owner function ssrs_delete_generation (migration 20261204120000_generation_lifecycle), which
 * re-checks archived / busy under the roster lock and writes the one `generation.deleted` audit.
 */
@Injectable()
export class GenerationDeletionService {
  private readonly logger = new Logger('DeletionService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
  ) {}

  async preview(id: string): Promise<GenerationDeletionPreview> {
    const generation = await this.prisma.client.generation.findUnique({
      where: { id },
      select: { id: true, code: true, status: true },
    });
    if (!generation) throw new NotFoundException({ code: 'NOT_FOUND', message: NOT_FOUND });
    const [row] = await this.prisma.client.$queryRaw<CountRow[]>`
      WITH t AS (SELECT id FROM terms WHERE generation_id = ${id}::uuid),
           src AS (SELECT id FROM google_sheet_sources WHERE generation_id = ${id}::uuid),
           o AS (SELECT id FROM course_offerings WHERE generation_id = ${id}::uuid),
           st AS (SELECT id, user_id FROM students WHERE generation_id = ${id}::uuid),
           j AS (SELECT id, finished_at FROM sync_jobs
                  WHERE generation_id = ${id}::uuid
                     OR source_id IN (SELECT id FROM src) OR term_id IN (SELECT id FROM t))
      SELECT
        (SELECT count(*) FROM t) AS terms,
        (SELECT count(*) FROM o) AS offerings,
        (SELECT count(*) FROM assessment_criteria WHERE offering_id IN (SELECT id FROM o)) AS criteria,
        (SELECT count(*) FROM grading_schemes WHERE offering_id IN (SELECT id FROM o)) AS schemes,
        (SELECT count(*) FROM grading_scheme_items WHERE offering_id IN (SELECT id FROM o)) AS "schemeItems",
        (SELECT count(*) FROM st) AS students,
        (SELECT count(*) FROM st) AS users,
        (SELECT count(*) FROM auth_sessions WHERE user_id IN (SELECT user_id FROM st)) AS sessions,
        (SELECT count(*) FROM student_terms WHERE generation_id = ${id}::uuid) AS "studentTerms",
        (SELECT count(*) FROM student_term_issues WHERE term_id IN (SELECT id FROM t)) AS "studentIssues",
        (SELECT count(*) FROM enrollments WHERE offering_id IN (SELECT id FROM o)) AS enrollments,
        (SELECT count(*) FROM assessment_scores WHERE offering_id IN (SELECT id FROM o)) AS scores,
        (SELECT count(*) FROM assessment_score_revisions r JOIN assessment_scores s ON s.id = r.score_id
          WHERE s.offering_id IN (SELECT id FROM o)) AS "scoreRevisions",
        (SELECT count(*) FROM src) AS sources,
        (SELECT count(*) FROM sheet_tab_mappings WHERE source_id IN (SELECT id FROM src)) AS "tabMappings",
        (SELECT count(*) FROM sheet_column_mappings c JOIN sheet_tab_mappings m ON m.id = c.tab_mapping_id
          WHERE m.source_id IN (SELECT id FROM src)) AS "columnMappings",
        (SELECT count(*) FROM sheet_previews WHERE source_id IN (SELECT id FROM src)) AS previews,
        (SELECT count(*) FROM j) AS "syncJobs",
        (SELECT count(*) FROM sync_errors WHERE job_id IN (SELECT id FROM j)) AS "syncErrors",
        (SELECT count(*) FROM term_classes WHERE term_id IN (SELECT id FROM t)) AS "termClasses",
        (SELECT count(*) FROM term_programs WHERE term_id IN (SELECT id FROM t)) AS "termPrograms",
        (SELECT count(*) FROM grade_scales WHERE generation_id = ${id}::uuid) AS "gradeScales",
        (SELECT count(*) FROM grade_bands b JOIN grade_scales sc ON sc.id = b.scale_id
          WHERE sc.generation_id = ${id}::uuid) AS "gradeBands",
        (SELECT count(*) FROM generation_chats WHERE generation_id = ${id}::uuid) AS "chatLinks",
        (SELECT count(*) FROM chat_link_codes WHERE generation_id = ${id}::uuid) AS "chatLinkCodes",
        (SELECT count(*) FROM chat_notifications WHERE generation_id = ${id}::uuid) AS notifications,
        (SELECT count(*) FROM transcript_exports WHERE generation_id = ${id}::uuid) AS "transcriptExports",
        (SELECT count(*) FROM followup_cards WHERE student_id IN (SELECT id FROM st)) AS "followupCards",
        (SELECT count(*) FROM followup_comments m JOIN followup_cards c ON c.id = m.card_id
          WHERE c.student_id IN (SELECT id FROM st)) AS "followupComments",
        (SELECT count(*) FROM followup_attachments a JOIN followup_cards c ON c.id = a.card_id
          WHERE c.student_id IN (SELECT id FROM st) AND a.purged_at IS NULL) AS "followupFiles",
        (EXISTS (SELECT 1 FROM j WHERE finished_at IS NULL)
          OR EXISTS (SELECT 1 FROM transcript_exports
                      WHERE generation_id = ${id}::uuid AND status IN ('QUEUED', 'RUNNING'))) AS busy`;
    if (!row) throw new NotFoundException({ code: 'NOT_FOUND', message: NOT_FOUND });
    const { busy, ...raw } = row;
    const counts = Object.fromEntries(
      Object.entries(raw).map(([k, v]) => [k, Number(v)]),
    ) as unknown as GenerationDeletionCounts;
    return {
      generationId: generation.id,
      code: generation.code,
      archived: generation.status === 'ARCHIVED',
      busy,
      counts,
    };
  }

  /**
   * Checks, in order: rate limit / lockout (429), password (400 INVALID_PASSWORD), typed code
   * (422 CONFIRMATION_MISMATCH), archived (409), then the owner function (409 GENERATION_BUSY,
   * CROSS_GENERATION_DATA). Sessions of the deleted students end after commit.
   */
  async delete(
    id: string,
    confirmCode: string,
    password: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<{ deleted: true; counts: GenerationDeletionCounts }> {
    await this.auth.verifyOwnPassword(actor, password, meta);

    const generation = await this.prisma.client.generation.findUnique({
      where: { id },
      select: { code: true, status: true },
    });
    if (!generation) throw new NotFoundException({ code: 'NOT_FOUND', message: NOT_FOUND });
    if (confirmCode !== generation.code) {
      throw new UnprocessableEntityException({
        code: 'CONFIRMATION_MISMATCH',
        message: 'Type the generation code exactly as shown.',
      });
    }
    if (generation.status !== 'ARCHIVED') {
      throw new ConflictException({
        code: 'GENERATION_NOT_ARCHIVED',
        message: 'Archive the generation before deleting it.',
      });
    }

    let result: OwnerDeletionResult<GenerationDeletionCounts>;
    try {
      result = await this.prisma.client.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<{ r: OwnerDeletionResult<GenerationDeletionCounts> }[]>`
          SELECT ssrs_delete_generation(${id}::uuid, ${actor.userId}::uuid, ${meta.ip},
                                        ${meta.userAgent}, ${meta.requestId}) AS r`;
        if (!row) throw new Error('ssrs_delete_generation returned no row');
        return row.r;
      }, DELETION_TX);
    } catch (err) {
      throw mapOwnerFunctionError(err, NOT_FOUND);
    }
    // Committed: a failed announce must not turn the deletion into an error. PostgreSQL already
    // has no session rows for these accounts, so their tokens fail the next check anyway.
    try {
      await this.sessions.announce({ sessionIds: result.sessionIds, reason: 'ACCOUNT_DELETED' });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Deleted; announcing ${result.sessionIds.length} ended session(s) failed: ${reason}`,
      );
    }
    return { deleted: true, counts: result.counts };
  }
}
