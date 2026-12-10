import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@ssrs/database';
import { normalizeStudentId } from '@ssrs/shared';
import { API_ENV, type ApiEnv } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ResultsService } from '../results/results.service.js';
import {
  cursorKey,
  decodeCursor,
  encodeCursor,
  InvalidCursorError,
  type SyncCursor,
} from './integration-cursor.js';
import type {
  IntegrationStudent,
  IntegrationStudentWithMarks,
  IntegrationSyncPage,
  IntegrationSyncStudent,
} from './integration.dto.js';

/** `syncedAt` is this far before the first page's read (contract A6, decisions.md FU11). */
export const SYNCED_AT_LAG = '15 minutes';
/** Deleted students and generations are reported for one year (FU13). */
const DELETION_WINDOW = '1 year';

const STUDENT_SELECT = {
  id: true,
  userId: true,
  studentCode: true,
  fullName: true,
  firstName: true,
  lastName: true,
  gender: true,
  className: true,
  latestTermNumber: true,
  studyStatus: true,
  profileUpdatedAt: true,
  generation: { select: { code: true } },
  program: { select: { code: true, name: true } },
} satisfies Prisma.StudentSelect;

type StudentRow = Prisma.StudentGetPayload<{ select: typeof STUDENT_SELECT }>;

const generationNotFound = () =>
  new NotFoundException({ code: 'GENERATION_NOT_FOUND', message: 'Generation not found.' });
const studentNotFound = () =>
  new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found.' });

export function toIntegrationStudent(s: StudentRow): IntegrationStudent {
  return {
    studentId: s.studentCode,
    fullName: s.fullName,
    firstName: s.firstName,
    lastName: s.lastName,
    gender: s.gender,
    generationCode: s.generation.code,
    currentTerm: s.latestTermNumber === null ? null : { number: s.latestTermNumber },
    class: s.className,
    program: s.program ? { code: s.program.code, name: s.program.name } : null,
  };
}

export function toIntegrationSyncStudent(s: StudentRow): IntegrationSyncStudent {
  return {
    ...toIntegrationStudent(s),
    studyStatus: s.studyStatus,
    updatedAt: s.profileUpdatedAt.toISOString(),
  };
}

/** `%`, `_` and `\` are literal in the search text. */
export function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * The Follow-up read routes (contract A4–A7). No route returns teacher comments; only `student`
 * returns marks, and only released ones, through the same code as the student's own view.
 */
@Injectable()
export class IntegrationStudentsService {
  private readonly cursorKey: Buffer;

  constructor(
    @Inject(API_ENV) env: ApiEnv,
    private readonly prisma: PrismaService,
    private readonly results: ResultsService,
  ) {
    this.cursorKey = cursorKey(env.JWT_ACCESS_SECRET);
  }

  private async generation(code: string): Promise<{ id: string; code: string } | null> {
    if (code.length === 0 || code.length > 64) return null;
    return this.prisma.client.generation.findUnique({
      where: { code },
      select: { id: true, code: true },
    });
  }

  /** A4: ACTIVE students of the generation; exact student ID first, then by student ID. */
  async search(generationCode: string, q: string, limit: number): Promise<IntegrationStudent[]> {
    const generation = await this.generation(generationCode);
    if (!generation) throw generationNotFound();
    const pattern = likePattern(q);
    const hits = await this.prisma.client.$queryRaw<{ id: string }[]>`
      SELECT s.id
        FROM students s
       WHERE s.generation_id = ${generation.id}::uuid
         AND s.study_status = 'ACTIVE'
         AND (s.student_code ILIKE ${pattern} ESCAPE '\\' OR s.full_name ILIKE ${pattern} ESCAPE '\\')
       ORDER BY (upper(s.student_code) = upper(${q})) DESC, s.student_code
       LIMIT ${limit}`;
    if (hits.length === 0) return [];
    const rows = await this.prisma.client.student.findMany({
      where: { id: { in: hits.map((h) => h.id) } },
      select: STUDENT_SELECT,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return hits.flatMap((h) => {
      const row = byId.get(h.id);
      return row ? [toIntegrationStudent(row)] : [];
    });
  }

  /** A5: an ACTIVE student with released marks; 404 for any other status or an unknown ID. */
  async student(rawStudentId: string): Promise<IntegrationStudentWithMarks> {
    const row = await this.findStudent(rawStudentId);
    if (!row || row.studyStatus !== 'ACTIVE') throw studentNotFound();
    // The student's own view: ENROLLED in ACTIVE + VISIBLE offerings, computed from the
    // published scheme with the generation's confirmed grade scale (results.service.ts).
    const results = await this.results.forStudentUser(row.userId);
    const terms = results.terms
      .filter((t) => t.courses.length > 0)
      .map((t) => ({
        termNumber: t.number,
        subjects: t.courses.map((c) => {
          const complete = c.status === 'COMPLETE';
          return {
            subjectCode: c.courseCode,
            subjectName: c.title,
            status: complete ? ('COMPLETE' as const) : ('INCOMPLETE' as const),
            finalScore: complete ? c.finalScore : null,
            grade: complete ? c.finalGrade : null,
          };
        }),
      }));
    return { ...toIntegrationStudent(row), terms };
  }

  /** A6: one page of a generation's students, every study status, by profile_updated_at. */
  async sync(
    generationCode: string,
    query: { updatedSince?: string; cursor?: string; limit: number },
  ): Promise<IntegrationSyncPage> {
    const generation = await this.generation(generationCode);
    if (!generation) throw await this.generationGone(generationCode);

    const since = query.updatedSince ? new Date(query.updatedSince) : null;
    if (since && Number.isNaN(since.getTime())) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'Invalid updatedSince' });
    }
    const sinceIso = since?.toISOString() ?? null;

