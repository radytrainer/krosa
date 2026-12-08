import { applyTermDefaults, createPrismaClient, type PrismaClient } from '@ssrs/database';
import { assertTestAppDatabaseUrl, truncateAllTables } from '@ssrs/database/testing';
import {
  InMemorySheetsReader,
  PROGRAM_T1_SPREADSHEET_ID as T1,
  PROGRAM_T2_SPREADSHEET_ID as T2,
  programStudentCode as code,
  programTerm1Workbook,
} from '@ssrs/sheets/testing';
import { runSourceSync } from '../src/engine.js';
import { previewStudentSync } from '../src/student-sync.js';
import { confirmAllTabs } from '../src/testing.js';

/**
 * "Sync this student" (decisions.md SS1–SS9) on the made-up Term 1 program workbook, with a
 * COMMENT column added to ENG. Student 1 is synced; student 2 changes in the sheet too, to prove
 * a student sync writes nothing for anyone else.
 */
let prisma: PrismaClient;
let reader: InMemorySheetsReader;
let adminId: string;
let generationId: string;
let termId: string;
let sourceId: string;

type Tabs = ReturnType<typeof programTerm1Workbook>['tabs'];
type Cell = string | number | null;
const S = 1;
const O = 2;
const QUIZ = 5;
const FINAL = 6;
const COMMENT = 7;

/** The Term 1 workbook (ENG with comments) after `change`, as the sheet a sync reads. */
function sheet(change: (tabs: Tabs) => void = () => undefined) {
  const book = programTerm1Workbook();
  const eng = book.tabs['ENG'] as Cell[][];
  eng[2]!.push('COMMENT');
  for (const row of eng.slice(3)) row.push(`Comment ${String(row[0])}`);
  change(book.tabs);
  reader.set(T1, book);
}
const rowOf = (tabs: Tabs, tab: string, i: number) =>
  (tabs[tab] as Cell[][]).find((r) => r[0] === code(i))!;
const dropRow = (tabs: Tabs, tab: string, i: number) => {
  const rows = tabs[tab] as Cell[][];
  rows.splice(rows.indexOf(rowOf(tabs, tab, i)), 1);
};

async function fullSync() {
  const job = await prisma.syncJob.create({
    data: { scope: 'SOURCE', sourceId, termId, requestedById: adminId },
  });
  await runSourceSync({ prisma, reader }, job.id, { attempt: 1, maxAttempts: 1 });
  return prisma.syncJob.findUniqueOrThrow({ where: { id: job.id } });
}

const studentId = async (i: number) =>
  (await prisma.student.findUniqueOrThrow({ where: { studentCode: code(i) } })).id;

const preview = async (i: number) =>
  previewStudentSync(prisma, reader, {
    sourceId,
    studentId: await studentId(i),
    requestedById: adminId,
  });

async function confirmed(i: number) {
  const result = await preview(i);
  if (!result.ok) throw new Error(`refused: ${result.refusal.failureCode}`);
  return result.preview;
}

async function studentJob(i: number, hash: string) {
  const job = await prisma.syncJob.create({
    data: {
      scope: 'SOURCE',
      sourceId,
      termId,
      requestedById: adminId,
      studentId: await studentId(i),
      studentChangeHash: hash,
    },
  });
  await runSourceSync({ prisma, reader }, job.id, { attempt: 1, maxAttempts: 1 });
  return prisma.syncJob.findUniqueOrThrow({ where: { id: job.id }, include: { errors: true } });
}

/** Everything a student sync could write, optionally without one student's own rows. */
async function snapshot(except?: string) {
  const other = except ? { studentId: { not: except } } : {};
  return JSON.stringify({
    scores: await prisma.assessmentScore.findMany({
      where: { enrollment: other },
      orderBy: { id: 'asc' },
    }),
    revisions: await prisma.assessmentScoreRevision.findMany({
      where: { score: { enrollment: other } },
      orderBy: { id: 'asc' },
    }),
    enrollments: await prisma.enrollment.findMany({ where: other, orderBy: { id: 'asc' } }),
    studentTerms: await prisma.studentTerm.findMany({ orderBy: { id: 'asc' } }),
    students: await prisma.student.findMany({ orderBy: { id: 'asc' } }),
    offerings: await prisma.courseOffering.findMany({ orderBy: { id: 'asc' } }),
    offeringPrograms: await prisma.offeringProgram.findMany({ orderBy: { offeringId: 'asc' } }),
    criteria: await prisma.assessmentCriterion.findMany({ orderBy: { id: 'asc' } }),
    schemes: await prisma.gradingScheme.findMany({ orderBy: { id: 'asc' } }),
    tabs: await prisma.sheetTabMapping.findMany({ orderBy: { id: 'asc' } }),
    sources: await prisma.googleSheetSource.findMany({ orderBy: { id: 'asc' } }),
    terms: await prisma.term.findMany({ orderBy: { id: 'asc' } }),
    issues: await prisma.studentTermIssue.findMany({ orderBy: { id: 'asc' } }),
    notices: await prisma.chatNotification.count(),
  });
}
const everything = async () =>
  JSON.stringify({
    data: await snapshot(),
    jobs: await prisma.syncJob.count(),
    audit: await prisma.auditLog.count(),
    generation: await prisma.generation.findMany(),
  });

