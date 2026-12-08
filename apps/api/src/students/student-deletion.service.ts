import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { parseDeletionReason, type OwnerDeletionResult } from '@ssrs/database';
import {
  normalizeStudentId,
  type StudentDeletionCheck,
  type StudentDeletionCounts,
  type StudentDeletionReason,
} from '@ssrs/shared';
import type { AuthUser } from '../auth/auth.types.js';
import { SessionService } from '../auth/session.service.js';
import { mapOwnerFunctionError } from '../common/owner-function-errors.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';

const DELETION_TX = { maxWait: 10_000, timeout: 60_000 } as const;
const NOT_FOUND = 'Student not found';

/**
 * Deleting a student account created by mistake (docs/decisions.md GL): never used, not listed
 * in a current ALL roster, no sync running, generation not archived. The rule is the SQL
 * function ssrs_student_deletion_block; the deletion is the owner function ssrs_delete_student,
 * which re-checks everything under the roster lock and writes the `student.deleted` audit.
 */
@Injectable()
export class StudentDeletionService {
  private readonly logger = new Logger('DeletionService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
  ) {}

  private async load(id: string) {
    const student = await this.prisma.client.student.findUnique({
      where: { id },
      select: { id: true, studentCode: true, generation: { select: { status: true } } },
    });
    if (!student) throw new NotFoundException({ code: 'NOT_FOUND', message: NOT_FOUND });
    if (student.generation.status === 'ARCHIVED') {
      throw new ConflictException({
        code: 'GENERATION_ARCHIVED',
        message: 'This generation is archived and cannot be modified',
      });
    }
    return student;
  }

  async check(id: string): Promise<StudentDeletionCheck> {
    await this.load(id);
    const [row] = await this.prisma.client.$queryRaw<
      ({ [K in keyof StudentDeletionCounts]: bigint } & { reason: string | null })[]
    >`
      SELECT
        ssrs_student_deletion_block(s.id) AS reason,
        (SELECT count(*) FROM enrollments WHERE student_id = s.id) AS enrollments,
        (SELECT count(*) FROM assessment_scores sc JOIN enrollments e ON e.id = sc.enrollment_id
          WHERE e.student_id = s.id) AS scores,
        (SELECT count(*) FROM assessment_score_revisions r
           JOIN assessment_scores sc ON sc.id = r.score_id
           JOIN enrollments e ON e.id = sc.enrollment_id WHERE e.student_id = s.id) AS "scoreRevisions",
        (SELECT count(*) FROM student_terms WHERE student_id = s.id) AS "studentTerms",
        (SELECT count(*) FROM student_term_issues WHERE student_id = s.id) AS "studentIssues",
        (SELECT count(*) FROM auth_sessions WHERE user_id = s.user_id) AS sessions
      FROM students s WHERE s.id = ${id}::uuid`;
    if (!row) throw new NotFoundException({ code: 'NOT_FOUND', message: NOT_FOUND });
    const parsed = row.reason === null ? null : parseDeletionReason(row.reason);
    return {
      allowed: parsed === null,
      reason: (parsed?.code ?? null) as StudentDeletionReason | null,
      termNumber: parsed?.termNumber ?? null,
      counts: {
        enrollments: Number(row.enrollments),
        scores: Number(row.scores),
        scoreRevisions: Number(row.scoreRevisions),
        studentTerms: Number(row.studentTerms),
        studentIssues: Number(row.studentIssues),
        sessions: Number(row.sessions),
      },
    };
  }

  async delete(
    id: string,
    confirmStudentId: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<{ deleted: true; counts: StudentDeletionCounts }> {
    const student = await this.load(id);
    const typed = normalizeStudentId(confirmStudentId);
    if (!typed.ok || typed.value.toUpperCase() !== student.studentCode.toUpperCase()) {
      throw new UnprocessableEntityException({
        code: 'CONFIRMATION_MISMATCH',
        message: 'Type the student ID exactly as shown.',
      });
    }
    let result: OwnerDeletionResult<StudentDeletionCounts>;
    try {
      result = await this.prisma.client.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<{ r: OwnerDeletionResult<StudentDeletionCounts> }[]>`
          SELECT ssrs_delete_student(${id}::uuid, ${actor.userId}::uuid, ${meta.ip},
                                     ${meta.userAgent}, ${meta.requestId}) AS r`;
        if (!row) throw new Error('ssrs_delete_student returned no row');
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