    let cursor: SyncCursor | null = null;
    if (query.cursor !== undefined) {
      try {
        cursor = decodeCursor(this.cursorKey, query.cursor, {
          generationId: generation.id,
          updatedSince: sinceIso,
        });
      } catch (err) {
        if (err instanceof InvalidCursorError) {
          throw new BadRequestException({
            code: 'INVALID_CURSOR',
            message: 'Invalid cursor. Restart paging without a cursor.',
          });
        }
        throw err;
      }
    }

    const syncedAt = cursor ? new Date(cursor.a) : await this.dbNowMinus(SYNCED_AT_LAG);
    const where: Prisma.StudentWhereInput = {
      generationId: generation.id,
      ...(since ? { profileUpdatedAt: { gt: since } } : {}),
      ...(cursor
        ? {
            OR: [
              { profileUpdatedAt: { gt: new Date(cursor.t) } },
              { profileUpdatedAt: new Date(cursor.t), id: { gt: cursor.id } },
            ],
          }
        : {}),
    };
    const rows = await this.prisma.client.student.findMany({
      where,
      orderBy: [{ profileUpdatedAt: 'asc' }, { id: 'asc' }],
      take: query.limit + 1,
      select: STUDENT_SELECT,
    });
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > query.limit && last
        ? encodeCursor(this.cursorKey, {
            v: 1,
            t: last.profileUpdatedAt.toISOString(),
            id: last.id,
            g: generation.id,
            s: sinceIso,
            a: syncedAt.toISOString(),
          })
        : null;

    return {
      students: page.map(toIntegrationSyncStudent),
      deleted: cursor ? [] : await this.deletedSince(generation.id, since),
      nextCursor,
      syncedAt: syncedAt.toISOString(),
    };
  }

  /** A7: one student, any study status; 410 when deleted in the last year; else 404. */
  async syncOne(rawStudentId: string): Promise<IntegrationSyncStudent> {
    const row = await this.findStudent(rawStudentId);
    if (row) return toIntegrationSyncStudent(row);
    const id = normalizeStudentId(rawStudentId);
    if (id.ok) {
      const [deletion] = await this.prisma.client.$queryRaw<{ deleted_at: Date }[]>`
        SELECT deleted_at FROM student_deletions
         WHERE student_code = ${id.value}
           AND deleted_at > now() - ${DELETION_WINDOW}::interval
         ORDER BY deleted_at DESC LIMIT 1`;
      if (deletion) {
        throw new HttpException(
          {
            code: 'STUDENT_DELETED',
            message: 'This student was deleted.',
            studentId: id.value,
            deletedAt: deletion.deleted_at.toISOString(),
          },
          HttpStatus.GONE,
        );
      }
    }
    throw studentNotFound();
  }

  private async findStudent(raw: string): Promise<StudentRow | null> {
    const id = normalizeStudentId(raw);
    if (!id.ok) return null;
    return this.prisma.client.student.findUnique({
      where: { studentCode: id.value },
      select: STUDENT_SELECT,
    });
  }

  /** 410 GENERATION_DELETED when the code's students were deleted in the last year; else 404. */
  private async generationGone(code: string): Promise<HttpException> {
    if (code.length === 0 || code.length > 64) return generationNotFound();
    const [row] = await this.prisma.client.$queryRaw<{ code: string; deleted_at: Date | null }[]>`
      SELECT max(generation_code::text) AS code, max(deleted_at) AS deleted_at
        FROM student_deletions
       WHERE generation_code = ${code}::citext
         AND deleted_at > now() - ${DELETION_WINDOW}::interval
         -- Only when that generation itself is gone (not a renamed code, not one student).
         AND NOT EXISTS (SELECT 1 FROM generations g WHERE g.id = student_deletions.generation_id)`;
    if (!row?.deleted_at) return generationNotFound();
    return new HttpException(
      {
        code: 'GENERATION_DELETED',
        message: 'This generation was deleted.',
        generationCode: row.code,
        deletedAt: row.deleted_at.toISOString(),
      },
      HttpStatus.GONE,
    );
  }

  /**
   * Accounts of this generation deleted after `since` (or in the last year), latest deletion per
   * student ID. By generation id, so a renamed code keeps its history. A student ID that has a
   * live account again (re-created) is left out: the live record wins.
   */
  private async deletedSince(
    generationId: string,
    since: Date | null,
  ): Promise<{ studentId: string; deletedAt: string }[]> {
    const after = since
      ? Prisma.sql`${since.toISOString()}::timestamptz`
      : Prisma.sql`now() - ${DELETION_WINDOW}::interval`;
    const rows = await this.prisma.client.$queryRaw<{ student_code: string; deleted_at: Date }[]>`
      SELECT d.student_code, max(d.deleted_at) AS deleted_at
        FROM student_deletions d
       WHERE d.generation_id = ${generationId}::uuid
         AND d.deleted_at > ${after}
         AND NOT EXISTS (SELECT 1 FROM students s WHERE s.student_code = d.student_code)
       GROUP BY d.student_code
       ORDER BY 2, 1`;
    return rows.map((r) => ({ studentId: r.student_code, deletedAt: r.deleted_at.toISOString() }));
  }

  private async dbNowMinus(interval: string): Promise<Date> {
    const [row] = await this.prisma.client.$queryRaw<{ at: Date }[]>`
      SELECT date_trunc('milliseconds', now() - ${interval}::interval) AS at`;
    if (!row) throw new Error('now() returned no row');
    return row.at;
  }
}
