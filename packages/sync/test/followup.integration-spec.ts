import {
  applyGradeDefaults,
  applyTermDefaults,
  createPrismaClient,
  type PrismaClient,
} from '@ssrs/database';
import { assertTestAppDatabaseUrl, truncateAllTables } from '@ssrs/database/testing';
import {
  InMemorySheetsReader,
  PROGRAM_T1_SPREADSHEET_ID as T1,
  programStudentCode,
  programTerm1Workbook,
} from '@ssrs/sheets/testing';
import { runSourceSync } from '../src/engine.js';
import { queueFollowupFailures, queueFollowupSafely } from '../src/followup.js';
import { confirmAllTabs } from '../src/testing.js';
import { setTermVisibility } from '../src/release.js';
import { buildFollowupFixture, fixtureCode, type FollowupFixture } from '../src/followup-fixture.js';

/**
 * Follow-up Part B outbox (decisions.md FU15–FU17) on a made-up term of 20 students × 4
 * subjects. Students 0, 1, 2 fail (student 0 twice); student 3 withdrawn and student 4 dropped
 * out also fail but are never posted; student 5 failed a mark that is not complete.
 */
let prisma: PrismaClient;
let fx: FollowupFixture;

const fails = (i: number, j: number) =>
  (i === 0 && (j === 0 || j === 2)) ||
  (i === 1 && j === 1) ||
  (i === 2 && j === 3) ||
  (i === 3 && j === 0) ||
  (i === 4 && j === 1) ||
  (i === 5 && j === 2);

beforeAll(() => {
  prisma = createPrismaClient({
    connectionString: assertTestAppDatabaseUrl(),
    poolMax: 4,
    log: [],
  });
});
afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  await truncateAllTables(prisma);
  fx = await buildFollowupFixture(prisma, { students: 20, subjects: 4, fails });
  const status = { studyStatusDate: new Date('2026-12-01'), studyStatusReason: 'Test' };
  await prisma.student.update({
    where: { id: fx.studentIds[3]! },
    data: { studyStatus: 'WITHDRAWN', ...status },
  });
  await prisma.student.update({
    where: { id: fx.studentIds[4]! },
    data: { studyStatus: 'DROPPED_OUT', ...status },
  });
  // Student 5's failing subject loses a mark: INCOMPLETE, never a fail.
  await prisma.assessmentScore.deleteMany({
    where: {
      enrollment: { studentId: fx.studentIds[5]!, offeringId: fx.offeringIds[2]! },
      criterion: { key: 'FINAL' },
    },
  });
});

const release = (enabled = true) =>
  prisma.$transaction(async (tx) => {
    const change = await setTermVisibility(tx, fx.termId, true);
    if (!change) throw new Error('nothing to release');
    return queueFollowupFailures(tx, {
      termId: fx.termId,
      trigger: 'TERM',
      actorUserId: fx.adminId,
      enabled,
    });
  });

