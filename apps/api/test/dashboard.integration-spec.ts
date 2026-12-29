import {
  api,
  createTestApp,
  insertSession,
  login,
  resetState,
  seedUser,
  type TestContext,
} from './support/test-app.js';
import { testAdminPassword, testStudentPassword } from './support/credentials.js';

const ADMIN = { username: 'admin', password: testAdminPassword() };
const STUDENT = { username: 'GEN26-0001', password: testStudentPassword() };

describe('Admin dashboard (integration)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetState(ctx);
  });

  it('returns counts and recent jobs to admins only', async () => {
    const adminUser = await seedUser(ctx, { ...ADMIN, role: 'ADMIN' });
    await seedUser(ctx, { ...STUDENT, role: 'STUDENT' });
    await seedUser(ctx, {
      username: 'GEN26-0002',
      password: STUDENT.password,
      role: 'STUDENT',
      status: 'PENDING',
    });
    const generation = await ctx.prisma.generation.findFirstOrThrow();
    await ctx.prisma.syncJob.create({
      data: {
        scope: 'GENERATION',
        generationId: generation.id,
        status: 'FAILED',
        failureCode: 'NO_SOURCES',
        requestedById: adminUser.id,
        finishedAt: new Date(),
      },
    });

    const admin = api(await login(ctx, ADMIN.username, ADMIN.password));
    const res = await admin.get('/api/v1/admin/dashboard').expect(200);
    expect(res.body).toMatchObject({
      generations: { active: 1, archived: 0 },
      students: { total: 2, pending: 1, active: 1, disabled: 0 },
      sources: { active: 0, disabled: 0 },
      offerings: { total: 0, visible: 0, withoutPublishedScheme: 0 },
      jobs: { active: 0, failedRecently: 1, failedWindowDays: 7 },
    });
    expect(res.body.recentJobs).toHaveLength(1);
    expect(res.body.recentJobs[0]).toMatchObject({ status: 'FAILED', scope: 'GENERATION' });

    const student = api(await login(ctx, STUDENT.username, STUDENT.password));
    await student.get('/api/v1/admin/dashboard').expect(403);
  });

  it('gives recent jobs without sheet, staff, student or error text to a caller without sync.read', async () => {
    const seed = (username: string, staffRole: 'MANAGER' | 'TRAINER') =>
      seedUser(ctx, { username, password: '', passwordHash: 'unused', role: 'STAFF', staffRole });
    const managerUser = await seed('zq-manager', 'MANAGER');
    const trainerUser = await seed('zq-trainer', 'TRAINER');
    await seedUser(ctx, { ...STUDENT, passwordHash: 'unused', role: 'STUDENT' });
    const p = ctx.prisma;
    const student = await p.student.findFirstOrThrow();
    const generation = await p.generation.findFirstOrThrow();
    const term = await p.term.create({
      data: { generationId: generation.id, number: 1, name: 'Term 1' },
    });
    const source = await p.googleSheetSource.create({
      data: {
        generationId: generation.id,
        termId: term.id,
        spreadsheetId: 'zq-spreadsheet-id-0123456789-0123456789-01',
        label: 'zq-label',
        spreadsheetTitle: 'zq-title',
        createdById: managerUser.id,
      },
    });
    const job = {
      scope: 'SOURCE' as const,
      sourceId: source.id,
      termId: term.id,
      requestedById: managerUser.id,
      startedAt: new Date(),
      finishedAt: new Date(),
    };
    await p.syncJob.create({
      data: {
        ...job,
        status: 'FAILED',
        failureCode: 'SHEET_NOT_SHARED',
        failureMessage:
          'The service account cannot open this spreadsheet. Share it with zq-robot@example.com (Viewer).',
        counts: { newStudents: { ids: [student.id] }, replacement: { accountsProtected: 1 } },
        queuedAt: new Date(Date.now() - 1000),
      },
    });
    await p.syncJob.create({
      data: {
        ...job,
        status: 'SUCCEEDED',
        studentId: student.id,
        studentChangeHash: 'a'.repeat(64),
      },
    });
    await p.syncJob.create({
      data: {
        scope: 'ALL',
        termNumber: 1,
        status: 'FAILED',
        failureCode: 'NO_SOURCES',
        requestedById: managerUser.id,
        queuedAt: new Date(Date.now() - 2000),
        finishedAt: new Date(),
      },
    });
    const manager = api(await insertSession(ctx, managerUser.id));
    const trainer = api(await insertSession(ctx, trainerUser.id));

    // With sync.read: the same whole jobs as the sync list.
    const full = (await manager.get('/api/v1/admin/dashboard').expect(200)).body;
    const list = (await manager.get('/api/v1/admin/sync?page=1&pageSize=5').expect(200)).body;
    expect(full.recentJobs).toEqual(list.data);
    expect(full.recentJobs).toHaveLength(3);
    expect(full.recentJobs[0].student).toEqual({ id: student.id, studentCode: STUDENT.username });
    expect(full.recentJobs[1]).toMatchObject({
      source: { spreadsheetId: 'zq-spreadsheet-id-0123456789-0123456789-01', label: 'zq-label' },
      requestedBy: { username: 'zq-manager' },
      failureMessage: expect.stringContaining('zq-robot@example.com'),
      counts: { newStudents: { ids: [student.id] } },
    });

    const res = await trainer.get('/api/v1/admin/dashboard').expect(200);
    const { recentJobs, ...rest } = res.body;
    const { recentJobs: _jobs, ...fullRest } = full;
    expect(rest).toEqual(fullRest);
    expect(recentJobs).toHaveLength(3);
    for (const [i, row] of recentJobs.entries()) {
      const whole = full.recentJobs[i];
      expect(row).toEqual({
        id: whole.id,
        scope: whole.scope,
        status: whole.status,
        phase: whole.phase,
        progress: whole.progress,
        errorCount: whole.errorCount,
        warningCount: whole.warningCount,
        failureCode: whole.failureCode,
        source: whole.source && { generation: whole.source.generation, term: whole.source.term },
        singleStudent: whole.student !== null,
        generation: whole.generation,
        termNumber: whole.termNumber,
        queuedAt: whole.queuedAt,
        startedAt: whole.startedAt,
        finishedAt: whole.finishedAt,
      });
    }
    expect(recentJobs.map((j: { singleStudent: boolean }) => j.singleStudent)).toEqual([
      true,
      false,
      false,
    ]);
    expect(full.recentJobs[0]).not.toHaveProperty('singleStudent');
    expect(recentJobs[1]).toMatchObject({
      failureCode: 'SHEET_NOT_SHARED',
      source: { term: { number: 1, name: 'Term 1' } },
    });
    for (const hidden of ['zq-', 'service account', STUDENT.username]) {
      expect(res.text).not.toContain(hidden);
    }
    for (const id of [student.id, managerUser.id, source.id]) expect(res.text).not.toContain(id);
  });
});
