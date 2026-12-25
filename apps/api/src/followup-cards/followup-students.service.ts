import { Injectable } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import type {
  FollowupSearchResult,
  FollowupStudentDetail,
  FollowupSyncJob,
  StudentResultsView,
} from '@ssrs/shared';
import { latestStudentTerms, type LatestStudentTerm } from '@ssrs/sync';
import type { AuthUser } from '../auth/auth.types.js';
import { PrismaService } from '../infra/prisma.service.js';
import { SEARCH_MAX_LIMIT } from '../integration/integration.dto.js';
import { ResultsService } from '../results/results.service.js';
import { searchActiveStudents } from '../students/student-search.js';
import { followupNotFound, isReadOnly, STUDENT_SELECT, toStudent } from './followup-view.js';

const SEARCH_SELECT = {
  ...STUDENT_SELECT,
  followupCard: { select: { id: true } },
} satisfies Prisma.StudentSelect;
type SearchRow = Prisma.StudentGetPayload<{ select: typeof SEARCH_SELECT }>;

/** The card's id only for who may read cards. */
const toResult = (
  s: SearchRow,
  latest: ReadonlyMap<string, LatestStudentTerm>,
  viewer: AuthUser,
): FollowupSearchResult => ({
  ...toStudent(s, latest.get(s.id)),
  cardId: viewer.permissions.has('followup.read') ? (s.followupCard?.id ?? null) : null,
});

/** What a Trainer may see of a student: search, basic facts, released results, their sync job. */
@Injectable()
export class FollowupStudentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly studentResults: ResultsService,
  ) {}

  /** ACTIVE students of every generation, exact student ID first. */
  async search(q: string, viewer: AuthUser): Promise<FollowupSearchResult[]> {
    const db = this.prisma.client;
    const ids = await searchActiveStudents(db, { q, limit: SEARCH_MAX_LIMIT });
    if (ids.length === 0) return [];
    const [rows, latest] = await Promise.all([
      db.student.findMany({ where: { id: { in: ids } }, select: SEARCH_SELECT }),
      latestStudentTerms(db, ids),
    ]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [toResult(row, latest, viewer)] : [];
    });
  }

  async detail(id: string, viewer: AuthUser): Promise<FollowupStudentDetail> {
    const db = this.prisma.client;
    const student = await db.student.findUnique({
      where: { id },
      select: {
        ...SEARCH_SELECT,
        terms: {
          select: { term: { select: { id: true, number: true, name: true } } },
          orderBy: { term: { number: 'asc' } },
        },
      },
    });
    if (!student) throw followupNotFound('Student');
    return {
      ...toResult(student, await latestStudentTerms(db, [id]), viewer),
      readOnly: isReadOnly(student.generation),
      terms: student.terms.map((t) => t.term),
    };
  }

  /** The student's own view: released subjects only, for every role (decisions.md SF7, RO10). */
  async results(id: string): Promise<StudentResultsView> {
    const student = await this.prisma.client.student.findUnique({
      where: { id },
      select: { userId: true },
    });
    if (!student) throw followupNotFound('Student');
    return this.studentResults.forStudentUser(student.userId);
  }

  /** The state of a "Sync this student" job; any other job is not found. */
  async syncJob(id: string): Promise<FollowupSyncJob> {
    const job = await this.prisma.client.syncJob.findFirst({
      where: { id, studentId: { not: null } },
      select: { id: true, status: true, finishedAt: true, failureCode: true },
    });
    if (!job) throw followupNotFound('Sync job');
    return { ...job, finishedAt: job.finishedAt?.toISOString() ?? null };
  }
}