describe('queueFollowupFailures', () => {
  it('queues exactly the failing ACTIVE students with all their failed subjects', async () => {
    const result = await release();
    expect(result).toMatchObject({ queued: 3, noGradeScale: false });
    expect(result!.postIds).toHaveLength(3);

    const posts = await prisma.followupPost.findMany({ orderBy: { studentCode: 'asc' } });
    expect(posts.map((p) => p.studentCode)).toEqual([0, 1, 2].map(fixtureCode));
    expect(posts.every((p) => p.status === 'PENDING' && p.attempts === 0)).toBe(true);
    expect(posts.map((p) => p.idempotencyKey)).toEqual(
      [0, 1, 2].map((i) => `${result!.releaseId}.${fixtureCode(i)}`),
    );
    expect(posts[0]!.failedSubjects).toEqual([
      { subjectCode: 'FU01', subjectName: 'Subject 1', finalScore: '36.00', grade: 'E' },
      { subjectCode: 'FU03', subjectName: 'Subject 3', finalScore: '36.00', grade: 'E' },
    ]);
    expect(posts[1]!.failedSubjects).toEqual([
      { subjectCode: 'FU02', subjectName: 'Subject 2', finalScore: '36.00', grade: 'E' },
    ]);

    const rel = await prisma.followupRelease.findUniqueOrThrow({
      where: { id: result!.releaseId },
    });
    expect(rel).toMatchObject({
      termId: fx.termId,
      generationId: fx.generationId,
      requestedById: fx.adminId,
      trigger: 'TERM',
      queuedCount: 3,
      noGradeScale: false,
      completedAt: null,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'followup.release.queued' },
    });
    expect(audit).toMatchObject({
      actorType: 'USER',
      actorUserId: fx.adminId,
      entityId: fx.termId,
    });
    expect(audit.metadata).toEqual({
      releaseId: result!.releaseId,
      termId: fx.termId,
      termNumber: 1,
      queued: 3,
      noGradeScale: false,
      trigger: 'TERM',
    });
    // Counts and ids only: never a name.
    expect(JSON.stringify(audit.metadata)).not.toMatch(/Learner/);
  });

  it('posts again on every release action, with new keys', async () => {
    const first = await release();
    const second = await release();
    expect(second!.releaseId).not.toBe(first!.releaseId);
    expect(await prisma.followupPost.count()).toBe(6);
    expect(await prisma.followupRelease.count()).toBe(2);
  });

  it('writes nothing when the feature is off', async () => {
    expect(await release(false)).toBeNull();
    expect(await prisma.followupRelease.count()).toBe(0);
    expect(await prisma.followupPost.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: { startsWith: 'followup.' } } })).toBe(0);
  });

  it('records a release with no posts when the generation has no confirmed grade scale', async () => {
    await prisma.gradeScale.update({
      where: { generationId: fx.generationId },
      data: { confirmed: false },
    });
    const result = await release();
    expect(result).toMatchObject({ queued: 0, noGradeScale: true, postIds: [] });
    const rel = await prisma.followupRelease.findFirstOrThrow();
    expect(rel.noGradeScale).toBe(true);
    expect(rel.completedAt).not.toBeNull();
    expect(await prisma.followupPost.count()).toBe(0);
  });

  it('ignores hidden and archived subjects', async () => {
    await prisma.$transaction(async (tx) => {
      await setTermVisibility(tx, fx.termId, true);
      await tx.courseOffering.update({
        where: { id: fx.offeringIds[0]! },
        data: { visibility: 'HIDDEN' },
      });
      await tx.courseOffering.update({
        where: { id: fx.offeringIds[1]! },
        data: { status: 'ARCHIVED', archivedAt: new Date() },
      });
      await queueFollowupFailures(tx, {
        termId: fx.termId,
        trigger: 'SOURCE',
        actorUserId: null,
        enabled: true,
      });
    });
    const posts = await prisma.followupPost.findMany({ orderBy: { studentCode: 'asc' } });
    // Student 0 keeps subject 3 only; student 1 (subject 2, archived) is not posted.
    expect(
      posts.map((p) => [
        p.studentCode,
        (p.failedSubjects as { subjectCode: string }[]).map((s) => s.subjectCode),
      ]),
    ).toEqual([
      [fixtureCode(0), ['FU03']],
      [fixtureCode(2), ['FU04']],
    ]);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'followup.release.queued' },
    });
    expect(audit.actorType).toBe('SYSTEM');
  });
});

describe('queueFollowupSafely', () => {
  it('a database error rolls back only the Follow-up rows; the release commits', async () => {
    const errors: unknown[] = [];
    await prisma.$transaction(async (tx) => {
      const change = await setTermVisibility(tx, fx.termId, true);
      expect(change).not.toBeNull();
      // An invalid uuid makes PostgreSQL abort the statement (and, without the savepoint, the tx).
      const out = await queueFollowupSafely(
        tx,
        { termId: 'not-a-uuid', trigger: 'TERM', actorUserId: fx.adminId, enabled: true },
        { error: (msg, meta) => errors.push({ msg, meta }) },
      );
      expect(out).toBeNull();
      await tx.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          action: 'term.released',
          entityType: 'term',
          entityId: fx.termId,
        },
      });
    });
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors)).not.toMatch(/Learner|FUP-/);
    expect(await prisma.courseOffering.count({ where: { visibility: 'VISIBLE' } })).toBe(4);
    expect(await prisma.auditLog.count({ where: { action: 'term.released' } })).toBe(1);
    expect(await prisma.followupRelease.count()).toBe(0);
  });

  it('queues as usual when nothing fails', async () => {
    const out = await prisma.$transaction(async (tx) => {
      await setTermVisibility(tx, fx.termId, true);
      return queueFollowupSafely(
        tx,
        { termId: fx.termId, trigger: 'AFTER_SYNC', actorUserId: fx.adminId, enabled: true },
        { error: () => undefined },
      );
    });
    expect(out?.queued).toBe(3);
  });
});

