import {
  InMemorySheetsReader,
  PROGRAM_T1_SPREADSHEET_ID as T1,
  PROGRAM_T2_SPREADSHEET_ID as T2,
  programStudentCode as code,
  programTerm1Workbook,
} from '@ssrs/sheets/testing';
import { runSourceSync } from '@ssrs/sync';
import {
  accountAdmin,
  api,
  createTestApp,
  login,
  resetState,
  seedUser,
  type TestContext,
} from './support/test-app.js';
import { testAdminPassword, testStudentPassword } from './support/credentials.js';

const ADMIN = { username: 'admin', password: testAdminPassword() };
const V1 = '/api/v1/admin';
const urlFor = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`;
const WRONG_HASH = 'f'.repeat(64);
const S = 1;

interface Tab {
  id: string;
  tabName: string;
  columns: {
    columnIndex: number;
    role: string;
    proposedName: string | null;
    proposedWeight: string | null;
  }[];
}

/**
 * "Sync this student" through the admin API (decisions.md SS1–SS8), on the made-up Term 1
 * program workbook. The worker step runs in-process (runSourceSync).
 */
describe('Student sync (integration)', () => {
  let ctx: TestContext;
  let reader: InMemorySheetsReader;
  let admin: ReturnType<typeof api>;
  let generationId: string;
  let termId: string;
  let sourceId: string;
  let studentId: string;

  const run = async (jobId: string) => {
    await runSourceSync({ prisma: ctx.prisma, reader }, jobId, { attempt: 1, maxAttempts: 1 });
    return (await admin.get(`${V1}/sync/${jobId}`).expect(200)).body;
  };
  const previewUrl = () => `${V1}/students/${studentId}/terms/${termId}/sync-preview`;
  const syncUrl = () => `${V1}/students/${studentId}/terms/${termId}/sync`;

  /** Term 1 with student S's ENG final changed. */
  function changed(final = 55) {
    const book = programTerm1Workbook();
    const row = book.tabs['ENG']!.find((r) => r[0] === code(S))!;
    row[6] = final;
    reader.set(T1, book);
  }

  beforeAll(async () => {
    reader = new InMemorySheetsReader();
    ctx = await createTestApp({ sheetsReader: reader });
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetState(ctx);
    reader.set(T1, programTerm1Workbook());
    await seedUser(ctx, { ...ADMIN, role: 'ADMIN' });
    admin = api(await login(ctx, ADMIN.username, ADMIN.password));
    generationId = (
      await admin
        .post(`${V1}/generations`, {
          code: 'GEN2027',
          name: 'Generation 2027',
          startDate: '2026-11-02',
        })
        .expect(201)
    ).body.id;
    termId = (await admin.get(`${V1}/generations/${generationId}/terms`).expect(200)).body[0].id;
    sourceId = (
      await admin
        .post(`${V1}/terms/${termId}/sources`, { url: urlFor(T1), label: 'Term 1' })
        .expect(201)
    ).body.id;
    await admin.post(`${V1}/sources/${sourceId}/detect`).expect(200);
    const tabs = (await admin.get(`${V1}/sources/${sourceId}/mappings`).expect(200)).body as Tab[];
    for (const tab of tabs) {
      await admin
        .post(`${V1}/sources/${sourceId}/mappings/${tab.id}/confirm`, {
          subjectName: tab.tabName,
          columns: tab.columns.map((c) => ({
            columnIndex: c.columnIndex,
            role: c.role,
            ...(c.role === 'CRITERION' ? { name: c.proposedName, weight: c.proposedWeight } : {}),
          })),
        })
        .expect(200);
    }
    const { jobId } = (await admin.post(`${V1}/sync`, { scope: 'SOURCE', sourceId }).expect(202))
      .body;
    const first = await run(jobId);
    if (first.status === 'FAILED') throw new Error(`setup sync failed: ${first.failureCode}`);
    studentId = (await ctx.prisma.student.findUniqueOrThrow({ where: { studentCode: code(S) } }))
      .id;
  });

  it('previews, syncs, labels the job and audits it without names', async () => {
    changed();
    const preview = (await admin.post(previewUrl()).expect(200)).body;
    expect(preview).toMatchObject({
      studentId,
      studentCode: code(S),
      termId,
      termNumber: 1,
      canConfirm: true,
      counts: { marksChanged: 1 },
    });
    expect(preview.changeHash).toMatch(/^[0-9a-f]{64}$/);

    const { jobId } = (await admin.post(syncUrl(), { changeHash: preview.changeHash }).expect(202))
      .body;
    const job = await run(jobId);
    expect(job).toMatchObject({
      status: 'SUCCEEDED',
      student: { id: studentId, studentCode: code(S) },
    });

    const history = (await admin.get(`${V1}/sources/${sourceId}/sync-history`).expect(200)).body;
    const labelled = history.data.find((j: { id: string }) => j.id === jobId);
    expect(labelled.student).toEqual({ id: studentId, studentCode: code(S) });
    expect(history.data.filter((j: { student: unknown }) => j.student === null).length).toBe(1);

    const audit = await ctx.prisma.auditLog.findMany({
      where: { OR: [{ entityId: jobId }, { action: 'student.synced' }] },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action).toSorted()).toEqual([
      'student.synced',
      'sync.completed',
      'sync.requested',
    ]);
    expect(audit.find((a) => a.action === 'sync.requested')?.metadata).toMatchObject({
      scope: 'SOURCE',
      student: true,
      studentId,
    });
    const names = await ctx.prisma.student.findUniqueOrThrow({ where: { id: studentId } });
    for (const a of audit) expect(JSON.stringify(a.metadata)).not.toContain(names.fullName);
    expect(await ctx.prisma.chatNotification.count()).toBe(0);
  });

  it('is for admins only', async () => {
    const issued = await (
      await accountAdmin(ctx)
    )
      .post(`${V1}/students/${studentId}/reset-password`)
      .expect(200);
    const student = api(await login(ctx, code(S), issued.body.temporaryPassword));
    await student
      .post('/api/v1/auth/change-password', {
        currentPassword: issued.body.temporaryPassword,
        newPassword: testStudentPassword(),
      })
      .expect(204);
    await student.post(previewUrl()).expect(403);
    await student.post(syncUrl(), { changeHash: WRONG_HASH }).expect(403);
  });

  it('limits previews to 10 per admin per minute', async () => {
    for (let i = 0; i < 10; i++) await admin.post(previewUrl()).expect(200);
    const res = await admin.post(previewUrl()).expect(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });

  it('refuses a changed sheet or nothing to sync at queueing, and retrying a student job', async () => {
    changed();
    const before = await ctx.prisma.syncJob.count();
    // The confirm route runs the preview again: another change list is refused at once.
    const changedSheet = await admin.post(syncUrl(), { changeHash: WRONG_HASH }).expect(409);
    expect(changedSheet.body.error.code).toBe('STUDENT_SHEET_CHANGED');
    // Nothing to change: refused, no job.
    reader.set(T1, programTerm1Workbook());
    const empty = (await admin.post(previewUrl()).expect(200)).body;
    expect(empty.canConfirm).toBe(false);
    const nothing = await admin.post(syncUrl(), { changeHash: empty.changeHash }).expect(422);
    expect(nothing.body.error.code).toBe('NOTHING_TO_SYNC');
    expect(await ctx.prisma.syncJob.count()).toBe(before);

    const adminId = (await ctx.prisma.user.findFirstOrThrow({ where: { username: 'admin' } })).id;
    const failed = await ctx.prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId,
        termId,
        requestedById: adminId,
        studentId,
        studentChangeHash: WRONG_HASH,
        status: 'FAILED',
        failureCode: 'STUDENT_SHEET_CHANGED',
        finishedAt: new Date(),
      },
    });
    const retry = await admin.post(`${V1}/sync/${failed.id}/retry`).expect(409);
    expect(retry.body.error.code).toBe('STUDENT_SYNC_RETRY');
    // Also once the student is gone (student_id NULL, the hash stays).
    await ctx.prisma.syncJob.update({ where: { id: failed.id }, data: { studentId: null } });
    expect((await admin.post(`${V1}/sync/${failed.id}/retry`).expect(409)).body.error.code).toBe(
      'STUDENT_SYNC_RETRY',
    );
  });

  it('refuses a student listed twice in ALL', async () => {
    const book = programTerm1Workbook();
    const row = book.tabs['ALL']!.find((r) => r[0] === code(S))!;
    book.tabs['ALL']!.push([...row]);
    reader.set(T1, book);
    expect((await admin.post(previewUrl()).expect(422)).body.error.code).toBe(
      'DUPLICATE_IN_ROSTER',
    );
  });

  it('keeps the last full sync in monitoring after a student sync', async () => {
    const before = (
      await admin.get(`${V1}/monitoring/terms/${generationId}/1/subjects`).expect(200)
    ).body.lastSync;
    expect(before.jobId).not.toBeNull();
    changed();
    const { changeHash } = (await admin.post(previewUrl()).expect(200)).body;
    const { jobId } = (await admin.post(syncUrl(), { changeHash }).expect(202)).body;
    expect((await run(jobId)).status).toBe('SUCCEEDED');
    const after = (await admin.get(`${V1}/monitoring/terms/${generationId}/1/subjects`).expect(200))
      .body.lastSync;
    expect(after).toEqual(before);
  });

  it('one sync of the term at a time, in both directions', async () => {
    changed();
    const { changeHash } = (await admin.post(previewUrl()).expect(200)).body;
    const { jobId } = (await admin.post(syncUrl(), { changeHash }).expect(202)).body;
    // A student job of the term blocks a full sync, a pending sheet's sync and another preview.
    expect(
      (await admin.post(`${V1}/sync`, { scope: 'SOURCE', sourceId }).expect(409)).body.error.code,
    ).toBe('SYNC_IN_PROGRESS');
    expect((await admin.post(previewUrl()).expect(409)).body.error.code).toBe('SYNC_IN_PROGRESS');
    expect((await admin.post(syncUrl(), { changeHash }).expect(409)).body.error.code).toBe(
      'SYNC_IN_PROGRESS',
    );
    await run(jobId);
    // And a full sync blocks a student sync.
    const full = (await admin.post(`${V1}/sync`, { scope: 'SOURCE', sourceId }).expect(202)).body;
    expect((await admin.post(previewUrl()).expect(409)).body.error.code).toBe('SYNC_IN_PROGRESS');
    expect((await admin.post(syncUrl(), { changeHash }).expect(409)).body.error.code).toBe(
      'SYNC_IN_PROGRESS',
    );
    await run(full.jobId);
  });

  it('refuses a student not in ALL, a graduated generation and a pending replacement', async () => {
    const book = programTerm1Workbook();
    book.tabs['ALL'] = book.tabs['ALL']!.filter((r) => r[0] !== code(S));
    reader.set(T1, book);
    expect((await admin.post(previewUrl()).expect(422)).body.error.code).toBe(
      'STUDENT_NOT_IN_SHEET',
    );

    reader.set(T1, programTerm1Workbook());
    await ctx.prisma.googleSheetSource.create({
      data: {
        generationId,
        termId,
        spreadsheetId: T2,
        status: 'PENDING',
        label: 'New',
        createdById: (await ctx.prisma.user.findFirstOrThrow({ where: { username: 'admin' } })).id,
      },
    });
    expect((await admin.post(previewUrl()).expect(409)).body.error.code).toBe(
      'REPLACEMENT_PENDING',
    );
    expect(
      (await admin.post(syncUrl(), { changeHash: WRONG_HASH }).expect(409)).body.error.code,
    ).toBe('REPLACEMENT_PENDING');
    await ctx.prisma.googleSheetSource.deleteMany({ where: { status: 'PENDING' } });

    await ctx.prisma.generation.update({
      where: { id: generationId },
      data: { startDate: new Date('2019-01-01'), endDate: new Date('2020-01-01') },
    });
    expect((await admin.post(previewUrl()).expect(409)).body.error.code).toBe(
      'GENERATION_GRADUATED',
    );
    expect(await ctx.prisma.syncJob.count({ where: { studentId: { not: null } } })).toBe(0);
  });

  it('a student with a student-sync job can still be deleted (job keeps no student)', async () => {
    const adminId = (await ctx.prisma.user.findFirstOrThrow({ where: { username: 'admin' } })).id;
    const unused = await ctx.prisma.student.create({
      data: {
        studentCode: 'PNC2099-901',
        fullName: 'Test Person',
        generation: { connect: { id: generationId } },
        user: { create: { username: 'pnc2099-901', role: 'STUDENT', passwordHash: 'x' } },
      },
    });
    const job = await ctx.prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId,
        termId,
        requestedById: adminId,
        studentId: unused.id,
        studentChangeHash: WRONG_HASH,
        status: 'FAILED',
        finishedAt: new Date(),
      },
    });
    // While a student job of the generation is unfinished, the deletion is refused cleanly.
    const live = await ctx.prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId,
        termId,
        requestedById: adminId,
        studentId: unused.id,
        studentChangeHash: WRONG_HASH,
      },
    });
    const refused = await admin
      .delete(`${V1}/students/${unused.id}`)
      .send({ confirmStudentId: 'PNC2099-901' })
      .expect(409);
    expect(refused.body.error.code).toBe('SYNC_RUNNING');
    expect((await ctx.prisma.syncJob.findUniqueOrThrow({ where: { id: live.id } })).studentId).toBe(
      unused.id,
    );
    await ctx.prisma.syncJob.update({
      where: { id: live.id },
      data: { status: 'FAILED', finishedAt: new Date() },
    });
    await admin
      .delete(`${V1}/students/${unused.id}`)
      .send({ confirmStudentId: 'PNC2099-901' })
      .expect(200);
    expect(
      (await ctx.prisma.syncJob.findUniqueOrThrow({ where: { id: job.id } })).studentId,
    ).toBeNull();
  });
});