const marksOf = async (i: number, title: string) =>
  prisma.assessmentScore.findMany({
    where: { enrollment: { student: { studentCode: code(i) }, offering: { title } } },
    include: { criterion: true },
    orderBy: { criterion: { displayOrder: 'asc' } },
  });
const enrollmentOf = (i: number, title: string) =>
  prisma.enrollment.findFirst({
    where: { student: { studentCode: code(i) }, offering: { title } },
  });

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

/** The sheet of the first full sync (a test may change it, then call resetWith again). */
let setup: (tabs: Tabs) => void = () => undefined;

beforeEach(async () => {
  setup = () => undefined;
  await resetWith();
});

async function resetWith() {
  await truncateAllTables(prisma);
  reader = new InMemorySheetsReader();
  sheet(setup);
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
  generationId = generation.id;
  await applyTermDefaults(prisma, generation.id);
  termId = generation.terms[0]!.id;
  sourceId = (
    await prisma.googleSheetSource.create({
      data: { generationId, termId, spreadsheetId: T1, label: 'Term 1', createdById: adminId },
    })
  ).id;
  await confirmAllTabs(prisma, reader, sourceId);
  await prisma.googleSheetSource.update({ where: { id: sourceId }, data: { status: 'ACTIVE' } });
  const first = await fullSync();
  if (first.status === 'FAILED') throw new Error(`setup sync failed: ${first.failureCode}`);
}

