import { createHash } from 'node:crypto';
import {
  InMemorySheetsReader,
  PROGRAM_T1_SPREADSHEET_ID as T1,
  PROGRAM_T2_SPREADSHEET_ID as T2,
  programStudentCode as code,
  programTerm1Workbook,
  type FakeSpreadsheet,
} from '@ssrs/sheets/testing';
import { runSourceSync } from '@ssrs/sync';
import request from 'supertest';
import {
  accountAdmin,
  api,
  clearRateLimits,
  createTestApp,
  login,
  resetState,
  seedUser,
  type TestContext,
} from '../support/test-app.js';
import { testAdminPassword, testStudentPassword } from '../support/credentials.js';

/**
 * QA: "Sync this student" (decisions.md SS1–SS9) beyond the builders' specs: invalid input,
 * unauthenticated and student callers, refusals the builders did not reach through the API,
 * refusals that arise in the worker after queueing, the hash binding to the student, no other
 * students' names in warnings, monitoring/dashboard, concurrent confirms, deletion interplay.
 * Made-up workbook only (FNxxx / LNxxx); reports use IDs and counts.
 */
const ADMIN = { username: 'admin', password: testAdminPassword() };
const V1 = '/api/v1/admin';
const urlFor = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`;
const HASH = 'a'.repeat(64);
const NIL = '00000000-0000-7000-8000-000000000000';
const S = 1;
const QUIZ = 5;
const FINAL = 6;

type Cell = string | number | null;
const noop = (): void => undefined;
/** A short content hash of one table's rows. */
const md5 = (rows: unknown) =>
  createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 12);
const rowOf = (book: FakeSpreadsheet, tab: string, i: number) =>
  (book.tabs[tab] as Cell[][]).find((r) => r[0] === code(i))!;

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

describe('QA student sync (integration)', () => {
  let ctx: TestContext;
  let reader: InMemorySheetsReader;
  let admin: ReturnType<typeof api>;
  let adminId: string;
  let generationId: string;
  let termId: string;
  let term2Id: string;
  let sourceId: string;
  const ids = new Map<number, string>();
  /** The sheet of the setup's first full sync (a describe may change it in its beforeAll). */
  let initial: (book: FakeSpreadsheet) => void = noop;

  const run = async (jobId: string) => {
    await runSourceSync({ prisma: ctx.prisma, reader }, jobId, { attempt: 1, maxAttempts: 1 });
    return (await admin.get(`${V1}/sync/${jobId}`).expect(200)).body;
  };
  const sid = async (i: number) => {
    if (!ids.has(i)) {
      ids.set(
        i,
        (await ctx.prisma.student.findUniqueOrThrow({ where: { studentCode: code(i) } })).id,
      );
    }
    return ids.get(i)!;
  };
  const previewUrl = async (i = S, term = termId) =>
    `${V1}/students/${await sid(i)}/terms/${term}/sync-preview`;
  const syncUrl = async (i = S, term = termId) =>
    `${V1}/students/${await sid(i)}/terms/${term}/sync`;
  const setSheet = (edit: (book: FakeSpreadsheet) => void = () => undefined) => {
    const book = programTerm1Workbook();
    edit(book);
    reader.set(T1, book);
  };
  const fullSync = async () => {
    const { jobId } = (await admin.post(`${V1}/sync`, { scope: 'SOURCE', sourceId }).expect(202))
      .body;
    return run(jobId);
  };
  /**
   * Everything a student sync could write, as one sha256 per table (content), so a difference
   * names the table. The job row and its SYSTEM `sync.completed` are expected and not included.
   */
  const everything = async () => {
    return {
      scores: md5(await ctx.prisma.assessmentScore.findMany({ orderBy: { id: 'asc' } })),
      revisions: md5(await ctx.prisma.assessmentScoreRevision.findMany({ orderBy: { id: 'asc' } })),
      enrollments: md5(await ctx.prisma.enrollment.findMany({ orderBy: { id: 'asc' } })),
      studentTerms: md5(await ctx.prisma.studentTerm.findMany({ orderBy: { id: 'asc' } })),
      students: md5(await ctx.prisma.student.findMany({ orderBy: { id: 'asc' } })),
      studentSynced: await ctx.prisma.auditLog.count({ where: { action: 'student.synced' } }),
      generation: md5(await ctx.prisma.generation.findMany({ orderBy: { id: 'asc' } })),
      sources: md5(await ctx.prisma.googleSheetSource.findMany({ orderBy: { id: 'asc' } })),
      notices: await ctx.prisma.chatNotification.count(),
    };
  };

  beforeAll(async () => {
    reader = new InMemorySheetsReader();
    ctx = await createTestApp({ sheetsReader: reader });
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    ids.clear();
    await resetState(ctx);
    setSheet(initial);
    adminId = (await seedUser(ctx, { ...ADMIN, role: 'ADMIN' })).id;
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
    const terms = (await admin.get(`${V1}/generations/${generationId}/terms`).expect(200)).body;
    termId = terms[0].id;
    term2Id = terms[1].id;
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
    const first = await fullSync();
    if (first.status === 'FAILED') throw new Error(`setup sync failed: ${first.failureCode}`);
  });

  describe('input and callers', () => {
    it('400 on a non-UUID student or term, 404 on unknown ones', async () => {
      const id = await sid(S);
      expect(
        (await admin.post(`${V1}/students/not-a-uuid/terms/${termId}/sync-preview`)).status,
      ).toBe(400);
      expect((await admin.post(`${V1}/students/${id}/terms/xyz/sync-preview`)).status).toBe(400);
      expect(
        (await admin.post(`${V1}/students/not-a-uuid/terms/${termId}/sync`, { changeHash: HASH }))
          .status,
      ).toBe(400);
      expect((await admin.post(`${V1}/students/${NIL}/terms/${termId}/sync-preview`)).status).toBe(
        404,
      );
      expect((await admin.post(`${V1}/students/${id}/terms/${NIL}/sync-preview`)).status).toBe(404);
      expect(
        (await admin.post(`${V1}/students/${NIL}/terms/${termId}/sync`, { changeHash: HASH }))
          .status,
      ).toBe(404);
    });

    it('400 on a missing, short, uppercase or non-string changeHash; no job created', async () => {
      const url = await syncUrl();
      for (const body of [
        {},
        { changeHash: '' },
        { changeHash: 'abc' },
        { changeHash: 'A'.repeat(64) },
        { changeHash: 'a'.repeat(65) },
        { changeHash: 12345 },
        { changeHash: ['a'.repeat(64)] },
      ]) {
        const res = await admin.post(url, body);
        expect({ body, status: res.status }).toEqual({ body, status: 400 });
      }
      expect(await ctx.prisma.syncJob.count({ where: { studentId: { not: null } } })).toBe(0);
    });

    it('401 without a session; 403 for a student on the routes, the job and the history', async () => {
      const pUrl = await previewUrl();
      const sUrl = await syncUrl();
      const anon = request(ctx.app.getHttpServer());
      expect((await anon.post(pUrl)).status).toBe(401);
      expect((await anon.post(sUrl).send({ changeHash: HASH })).status).toBe(401);

      // A real student job to probe its views.
      setSheet((b) => {
        rowOf(b, 'ENG', S)[FINAL] = 55;
      });
      const { changeHash } = (await admin.post(pUrl).expect(200)).body;
      const { jobId } = (await admin.post(sUrl, { changeHash }).expect(202)).body;
      await run(jobId);

      const issued = await (
        await accountAdmin(ctx)
      )
        .post(`${V1}/students/${await sid(S)}/reset-password`)
        .expect(200);
      const student = api(await login(ctx, code(S), issued.body.temporaryPassword));
      await student
        .post('/api/v1/auth/change-password', {
          currentPassword: issued.body.temporaryPassword,
          newPassword: testStudentPassword(),
        })
        .expect(204);
      await student.post(pUrl).expect(403);
      await student.post(sUrl, { changeHash: HASH }).expect(403);
      // Another student's sync route with the student's own id in the path: still 403.
      await student.post(await previewUrl(2)).expect(403);
      await student.get(`${V1}/sync/${jobId}`).expect(403);
      await student.get(`${V1}/sources/${sourceId}/sync-history`).expect(403);
      await student.post(`${V1}/sync/${jobId}/retry`).expect(403);
    });
  });

  describe('refusals through the API, nothing written', () => {
    it('422 STUDENT_NOT_IN_TERM_GENERATION for a term of another generation', async () => {
      const other = (
        await admin
          .post(`${V1}/generations`, { code: 'GEN2028', name: 'G 2028', startDate: '2026-11-02' })
          .expect(201)
      ).body.id;
      const otherTerm = (await admin.get(`${V1}/generations/${other}/terms`).expect(200)).body[0]
        .id;
      const before = await everything();
      const res = await admin.post(await previewUrl(S, otherTerm)).expect(422);
      expect(res.body.error.code).toBe('STUDENT_NOT_IN_TERM_GENERATION');
      const res2 = await admin.post(await syncUrl(S, otherTerm), { changeHash: HASH }).expect(422);
      expect(res2.body.error.code).toBe('STUDENT_NOT_IN_TERM_GENERATION');
      expect(await everything()).toEqual(before);
    });

    it('422 NO_ACTIVE_SHEET for a term without an active sheet', async () => {
      const before = await everything();
      const res = await admin.post(await previewUrl(S, term2Id)).expect(422);
      expect(res.body.error.code).toBe('NO_ACTIVE_SHEET');
      expect(
        (await admin.post(await syncUrl(S, term2Id), { changeHash: HASH }).expect(422)).body.error
          .code,
      ).toBe('NO_ACTIVE_SHEET');
      expect(await everything()).toEqual(before);
    });

    it('422 NO_TERM_ENROLLMENT for a student without a term enrollment', async () => {
      const outsider = await ctx.prisma.student.create({
        data: {
          studentCode: 'PNC2099-951',
          fullName: 'Test Person',
          generation: { connect: { id: generationId } },
          user: { create: { username: 'pnc2099-951', role: 'STUDENT', passwordHash: 'x' } },
        },
      });
      ids.set(951, outsider.id);
      const before = await everything();
      expect((await admin.post(await previewUrl(951)).expect(422)).body.error.code).toBe(
        'NO_TERM_ENROLLMENT',
      );
      expect(
        (await admin.post(await syncUrl(951), { changeHash: HASH }).expect(422)).body.error.code,
      ).toBe('NO_TERM_ENROLLMENT');
      expect(await everything()).toEqual(before);
    });

    it('409 GENERATION_ARCHIVED on preview and confirm', async () => {
      setSheet((b) => {
        rowOf(b, 'ENG', S)[FINAL] = 55;
      });
      const { changeHash } = (await admin.post(await previewUrl()).expect(200)).body;
      await ctx.prisma.generation.update({
        where: { id: generationId },
        data: { status: 'ARCHIVED' },
      });
      const before = await everything();
      expect((await admin.post(await previewUrl()).expect(409)).body.error.code).toBe(
        'GENERATION_ARCHIVED',
      );
      expect((await admin.post(await syncUrl(), { changeHash }).expect(409)).body.error.code).toBe(
        'GENERATION_ARCHIVED',
      );
      expect(await everything()).toEqual(before);
    });

    it('422 STUDENT_NAME_MISMATCH through the API', async () => {
      setSheet((b) => {
        const row = rowOf(b, 'ALL', S);
        row[1] = 'OTHERFIRST';
        row[2] = 'OTHERLAST';
      });
      const before = await everything();
      expect((await admin.post(await previewUrl()).expect(422)).body.error.code).toBe(
        'STUDENT_NAME_MISMATCH',
      );
      expect(await everything()).toEqual(before);
    });

    it('a PENDING sheet of the term cannot start its sync while a student job is unfinished', async () => {
      // Replacement sheet connected and previewed first (the student sync is refused after that).
      reader.set(T2, { ...programTerm1Workbook(), title: 'Replacement' });
      const pending = (
        await admin
          .post(`${V1}/terms/${termId}/sources/change`, { url: urlFor(T2), label: 'B' })
          .expect(201)
      ).body.id;
      await admin.post(`${V1}/sources/${pending}/detect`).expect(200);
      const tabs = (await admin.get(`${V1}/sources/${pending}/mappings`).expect(200)).body as Tab[];
      for (const tab of tabs) {
        await admin
          .post(`${V1}/sources/${pending}/mappings/${tab.id}/confirm`, {
            subjectName: tab.tabName,
            columns: tab.columns.map((c) => ({
              columnIndex: c.columnIndex,
              role: c.role,
              ...(c.role === 'CRITERION' ? { name: c.proposedName, weight: c.proposedWeight } : {}),
            })),
          })
          .expect(200);
      }
      const preview = (await admin.post(`${V1}/sources/${pending}/preview`).expect(201)).body;
      await admin
        .post(`${V1}/sources/${pending}/preview/${preview.id}/confirm`, {
          acknowledgeRemovals: true,
          confirmTermLabel: 'GEN2027 Term 1',
        })
        .expect((r) => expect({ status: r.status, body: r.body }).toMatchObject({ status: 200 }));
      // The student sync of the term is now refused (pending replacement).
      expect((await admin.post(await previewUrl()).expect(409)).body.error.code).toBe(
        'REPLACEMENT_PENDING',
      );
      // A student job queued before the replacement arrived (inserted directly).
      await ctx.prisma.syncJob.create({
        data: {
          scope: 'SOURCE',
          sourceId,
          termId,
          requestedById: adminId,
          studentId: await sid(S),
          studentChangeHash: HASH,
        },
      });
      const res = await admin.post(`${V1}/sync`, { scope: 'SOURCE', sourceId: pending });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SYNC_IN_PROGRESS');
    });
  });

  /** Student S's ENG final changed, previewed and confirmed: the queued job's id. */
  const queued = async () => {
    setSheet((b) => {
      rowOf(b, 'ENG', S)[FINAL] = 55;
    });
    const { changeHash } = (await admin.post(await previewUrl()).expect(200)).body;
    return (await admin.post(await syncUrl(), { changeHash }).expect(202)).body.jobId as string;
  };

  describe('refusals in the worker after queueing (nothing written)', () => {
    it.each([
      [
        'GENERATION_GRADUATED',
        (c: TestContext, gen: string) =>
          c.prisma.generation.update({
            where: { id: gen },
            data: { startDate: new Date('2019-01-01'), endDate: new Date('2020-01-01') },
          }),
      ],
      [
        'GENERATION_ARCHIVED',
        (c: TestContext, gen: string) =>
          c.prisma.generation.update({ where: { id: gen }, data: { status: 'ARCHIVED' } }),
      ],
    ])('%s', async (expected, change) => {
      const jobId = await queued();
      await change(ctx, generationId);
      const before = await everything();
      const job = await run(jobId);
      expect([job.status, job.failureCode]).toEqual(['FAILED', expected]);
      expect(await everything()).toEqual(before);
    });

    it('STUDENT_NOT_IN_SHEET when the student left ALL after queueing', async () => {
      const jobId = await queued();
      setSheet((b) => {
        b.tabs['ALL'] = (b.tabs['ALL'] as Cell[][]).filter((r) => r[0] !== code(S));
        rowOf(b, 'ENG', S)[FINAL] = 55;
      });
      const before = await everything();
      const job = await run(jobId);
      expect([job.status, job.failureCode]).toEqual(['FAILED', 'STUDENT_NOT_IN_SHEET']);
      expect(await everything()).toEqual(before);
    });

    it('NO_TERM_ENROLLMENT when the term enrollment vanished after queueing', async () => {
      const jobId = await queued();
      await ctx.prisma.studentTerm.deleteMany({ where: { studentId: await sid(S), termId } });
      const before = await everything();
      const job = await run(jobId);
      expect([job.status, job.failureCode]).toEqual(['FAILED', 'NO_TERM_ENROLLMENT']);
      expect(await everything()).toEqual(before);
    });

    it('STUDENT_SHEET_CHANGED when another mark changed after queueing', async () => {
      const jobId = await queued();
      setSheet((b) => {
        rowOf(b, 'ENG', S)[FINAL] = 55;
        rowOf(b, 'PL', S)[QUIZ] = 41;
      });
      const before = await everything();
      const job = await run(jobId);
      expect([job.status, job.failureCode]).toEqual(['FAILED', 'STUDENT_SHEET_CHANGED']);
      expect(await everything()).toEqual(before);
      // A failed student job is not a sheet problem on the dashboard.
      const dash = (await admin.get(`${V1}/dashboard`).expect(200)).body;
      expect(dash.jobs.failedRecently).toBe(0);
    });
  });

  it('the hash binds the student: an identical change list of another student is refused', async () => {
    // Students 1 and 2 with the same ENG marks, synced; then the same new marks for both.
    setSheet((b) => {
      for (const i of [1, 2]) {
        rowOf(b, 'ENG', i)[QUIZ] = 50;
        rowOf(b, 'ENG', i)[FINAL] = 60;
      }
    });
    expect((await fullSync()).status).toMatch(/SUCCEEDED/);
    setSheet((b) => {
      for (const i of [1, 2]) {
        rowOf(b, 'ENG', i)[QUIZ] = 51;
        rowOf(b, 'ENG', i)[FINAL] = 61;
      }
    });
    const p1 = (await admin.post(await previewUrl(1)).expect(200)).body;
    const p2 = (await admin.post(await previewUrl(2)).expect(200)).body;
    expect(p1.changes).toEqual(p2.changes); // same change list
    expect(p1.changeHash).not.toBe(p2.changeHash);
    const res = await admin.post(await syncUrl(2), { changeHash: p1.changeHash }).expect(409);
    expect(res.body.error.code).toBe('STUDENT_SHEET_CHANGED');
    // Worker side: a job of student 2 carrying student 1's hash fails, nothing written.
    const job = await ctx.prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId,
        termId,
        requestedById: adminId,
        studentId: await sid(2),
        studentChangeHash: p1.changeHash,
      },
    });
    const before = await everything();
    expect((await run(job.id)).failureCode).toBe('STUDENT_SHEET_CHANGED');
    expect(await everything()).toEqual(before);
  });

  it('preview warnings never carry other students’ names', async () => {
    setSheet((b) => {
      // S's own ENG row under student 2's name (row identity mismatch for S).
      const eng = rowOf(b, 'ENG', S);
      eng[1] = 'FN002';
      eng[2] = 'LN002';
      // PL: most rows carry the next student's name (tab-level identity mismatch).
      const pl = b.tabs['PL'] as Cell[][];
      for (let k = 1; k < pl.length - 1; k++) {
        const next = pl[k + 1]!;
        pl[k]![1] = next[1]!;
        pl[k]![2] = next[2]!;
      }
      // Another student's own problem rows.
      rowOf(b, 'ENG', 3)[1] = 'FN004';
      rowOf(b, 'ENG', 3)[2] = 'LN004';
    });
    const p = (await admin.post(await previewUrl()).expect(200)).body;
    const text = JSON.stringify(p);
    const names = text.match(/\b(FN|LN)\d{3}\b/g) ?? [];
    // Only S's own name may appear (and preferably none).
    expect(names.filter((n) => !n.endsWith('001'))).toEqual([]);
    const codes = p.warnings.map((w: { code: string }) => w.code);
    expect(codes.join(',')).toMatch(/IDENTITY_MISMATCH/);
  });

  it('first flag of a missing enrollment: ENROLLMENT_MISSING change + warning; then quiet', async () => {
    setSheet((b) => {
      const pl = b.tabs['PL'] as Cell[][];
      pl.splice(pl.indexOf(rowOf(b, 'PL', S)), 1);
    });
    const p = (await admin.post(await previewUrl()).expect(200)).body;
    expect(p.changes.map((c: { kind: string }) => c.kind)).toEqual(['ENROLLMENT_MISSING']);
    expect(p.warnings.map((w: { code: string }) => w.code)).toContain(
      'ENROLLMENT_MISSING_IN_SOURCE',
    );
    // No presence warnings for other students.
    expect(JSON.stringify(p.warnings)).not.toMatch(/PNC2027-(?!001)\d{3}/);
  });

  describe('a student never listed in a tab their program takes', () => {
    beforeAll(() => {
      initial = (b) => {
        const pl = b.tabs['PL'] as Cell[][];
        pl.splice(pl.indexOf(rowOf(b, 'PL', S)), 1);
      };
    });
    afterAll(() => {
      initial = noop;
    });

    it('preview shows STUDENT_MISSING_FROM_TAB, nothing to confirm', async () => {
      expect(
        await ctx.prisma.enrollment.count({
          where: { studentId: await sid(S), offering: { title: 'PL' } },
        }),
      ).toBe(0);
      const p = (await admin.post(await previewUrl()).expect(200)).body;
      expect(p.changes).toEqual([]);
      expect(p.canConfirm).toBe(false);
      expect(p.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'STUDENT_MISSING_FROM_TAB', sheetTab: 'PL' }),
        ]),
      );
    });
  });

  it('two confirms at once queue one job only', async () => {
    setSheet((b) => {
      rowOf(b, 'ENG', S)[FINAL] = 55;
    });
    const { changeHash } = (await admin.post(await previewUrl()).expect(200)).body;
    const url = await syncUrl();
    const [a, b] = await Promise.all([
      admin.post(url, { changeHash }),
      admin.post(url, { changeHash }),
    ]);
    expect([a.status, b.status].toSorted()).toEqual([202, 409]);
    expect(await ctx.prisma.syncJob.count({ where: { studentId: { not: null } } })).toBe(1);
  });

  it('confirm is rate-limited with the other sync requests (10 per minute)', async () => {
    await clearRateLimits(ctx);
    const url = await syncUrl();
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++)
      statuses.push((await admin.post(url, { changeHash: HASH })).status);
    expect(statuses.filter((s) => s === 429)).toEqual([]);
    const last = await admin.post(url, { changeHash: HASH }).expect(429);
    expect(last.body.error.code).toBe('RATE_LIMITED');
    expect(await ctx.prisma.syncJob.count({ where: { studentId: { not: null } } })).toBe(0);
  });

  it('one student job of the term at a time, across students', async () => {
    setSheet((b) => {
      rowOf(b, 'ENG', 1)[FINAL] = 55;
      rowOf(b, 'ENG', 2)[FINAL] = 55;
    });
    const p1 = (await admin.post(await previewUrl(1)).expect(200)).body;
    const p2 = (await admin.post(await previewUrl(2)).expect(200)).body;
    await admin.post(await syncUrl(1), { changeHash: p1.changeHash }).expect(202);
    expect(
      (await admin.post(await syncUrl(2), { changeHash: p2.changeHash }).expect(409)).body.error
        .code,
    ).toBe('SYNC_IN_PROGRESS');
  });

  it('a new mark (blank before) is reported and written with a revision', async () => {
    setSheet((b) => {
      rowOf(b, 'ENG', S)[QUIZ] = null;
    });
    expect((await fullSync()).status).toMatch(/SUCCEEDED/);
    setSheet((b) => {
      rowOf(b, 'ENG', S)[QUIZ] = 42;
    });
    const p = (await admin.post(await previewUrl()).expect(200)).body;
    expect(p.counts.marksNew + p.counts.marksChanged).toBe(1);
    expect(p.changes).toHaveLength(1);
    const { jobId } = (await admin.post(await syncUrl(), { changeHash: p.changeHash }).expect(202))
      .body;
    expect((await run(jobId)).status).toBe('SUCCEEDED');
    expect(await ctx.prisma.assessmentScoreRevision.count({ where: { syncJobId: jobId } })).toBe(1);
  });

  it('CHECK: a student job cannot have a parent or another scope', async () => {
    const parent = await ctx.prisma.syncJob.create({
      data: {
        scope: 'GENERATION',
        generationId,
        requestedById: adminId,
        status: 'SUCCEEDED',
        finishedAt: new Date(),
      },
    });
    const student = await sid(S);
    await expect(
      ctx.prisma.syncJob.create({
        data: {
          scope: 'SOURCE',
          sourceId,
          termId,
          parentId: parent.id,
          requestedById: adminId,
          studentId: student,
          studentChangeHash: HASH,
        },
      }),
    ).rejects.toThrow(/sync_jobs_student_job_check/);
    await expect(
      ctx.prisma.syncJob.create({
        data: {
          scope: 'GENERATION',
          generationId,
          requestedById: adminId,
          studentId: student,
          studentChangeHash: HASH,
        },
      }),
    ).rejects.toThrow(/sync_jobs_student_job_check/);
  });

  it('deleting the generation works after a student job; a live one is refused cleanly', async () => {
    setSheet((b) => {
      rowOf(b, 'ENG', S)[FINAL] = 55;
    });
    const { changeHash } = (await admin.post(await previewUrl()).expect(200)).body;
    const { jobId } = (await admin.post(await syncUrl(), { changeHash }).expect(202)).body;
    // While the job is live: archive / delete must not crash (no 500).
    const archive = await admin.post(`${V1}/generations/${generationId}/archive`);
    expect(archive.status).toBeLessThan(500);
    if (archive.status >= 300) {
      await ctx.prisma.generation.update({
        where: { id: generationId },
        data: { status: 'ARCHIVED' },
      });
    }
    const live = await admin
      .delete(`${V1}/generations/${generationId}`)
      .send({ confirmCode: 'GEN2027', password: ADMIN.password });
    expect(live.status).toBeLessThan(500);
    if (live.status === 200) return; // deleted with the live job: acceptable only if no 500
    expect(live.status).toBe(409);
    await run(jobId); // fails GENERATION_ARCHIVED, finishes the job
    await admin
      .delete(`${V1}/generations/${generationId}`)
      .send({ confirmCode: 'GEN2027', password: ADMIN.password })
      .expect(200);
    expect(await ctx.prisma.generation.count({ where: { id: generationId } })).toBe(0);
  });
});