describe('Follow-up and the sync engine', () => {
  // The made-up Term 1 program workbook, synced for real (helpers like student-sync's spec).
  let reader: InstanceType<typeof InMemorySheetsReader>;
  let sourceId: string;
  let termId: string;
  let adminId: string;
  const enqueued: string[][] = [];
  type Tabs = ReturnType<typeof programTerm1Workbook>['tabs'];
  type Cell = string | number | null;

  function sheet(change: (tabs: Tabs) => void = () => undefined) {
    const book = programTerm1Workbook();
    change(book.tabs);
    reader.set(T1, book);
  }

  async function sync(releaseAfterSync: boolean) {
    const job = await prisma.syncJob.create({
      data: { scope: 'SOURCE', sourceId, termId, requestedById: adminId, releaseAfterSync },
    });
    await runSourceSync(
      {
        prisma,
        reader,
        followup: { enabled: true, enqueue: async (ids) => void enqueued.push([...ids]) },
      },
      job.id,
      { attempt: 1, maxAttempts: 1 },
    );
    const done = await prisma.syncJob.findUniqueOrThrow({ where: { id: job.id } });
    if (done.status === 'FAILED') throw new Error(`sync failed: ${done.failureCode}`);
  }

  beforeEach(async () => {
    await truncateAllTables(prisma);
    enqueued.length = 0;
    reader = new InMemorySheetsReader();
    sheet();
    adminId = (
      await prisma.user.create({ data: { username: 'admin', role: 'ADMIN', passwordHash: 'x' } })
    ).id;
    const generation = await prisma.generation.create({
      data: {
        code: 'GEN2027',
        name: 'Generation 2027',
        startDate: new Date('2026-11-02'),
        terms: { create: [1, 2, 3, 4, 5].map((n) => ({ number: n, name: `Term ${n}` })) },
      },
      include: { terms: { orderBy: { number: 'asc' } } },
    });
    await applyTermDefaults(prisma, generation.id);
    await applyGradeDefaults(prisma, generation.id);
    termId = generation.terms[0]!.id;
    sourceId = (
      await prisma.googleSheetSource.create({
        data: {
          generationId: generation.id,
          termId,
          spreadsheetId: T1,
          label: 'Term 1',
          createdById: adminId,
        },
      })
    ).id;
    await confirmAllTabs(prisma, reader, sourceId);
    await prisma.googleSheetSource.update({ where: { id: sourceId }, data: { status: 'ACTIVE' } });
  });

  it('posts on "release after sync" only; never on a plain sync, a correction or a hide', async () => {
    await sync(false);
    expect(await prisma.followupRelease.count()).toBe(0);

    // A failing mark for a student, then release after sync: one release, AFTER_SYNC.
    sheet((tabs) => {
      const eng = tabs['ENG'] as Cell[][];
      const row = eng.find((r) => r[0] === programStudentCode(1))!;
      for (let c = 5; c < row.length; c++) if (typeof row[c] === 'number') row[c] = 0;
    });
    await sync(true);
    const releases = await prisma.followupRelease.findMany();
    expect(releases).toHaveLength(1);
    expect(releases[0]).toMatchObject({ trigger: 'AFTER_SYNC', requestedById: adminId });
    const posts = await prisma.followupPost.findMany();
    expect(posts.map((p) => p.studentCode)).toContain(programStudentCode(1));
    expect(enqueued.flat().toSorted()).toEqual(posts.map((p) => p.id).toSorted());
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'followup.release.queued' },
    });
    expect(audit.metadata).toMatchObject({ trigger: 'AFTER_SYNC', sourceId });

    // A later correction synced without release: nothing new.
    sheet();
    await sync(false);
    // Hiding: nothing new.
    await prisma.$transaction((tx) => setTermVisibility(tx, termId, false));
    expect(await prisma.followupRelease.count()).toBe(1);
    expect(enqueued).toHaveLength(1);
  });
});