describe('student sync: preview and job', () => {
  it('previews exactly what the job applies, for that student only', async () => {
    sheet((tabs) => {
      const eng = rowOf(tabs, 'ENG', S);
      eng[QUIZ] = null;
      eng[FINAL] = 77;
      eng[COMMENT] = 'Better now';
      rowOf(tabs, 'ENG', O)[FINAL] = 12; // another student's change: never applied here
    });
    const before = await everything();
    const p = await confirmed(S);
    expect(await everything()).toBe(before); // the preview writes nothing

    expect(p.changes.map((c) => [c.kind, c.subject, c.criterionKey ?? null])).toEqual([
      ['COMMENT', 'ENG', null],
      ['MARK', 'ENG', expect.any(String)],
      ['MARK', 'ENG', expect.any(String)],
    ]);
    const marks = p.changes.filter((c) => c.kind === 'MARK');
    expect(marks.map((c) => (c.new as { status: string }).status).toSorted()).toEqual([
      'CLEARED',
      'RECORDED',
    ]);
    expect(p.changes[0]).toMatchObject({ old: `Comment ${code(S)}`, new: 'Better now' });
    expect(p.counts).toMatchObject({ marksChanged: 1, marksCleared: 1, commentsChanged: 1 });
    expect(p.canConfirm).toBe(true);

    const others = await snapshot(await studentId(S));
    const lastSynced = (
      await prisma.googleSheetSource.findUniqueOrThrow({ where: { id: sourceId } })
    ).lastSyncedAt;
    const cache = (await prisma.generation.findUniqueOrThrow({ where: { id: generationId } }))
      .cacheVersion;
    const job = await studentJob(S, p.changeHash);
    expect(job.status).toBe('SUCCEEDED');
    expect(await snapshot(await studentId(S))).toBe(others);

    const eng = await marksOf(S, 'ENG');
    expect(eng.map((m) => m.status).toSorted()).toEqual(['CLEARED', 'RECORDED']);
    expect(eng.find((m) => m.status === 'RECORDED')?.mark.toString()).toBe('77');
    expect((await enrollmentOf(S, 'ENG'))?.teacherComment).toBe('Better now');
    const revisions = await prisma.assessmentScoreRevision.count({ where: { syncJobId: job.id } });
    expect(revisions).toBe(2);

    // Not a full sync: the sheet's last sync stays; cached results are refreshed.
    const source = await prisma.googleSheetSource.findUniqueOrThrow({ where: { id: sourceId } });
    expect(source.lastSyncedAt).toEqual(lastSynced);
    expect(source.lastSyncJobId).not.toBe(job.id);
    const generation = await prisma.generation.findUniqueOrThrow({ where: { id: generationId } });
    expect(generation.cacheVersion).toBe(cache + 1);

    const audit = await prisma.auditLog.findMany({
      where: { OR: [{ entityId: job.id }, { action: 'student.synced' }] },
    });
    expect(audit.map((a) => a.action).toSorted()).toEqual(['student.synced', 'sync.completed']);
    const synced = audit.find((a) => a.action === 'student.synced')!;
    expect(synced).toMatchObject({
      actorType: 'USER',
      actorUserId: adminId,
      entityType: 'student',
    });
    expect(synced.metadata).toMatchObject({
      termId,
      termNumber: 1,
      syncJobId: job.id,
      counts: { marksChanged: 1, marksCleared: 1, commentsChanged: 1 },
    });

    // No Telegram notice, no release (offerings, terms and sources are in the snapshot above).
    expect(await prisma.chatNotification.count()).toBe(0);

    // Nothing left to change: the job fails NOTHING_TO_SYNC and writes nothing at all.
    const again = await confirmed(S);
    expect(again.changes).toEqual([]);
    expect(again.canConfirm).toBe(false);
    const quiet = await snapshot();
    const rerun = await studentJob(S, again.changeHash);
    expect([rerun.status, rerun.failureCode]).toEqual(['FAILED', 'NOTHING_TO_SYNC']);
    expect(await snapshot()).toBe(quiet);
    const after = await prisma.generation.findUniqueOrThrow({ where: { id: generationId } });
    expect(after.cacheVersion).toBe(cache + 1);
    expect(await prisma.auditLog.count({ where: { action: 'student.synced' } })).toBe(1);
  });

  it('clears a blank comment, keeps a too-long one with a warning', async () => {
    sheet((tabs) => {
      rowOf(tabs, 'ENG', S)[COMMENT] = null;
    });
    const cleared = await confirmed(S);
    expect(cleared.changes).toEqual([
      expect.objectContaining({ kind: 'COMMENT', old: `Comment ${code(S)}`, new: null }),
    ]);
    expect(cleared.counts.commentsCleared).toBe(1);

    sheet((tabs) => {
      rowOf(tabs, 'ENG', S)[COMMENT] = 'x'.repeat(4001);
    });
    const long = await confirmed(S);
    expect(long.changes).toEqual([]);
    expect(long.warnings.map((w) => w.code)).toContain('COMMENT_TOO_LONG');
    // Nothing to change: the job is refused and the stored comment stays.
    expect((await studentJob(S, long.changeHash)).failureCode).toBe('NOTHING_TO_SYNC');
    expect((await enrollmentOf(S, 'ENG'))?.teacherComment).toBe(`Comment ${code(S)}`);
  });

  it('flags an enrollment no longer listed (marks kept)', async () => {
    sheet((tabs) => dropRow(tabs, 'PL', S));
    const missing = await confirmed(S);
    expect(missing.changes).toEqual([
      expect.objectContaining({ kind: 'ENROLLMENT_MISSING', subject: 'PL' }),
    ]);
    const marks = (await marksOf(S, 'PL')).length;
    expect((await studentJob(S, missing.changeHash)).status).toBe('SUCCEEDED');
    expect((await enrollmentOf(S, 'PL'))?.presentInSource).toBe(false);
    expect(await marksOf(S, 'PL')).toHaveLength(marks);

    // Listed again: ENROLLMENT_RELISTED, and the flag is cleared.
    sheet();
    const back = await confirmed(S);
    expect(back.changes).toEqual([
      expect.objectContaining({ kind: 'ENROLLMENT_RELISTED', subject: 'PL', old: null, new: null }),
    ]);
    expect(back.counts.enrollmentsRelisted).toBe(1);
    expect((await studentJob(S, back.changeHash)).status).toBe('SUCCEEDED');
    expect((await enrollmentOf(S, 'PL'))?.presentInSource).toBe(true);
  });

  it('creates the enrollment of a tab the student is newly listed in', async () => {
    setup = (tabs) => dropRow(tabs, 'PL', S);
    await resetWith();
    expect(await enrollmentOf(S, 'PL')).toBeNull();
    sheet();

    const fresh = await confirmed(S);
    expect(fresh.changes.map((c) => c.kind)).toEqual(['ENROLLMENT_NEW', 'MARK', 'MARK']);
    expect(fresh.counts).toMatchObject({ enrollmentsNew: 1, marksNew: 2 });
    expect((await studentJob(S, fresh.changeHash)).status).toBe('SUCCEEDED');
    expect(await marksOf(S, 'PL')).toHaveLength(2);
  });

  it('fails STUDENT_SHEET_CHANGED when the sheet changed after the preview', async () => {
    sheet((tabs) => {
      rowOf(tabs, 'ENG', S)[FINAL] = 66;
    });
    const p = await confirmed(S);
    sheet((tabs) => {
      rowOf(tabs, 'ENG', S)[FINAL] = 67;
    });
    const before = await snapshot();
    const job = await studentJob(S, p.changeHash);
    expect([job.status, job.failureCode]).toEqual(['FAILED', 'STUDENT_SHEET_CHANGED']);
    expect(await snapshot()).toBe(before);
    expect(await prisma.auditLog.count({ where: { action: 'student.synced' } })).toBe(0);
  });

  it('warns when the profile differs in ALL and never writes it', async () => {
    sheet((tabs) => {
      rowOf(tabs, 'ALL', S)[4] = 'B'; // class A → B
      rowOf(tabs, 'ENG', S)[FINAL] = 55;
    });
    const p = await confirmed(S);
    expect(p.warnings.map((w) => w.code)).toContain('STUDENT_PROFILE_DIFFERS');
    const terms = JSON.stringify(await prisma.studentTerm.findMany({ orderBy: { id: 'asc' } }));
    const students = JSON.stringify(await prisma.student.findMany({ orderBy: { id: 'asc' } }));
    expect((await studentJob(S, p.changeHash)).status).toBe('SUCCEEDED');
    expect(JSON.stringify(await prisma.studentTerm.findMany({ orderBy: { id: 'asc' } }))).toBe(
      terms,
    );
    expect(JSON.stringify(await prisma.student.findMany({ orderBy: { id: 'asc' } }))).toBe(
      students,
    );
  });

  it('skips a tab whose subject is not saved yet', async () => {
    // A confirmed tab whose subject the full sync has not created yet.
    await prisma.sheetTabMapping.updateMany({
      where: { sourceId, tabName: 'ENG' },
      data: { offeringId: null, proposedTitle: 'English New' },
    });
    sheet((tabs) => {
      rowOf(tabs, 'ENG', S)[FINAL] = 55;
      rowOf(tabs, 'PL', S)[FINAL] = 44;
    });
    const p = await confirmed(S);
    expect(p.skippedTabs).toEqual([
      expect.objectContaining({ sheetTab: 'ENG', code: 'SUBJECT_NEEDS_FULL_SYNC' }),
    ]);
    expect(p.skippedTabs[0]?.message).toContain('not saved yet');
    expect(p.changes.map((c) => [c.kind, c.subject])).toEqual([['MARK', 'PL']]);
    const offerings = await prisma.courseOffering.count();
    expect((await studentJob(S, p.changeHash)).status).toBe('SUCCEEDED');
    expect(await prisma.courseOffering.count()).toBe(offerings);
  });

  it('skips a tab whose subject differs from the stored one, applies the others', async () => {
    const eng = await prisma.courseOffering.findFirstOrThrow({ where: { title: 'ENG' } });
    await prisma.assessmentCriterion.create({
      data: { offeringId: eng.id, key: 'ORAL', name: 'Oral', category: 'EXAM', displayOrder: 9 },
    });
    sheet((tabs) => {
      rowOf(tabs, 'ENG', S)[FINAL] = 55;
      rowOf(tabs, 'PL', S)[FINAL] = 44;
    });
    const p = await confirmed(S);
    expect(p.skippedTabs).toEqual([
      expect.objectContaining({ sheetTab: 'ENG', subject: 'ENG', code: 'SUBJECT_NEEDS_FULL_SYNC' }),
    ]);
    expect(p.changes.map((c) => [c.kind, c.subject])).toEqual([['MARK', 'PL']]);
    const criteria = JSON.stringify(
      await prisma.assessmentCriterion.findMany({ orderBy: { id: 'asc' } }),
    );
    expect((await studentJob(S, p.changeHash)).status).toBe('SUCCEEDED');
    expect(
      JSON.stringify(await prisma.assessmentCriterion.findMany({ orderBy: { id: 'asc' } })),
    ).toBe(criteria);
  });
});

