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
  programTerm1Workbook,
} from '@ssrs/sheets/testing';
import { runSourceSync } from '../src/engine.js';
import { computeTermFailures, latestStudentTerms } from '../src/followup.js';
import { confirmAllTabs } from '../src/testing.js';
import { setTermVisibility } from '../src/release.js';
import {
  buildFollowupFixture,
  fixtureCode,
  type FollowupFixture,
} from '../src/followup-fixture.js';

/**
 * Follow-up Part B (read only: no table) on a made-up term of 20 students × 4 subjects. Students 0, 1, 2 fail (student 0 twice); student 3 withdrawn and student 4 dropped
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

const release = () =>
  prisma.$transaction(async (tx) => {
    const change = await setTermVisibility(tx, fx.termId, true);
    if (!change) throw new Error('nothing to release');
  });

describe('computeTermFailures', () => {
  it('finds exactly the failing ACTIVE students with all their failed released subjects', async () => {
    await release();
    const result = await computeTermFailures(prisma, fx.termId);
    expect(result).toMatchObject({
      generationId: fx.generationId,
      termNumber: 1,
      noGradeScale: false,
    });
    expect(result.students.map((s) => s.studentCode)).toEqual([0, 1, 2].map(fixtureCode));
    expect(result.students[0]!.failedSubjects).toEqual([
      { subjectCode: 'FU01', subjectName: 'Subject 1', finalScore: '36.00', grade: 'E' },
      { subjectCode: 'FU03', subjectName: 'Subject 3', finalScore: '36.00', grade: 'E' },
    ]);
    expect(result.students[1]!.failedSubjects).toEqual([
      { subjectCode: 'FU02', subjectName: 'Subject 2', finalScore: '36.00', grade: 'E' },
    ]);
  });

  it('finds nobody before the term is released, and writes nothing', async () => {
    const audits = await prisma.auditLog.count();
    expect((await computeTermFailures(prisma, fx.termId)).students).toEqual([]);
    expect(await prisma.auditLog.count()).toBe(audits);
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
    });
    const result = await computeTermFailures(prisma, fx.termId);
    // Student 0 keeps subject 3 only; student 1 (subject 2, archived) is not listed.
    expect(
      result.students.map((s) => [s.studentCode, s.failedSubjects.map((x) => x.subjectCode)]),
    ).toEqual([
      [fixtureCode(0), ['FU03']],
      [fixtureCode(2), ['FU04']],
    ]);
  });

  it('reports a generation without a confirmed grade scale', async () => {
    await release();
    await prisma.gradeScale.updateMany({
      where: { generationId: fx.generationId },
      data: { confirmed: false },
    });
    const result = await computeTermFailures(prisma, fx.termId);
    expect(result).toMatchObject({ noGradeScale: true, students: [] });
  });
});

describe('Follow-up and the sync engine', () => {
  // The made-up Term 1 program workbook, synced for real (helpers like student-sync's spec).
  let reader: InstanceType<typeof InMemorySheetsReader>;
  let sourceId: string;
  let termId: string;
  let adminId: string;
  const enqueued: { termId: string; trigger: string; visibleAtEnqueue: number }[] = [];
  let failEnqueue = false;
  let hangEnqueue = false;
  type Tabs = ReturnType<typeof programTerm1Workbook>['tabs'];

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
        followup: {
          enabled: true,
          enqueueRelease: async (input) => {
            if (failEnqueue) throw new Error('redis down');
            if (hangEnqueue) return new Promise<void>(() => undefined);
            // Read on another connection: the release must already be committed.
            const visibleAtEnqueue = await prisma.courseOffering.count({
              where: { termId: input.termId, visibility: 'VISIBLE' },
            });
            enqueued.push({ ...input, visibleAtEnqueue });
          },
        },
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
    failEnqueue = false;
    hangEnqueue = false;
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

  it('enqueues after "release after sync" commits only; never on a plain sync or a hide', async () => {
    const runs = () => prisma.followupReleaseRun.count({ where: { termId } });
    await sync(false);
    expect(enqueued).toEqual([]);
    expect(await runs()).toBe(0);

    await sync(true);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ termId, trigger: 'AFTER_SYNC' });
    expect(enqueued[0]!.visibleAtEnqueue).toBeGreaterThan(0);

    // A later sync without release, then a hide: nothing new.
    await sync(false);
    await prisma.$transaction((tx) => setTermVisibility(tx, termId, false));
    expect(enqueued).toHaveLength(1);
    // One run for the one release.
    expect(await runs()).toBe(1);
    // Nothing stored for Follow-up beyond the release's own audit entry.
    expect(await prisma.auditLog.count({ where: { action: { startsWith: 'followup.' } } })).toBe(0);
  });

  it('an enqueue failure never fails the release; one not_queued audit entry', async () => {
    failEnqueue = true;
    await sync(true);
    expect(
      await prisma.courseOffering.count({ where: { termId, visibility: 'VISIBLE' } }),
    ).toBeGreaterThan(0);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'followup.release.not_queued' },
    });
    expect(audit).toMatchObject({ actorType: 'USER', actorUserId: adminId, entityId: termId });
    expect(audit.metadata).toMatchObject({ termId, trigger: 'AFTER_SYNC', sourceId });
  });

  it('release after sync of an already released term enqueues again (re-release)', async () => {
    await sync(true);
    await sync(true);
    expect(enqueued.map((e) => e.trigger)).toEqual(['AFTER_SYNC', 'AFTER_SYNC']);
  });

  it('an enqueue that never answers gives up after 3 s: not queued, the sync completes', async () => {
    hangEnqueue = true;
    const started = Date.now();
    await sync(true);
    expect(Date.now() - started).toBeLessThan(30_000);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'followup.release.not_queued' },
    });
    expect(audit.metadata).toMatchObject({ termId, trigger: 'AFTER_SYNC' });
  });

  it('latestStudentTerms reads term, class and program from student_terms', async () => {
    await sync(false);
    const rows = await prisma.studentTerm.findMany({
      take: 3,
      select: {
        studentId: true,
        class: { select: { name: true } },
        program: { select: { code: true } },
      },
    });
    expect(rows.length).toBeGreaterThan(0);
    const latest = await latestStudentTerms(
      prisma,
      rows.map((r) => r.studentId),
    );
    for (const r of rows) {
      expect(latest.get(r.studentId)).toMatchObject({
        termNumber: 1,
        className: r.class.name,
        program: { code: r.program.code },
      });
    }
    expect((await latestStudentTerms(prisma, [])).size).toBe(0);
  });
});
