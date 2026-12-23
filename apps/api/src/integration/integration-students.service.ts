import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import { normalizeStudentId } from '@ssrs/shared';
import { latestStudentTerms, type LatestStudentTerm } from '@ssrs/sync';
import { PrismaService } from '../infra/prisma.service.js';
import { ResultsService } from '../results/results.service.js';
import type {
  IntegrationStudent,
  IntegrationStudentWithMarks,
  IntegrationSyncPage,
  IntegrationSyncStudent,
} from './integration.dto.js';

const STUDENT_SELECT = {
  id: true,
  userId: true,
  studentCode: true,
  fullName: true,
  firstName: true,
  lastName: true,
  gender: true,
  studyStatus: true,
  generation: { select: { code: true } },
} satisfies Prisma.StudentSelect;

type StudentRow = Prisma.StudentGetPayload<{ select: typeof STUDENT_SELECT }>;

const generationNotFound = () =>
  new NotFoundException({ code: 'GENERATION_NOT_FOUND', message: 'Generation not found.' });
const studentNotFound = () =>
  new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found.' });
const invalidCursor = () =>
  new BadRequestException({ code: 'VALIDATION_FAILED', message: 'Invalid cursor' });

/** The student object (contract A2); term, class and program from the highest `student_terms` row. */
export function toIntegrationStudent(
  s: StudentRow,
  latest: LatestStudentTerm | undefined,
): IntegrationStudent {
  return {
    studentId: s.studentCode,
    fullName: s.fullName,
    firstName: s.firstName,
    lastName: s.lastName,
    gender: s.gender,
    generationCode: s.generation.code,
    currentTerm: latest ? { number: latest.termNumber } : null,
    class: latest?.className ?? null,
    program: latest ? { code: latest.program.code, name: latest.program.name } : null,
  };
}

function toSyncStudent(
  s: StudentRow,
  latest: LatestStudentTerm | undefined,
): IntegrationSyncStudent {
  return { ...toIntegrationStudent(s, latest), studyStatus: s.studyStatus };
}

/** `%`, `_` and `\` are literal in the search text. */
export function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The opaque sync cursor: base64url of the last student ID of the page. */
export function encodeSyncCursor(studentCode: string): string {
  return Buffer.from(studentCode, 'utf8').toString('base64url');
}

/** The student ID of a cursor, or null when it is not one this server made. */
export function decodeSyncCursor(cursor: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) return null;
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  if (encodeSyncCursor(text) !== cursor) return null;
  const id = normalizeStudentId(text);
  return id.ok && id.value === text ? text : null;
}

/**
 * The Follow-up read routes (contract A3–A6). No route returns teacher comments; only `student`
 * returns marks, and only released ones, through the same code as the student's own view.
 */
@Injectable()
export class IntegrationStudentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly results: ResultsService,
  ) {}

  private async generation(code: string): Promise<{ id: string } | null> {
    if (code.length === 0 || code.length > 64) return null;
    return this.prisma.client.generation.findUnique({ where: { code }, select: { id: true } });
  }

  private async withLatest<T>(
    rows: StudentRow[],
    map: (s: StudentRow, latest: LatestStudentTerm | undefined) => T,
  ): Promise<T[]> {
    const latest = await latestStudentTerms(
      this.prisma.client,
      rows.map((r) => r.id),
    );
    return rows.map((r) => map(r, latest.get(r.id)));
  }

  /** A3: ACTIVE students of the generation; exact student ID first, then by student ID. */
  async search(generationCode: string, q: string, limit: number): Promise<IntegrationStudent[]> {
    const generation = await this.generation(generationCode);
    if (!generation) throw generationNotFound();
    const pattern = likePattern(q);
    // By generation first (generation_id index); no trigram index is needed for one generation.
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
    const ordered = hits.flatMap((h) => byId.get(h.id) ?? []);
    return this.withLatest(ordered, toIntegrationStudent);
  }

  /** A4: an ACTIVE student with released marks; 404 for any other status or an unknown ID. */
  async student(rawStudentId: string): Promise<IntegrationStudentWithMarks> {
    const row = await this.findStudent(rawStudentId);
    if (!row || row.studyStatus !== 'ACTIVE') throw studentNotFound();
    const [student] = await this.withLatest([row], toIntegrationStudent);
    if (!student) throw studentNotFound();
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
    return { ...student, terms };
  }

  /** A5: full sync, one page: every student of the generation, any status, by student ID. */
  async sync(
    generationCode: string,
    query: { cursor?: string; limit: number },
  ): Promise<IntegrationSyncPage> {
    let after: string | null = null;
    if (query.cursor !== undefined) {
      after = decodeSyncCursor(query.cursor);
      if (after === null) throw invalidCursor();
    }
    const generation = await this.generation(generationCode);
    if (!generation) throw generationNotFound();
    const rows = await this.prisma.client.student.findMany({
      where: {
        generationId: generation.id,
        ...(after !== null ? { studentCode: { gt: after } } : {}),
      },
      orderBy: { studentCode: 'asc' },
      take: query.limit + 1,
      select: STUDENT_SELECT,
    });
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      students: await this.withLatest(page, toSyncStudent),
      nextCursor: rows.length > query.limit && last ? encodeSyncCursor(last.studentCode) : null,
    };
  }

  /** A6: one student, any study status; 404 when not found. */
  async syncOne(rawStudentId: string): Promise<IntegrationSyncStudent> {
    const row = await this.findStudent(rawStudentId);
    if (!row) throw studentNotFound();
    const [student] = await this.withLatest([row], toSyncStudent);
    if (!student) throw studentNotFound();
    return student;
  }

  private async findStudent(raw: string): Promise<StudentRow | null> {
    const id = normalizeStudentId(raw);
    if (!id.ok) return null;
    return this.prisma.client.student.findUnique({
      where: { studentCode: id.value },
      select: STUDENT_SELECT,
    });
  }
}