async function refusal(i: number) {
  const result = await preview(i);
  return result.ok ? null : result.refusal.failureCode;
}

describe('student sync: refusals write nothing', () => {
  it.each([
    ['STUDENT_NOT_IN_SHEET', (tabs: Tabs) => dropRow(tabs, 'ALL', S)],
    [
      'DUPLICATE_IN_ROSTER',
      (tabs: Tabs) => {
        (tabs['ALL'] as Cell[][]).push([...rowOf(tabs, 'ALL', S)]);
      },
    ],
    [
      'STUDENT_NAME_MISMATCH',
      (tabs: Tabs) => {
        const row = rowOf(tabs, 'ALL', S);
        row[1] = 'OTHERFIRST';
        row[2] = 'OTHERLAST';
      },
    ],
  ])('%s', async (expected, change) => {
    sheet((tabs) => {
      change(tabs);
      rowOf(tabs, 'ENG', S)[FINAL] = 55;
    });
    const before = await everything();
    expect(await refusal(S)).toBe(expected);
    expect(await everything()).toBe(before);
    const job = await studentJob(S, 'x');
    expect(job.failureCode).toBe(expected);
  });

  it('refuses a graduated or archived generation, a pending replacement, no term enrollment', async () => {
    sheet((tabs) => {
      rowOf(tabs, 'ENG', S)[FINAL] = 55;
    });
    const before = await snapshot();
    await prisma.generation.update({
      where: { id: generationId },
      data: { startDate: new Date('2019-01-01'), endDate: new Date('2020-01-01') },
    });
    expect(await refusal(S)).toBe('GENERATION_GRADUATED');
    await prisma.generation.update({
      where: { id: generationId },
      data: { endDate: null, status: 'ARCHIVED' },
    });
    expect(await refusal(S)).toBe('GENERATION_ARCHIVED');
    await prisma.generation.update({ where: { id: generationId }, data: { status: 'ACTIVE' } });

    const pending = await prisma.googleSheetSource.create({
      data: {
        generationId,
        termId,
        spreadsheetId: T2,
        status: 'PENDING',
        label: 'New',
        createdById: adminId,
      },
    });
    expect(await refusal(S)).toBe('REPLACEMENT_PENDING');
    expect((await studentJob(S, 'x')).failureCode).toBe('REPLACEMENT_PENDING');
    await prisma.googleSheetSource.delete({ where: { id: pending.id } });
    expect(await snapshot()).toBe(before);

    const outsider = await prisma.student.create({
      data: {
        studentCode: 'PNC2099-999',
        fullName: 'Test Person',
        generation: { connect: { id: generationId } },
        user: { create: { username: 'pnc2099-999', role: 'STUDENT' as const, passwordHash: 'x' } },
      },
    });
    const result = await previewStudentSync(prisma, reader, {
      sourceId,
      studentId: outsider.id,
      requestedById: adminId,
    });
    expect(result.ok ? null : result.refusal.failureCode).toBe('NO_TERM_ENROLLMENT');
  });
});

describe('student sync jobs in the database', () => {
  it('refuses a student job with a preview, a parent or a release (CHECK)', async () => {
    await expect(
      prisma.syncJob.create({
        data: {
          scope: 'SOURCE',
          sourceId,
          termId,
          requestedById: adminId,
          studentId: await studentId(S),
          studentChangeHash: 'x',
          releaseAfterSync: true,
        },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.syncJob.create({
        data: {
          scope: 'SOURCE',
          sourceId,
          termId,
          requestedById: adminId,
          studentId: await studentId(S),
        },
      }),
    ).rejects.toThrow();
    // A live student job always names its student (STUDENT_DELETED otherwise).
    await expect(
      prisma.syncJob.create({
        data: { scope: 'SOURCE', sourceId, termId, requestedById: adminId, studentChangeHash: 'x' },
      }),
    ).rejects.toThrow(/sync_jobs_student_job_live_check/);
    // A finished one may lose it (the student was deleted).
    const finished = await prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId,
        termId,
        requestedById: adminId,
        studentId: await studentId(S),
        studentChangeHash: 'x',
        status: 'FAILED',
        finishedAt: new Date(),
      },
    });
    await prisma.syncJob.update({ where: { id: finished.id }, data: { studentId: null } });
  });

  it('a student job blocks a full sync of the term (one active job per term)', async () => {
    await prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId,
        termId,
        requestedById: adminId,
        studentId: await studentId(S),
        studentChangeHash: 'x',
      },
    });
    await expect(
      prisma.syncJob.create({
        data: { scope: 'SOURCE', sourceId, termId, requestedById: adminId },
      }),
    ).rejects.toThrow();
  });
});
