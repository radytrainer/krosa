import { InMemorySheetsReader } from '@ssrs/sheets/testing';
import { textDoc } from './support/comment-doc.js';
import { testAdminPassword, testStudentPassword } from './support/credentials.js';
import {
  api,
  clearRateLimits,
  createTestApp,
  insertSession,
  login,
  resetState,
  seedUser,
  type TestContext,
} from './support/test-app.js';

/**
 * Generation lifecycle (docs/decisions.md GL): Graduated (computed) read-only rules, changing a
 * generation code, deleting an archived generation, deleting a student account created by
 * mistake. Student IDs only; no real names.
 */
const ADMIN = { username: 'admin', password: testAdminPassword() };
const STUDENT = { username: 'GEN26-0001', password: testStudentPassword() };
const V1 = '/api/v1/admin';

const SHEET_OLD = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789OLD';
const SHEET_NEW = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789NEW';
const SHEET_BAD = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789BAD';
const SHEET_THIRD = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789TRD';
const meta = (code: string) => ({
  title: 'Term 1',
  tabs: {
    _meta: [
      ['generation_code', code],
      ['education_term', 1],
    ],
  },
});

describe('Generation lifecycle (integration)', () => {
  let ctx: TestContext;
  const reader = new InMemorySheetsReader()
    .set(SHEET_OLD, meta('GEN2026'))
    .set(SHEET_NEW, meta('GEN2026B'))
    .set(SHEET_THIRD, meta('GEN1999'))
    .fail(SHEET_BAD, 'SHEET_NOT_FOUND');
  let adminId: string;
  let generationId: string;
  let termId: string;
  let studentId: string;
  let studentUserId: string;

  beforeAll(async () => {
    ctx = await createTestApp({ sheetsReader: reader });
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetState(ctx);
    adminId = (await seedUser(ctx, { ...ADMIN, role: 'ADMIN' })).id;
    const studentUser = await seedUser(ctx, { ...STUDENT, role: 'STUDENT' });
    studentUserId = studentUser.id;
    const generation = await ctx.prisma.generation.findFirstOrThrow();
    generationId = generation.id;
    termId = (await ctx.prisma.term.create({ data: { generationId, number: 1, name: 'Term 1' } }))
      .id;
    studentId = (await ctx.prisma.student.findUniqueOrThrow({ where: { userId: studentUser.id } }))
      .id;
  });

  const admin = async () => api(await login(ctx, ADMIN.username, ADMIN.password));
  const del = async (a: ReturnType<typeof api>, body: object) =>
    a.delete(`${V1}/generations/${generationId}`).send(body);
  const graduate = () =>
    ctx.prisma.generation.update({
      where: { id: generationId },
      data: { endDate: new Date('2026-01-02') }, // before today in Phnom Penh
    });
  const source = (spreadsheetId: string, status: 'ACTIVE' | 'PENDING' | 'DISABLED' = 'ACTIVE') =>
    ctx.prisma.googleSheetSource.create({
      data: { generationId, termId, spreadsheetId, label: 'Main', status, createdById: adminId },
    });

  describe('Graduated', () => {
    it('is computed from the end date, read-only except end date, name and batch number', async () => {
      const a = await admin();
      await graduate();
      const detail = await a.get(`${V1}/generations/${generationId}`).expect(200);
      expect(detail.body).toMatchObject({ status: 'GRADUATED', endDateMissing: false });
      const list = await a.get(`${V1}/generations?status=GRADUATED`).expect(200);
      expect(list.body.data.map((g: { id: string }) => g.id)).toEqual([generationId]);
      expect((await a.get(`${V1}/generations?status=ACTIVE`).expect(200)).body.data).toEqual([]);

      const term = await a.patch(`${V1}/terms/${termId}`, { name: 'T1' }).expect(409);
      expect(term.body.error.code).toBe('GENERATION_GRADUATED');
      const start = await a
        .patch(`${V1}/generations/${generationId}`, { startDate: '2025-12-01' })
        .expect(409);
      expect(start.body.error.code).toBe('GENERATION_GRADUATED');
      const sync = await a.post(`${V1}/sync`, { scope: 'GENERATION', generationId }).expect(409);
      expect(sync.body.error.code).toBe('GENERATION_GRADUATED');

      await a
        .patch(`${V1}/generations/${generationId}`, { name: 'Renamed', batchNumber: 9 })
        .expect(200);
      await a
        .patch(`${V1}/students/${studentId}/name`, { fullName: 'Corrected Example' })
        .expect(200);

      const dash = await a.get(`${V1}/dashboard`).expect(200);
      expect(dash.body.generations).toEqual({ active: 0, graduated: 1, archived: 0 });

      // Moving the end date forward makes it Active again, audited separately.
      const moved = await a
        .patch(`${V1}/generations/${generationId}`, { endDate: '2099-12-31' })
        .expect(200);
      expect(moved.body.status).toBe('ACTIVE');
      const audit = await ctx.prisma.auditLog.findFirstOrThrow({
        where: { action: 'generation.end_date_changed' },
      });
      expect(audit.metadata).toEqual({
        from: '2026-01-02',
        to: '2099-12-31',
        statusBefore: 'GRADUATED',
        statusAfter: 'ACTIVE',
      });
      // The same end date again: still audited, as a plain update.
      const updatedBefore = await ctx.prisma.auditLog.count({
        where: { action: 'generation.updated' },
      });
      await a.patch(`${V1}/generations/${generationId}`, { endDate: '2099-12-31' }).expect(200);
      expect(await ctx.prisma.auditLog.count({ where: { action: 'generation.updated' } })).toBe(
        updatedBefore + 1,
      );
      expect(
        await ctx.prisma.auditLog.count({ where: { action: 'generation.end_date_changed' } }),
      ).toBe(1);
    });

    it('unarchiving gives Active or Graduated by end date', async () => {
      const a = await admin();
      await graduate();
      await a.post(`${V1}/generations/${generationId}/archive`).expect(200);
      const res = await a.post(`${V1}/generations/${generationId}/activate`).expect(200);
      expect(res.body.status).toBe('GRADUATED');
      const audit = await ctx.prisma.auditLog.findFirstOrThrow({
        where: { action: 'generation.activated' },
      });
      expect(audit.metadata).toEqual({ resultingStatus: 'GRADUATED' });
    });
  });

  describe('Edit code', () => {
    it('checks the connected sheets, changes the code and audits it', async () => {
      const a = await admin();
      await source(SHEET_OLD);
      await source(SHEET_BAD, 'PENDING');
      // A sheet of another term whose _meta names a third code.
      const term2 = await ctx.prisma.term.create({
        data: { generationId, number: 2, name: 'Term 2' },
      });
      await ctx.prisma.googleSheetSource.create({
        data: {
          generationId,
          termId: term2.id,
          spreadsheetId: SHEET_THIRD,
          label: 'T2',
          createdById: adminId,
        },
      });
      // A disabled sheet is not counted.
      await ctx.prisma.googleSheetSource.create({
        data: {
          generationId,
          termId,
          spreadsheetId: SHEET_NEW,
          label: 'Old',
          status: 'DISABLED',
          createdById: adminId,
        },
      });
      const check = await a
        .get(`${V1}/generations/${generationId}/code-change?code=GEN2026B`)
        .expect(200);
      expect(check.body).toEqual({
        code: 'GEN2026B',
        valid: true,
        taken: false,
        sheets: { total: 3, willMismatch: 1, alreadyNew: 0, other: 1, unreadable: 1 },
      });
      // Cached for a minute: a changed _meta is not read again while the admin types.
      reader.set(SHEET_OLD, meta('GEN2026B'));
      try {
        const again = await a
          .get(`${V1}/generations/${generationId}/code-change?code=GEN2026B`)
          .expect(200);
        expect(again.body.sheets.willMismatch).toBe(1);
      } finally {
        reader.set(SHEET_OLD, meta('GEN2026'));
      }
      const invalid = await a
        .get(`${V1}/generations/${generationId}/code-change?code=a`)
        .expect(200);
      expect(invalid.body.valid).toBe(false);

      const same = await a
        .patch(`${V1}/generations/${generationId}/code`, { code: 'GEN2026' })
        .expect(422);
      expect(same.body.error.code).toBe('CODE_UNCHANGED');
      await a.patch(`${V1}/generations/${generationId}/code`, { code: 'bad code!' }).expect(400);

      const res = await a
        .patch(`${V1}/generations/${generationId}/code`, { code: 'GEN2026B' })
        .expect(200);
      expect(res.body.code).toBe('GEN2026B');
      const audit = await ctx.prisma.auditLog.findFirstOrThrow({
        where: { action: 'generation.code_changed' },
      });
      expect(audit.metadata).toEqual({ from: 'GEN2026', to: 'GEN2026B' });
    });

    it('refuses a taken code and a generation that is not Active', async () => {
      const a = await admin();
      await ctx.prisma.generation.create({
        data: { code: 'GEN2027', name: 'Other', startDate: new Date('2027-01-01') },
      });
      const taken = await a
        .patch(`${V1}/generations/${generationId}/code`, { code: 'gen2027' })
        .expect(409);
      expect(taken.body.error.code).toBe('GENERATION_CODE_EXISTS');
      const check = await a
        .get(`${V1}/generations/${generationId}/code-change?code=gen2027`)
        .expect(200);
      expect(check.body.taken).toBe(true);

      await graduate();
      const grad = await a
        .patch(`${V1}/generations/${generationId}/code`, { code: 'GEN2026C' })
        .expect(409);
      expect(grad.body.error.code).toBe('GENERATION_GRADUATED');
      await a.get(`${V1}/generations/${generationId}/code-change?code=GEN2026C`).expect(409);
    });
  });

  describe('Delete a generation', () => {
    it('checks password, typed code and archived, in that order', async () => {
      const a = await admin();
      const wrong = await del(a, { confirmCode: 'GEN2026', password: 'not-the-password' });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error.code).toBe('INVALID_PASSWORD');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: adminId } });
      expect(user.failedLoginCount).toBe(1);
      const failure = await ctx.prisma.auditLog.findFirstOrThrow({
        where: { action: 'auth.reauth.failure' },
      });
      expect(JSON.stringify(failure)).not.toContain('not-the-password');

      const code = await del(a, { confirmCode: 'gen2026', password: ADMIN.password });
      expect(code.status).toBe(422);
      expect(code.body.error.code).toBe('CONFIRMATION_MISMATCH');

      const active = await del(a, { confirmCode: 'GEN2026', password: ADMIN.password });
      expect(active.status).toBe(409);
      expect(active.body.error.code).toBe('GENERATION_NOT_ARCHIVED');
      expect(await ctx.prisma.generation.count({ where: { id: generationId } })).toBe(1);
    });

    it('wrong passwords escalate to the account lockout; a correct one resets it', async () => {
      const a = await admin();
      for (let i = 0; i < 5; i++) {
        // Clear only the per-minute limits, so the failures reach the account counter.
        await clearRateLimits(ctx);
        const res = await del(a, { confirmCode: 'GEN2026', password: `wrong-${i}` });
        expect(res.status).toBe(400);
      }
      const locked = await ctx.prisma.user.findUniqueOrThrow({ where: { id: adminId } });
      expect(locked.failedLoginCount).toBe(5);
      expect(locked.lockedUntil).not.toBeNull();
      expect(await ctx.prisma.auditLog.count({ where: { action: 'auth.account.locked' } })).toBe(1);

      // The Redis lockout now refuses even the right password (429), like sign-in.
      const refused = await del(a, { confirmCode: 'GEN2026', password: ADMIN.password });
      expect(refused.status).toBe(429);

      // Once the Redis lock is gone, the right password resets the account counter.
      const keys = await ctx.redis.keys('ssrs:v1:auth:login:*');
      if (keys.length > 0) await ctx.redis.del(...keys);
      await clearRateLimits(ctx);
      const ok = await del(a, { confirmCode: 'GEN2026', password: ADMIN.password });
      expect(ok.status).toBe(409); // past the password: the generation is not archived
      const reset = await ctx.prisma.user.findUniqueOrThrow({ where: { id: adminId } });
      expect(reset).toMatchObject({ failedLoginCount: 0, lockedUntil: null });
    });

    it('rate-limits re-authentication like sign-in (429 with retryAfterSeconds)', async () => {
      const a = await admin();
      let last = 0;
      let body: { error: { code: string; retryAfterSeconds?: number } } | undefined;
      for (let i = 0; i < 30 && last !== 429; i++) {
        const res = await del(a, { confirmCode: 'GEN2026', password: `wrong-${i}` });
        last = res.status;
        body = res.body;
      }
      expect(last).toBe(429);
      expect(body!.error.retryAfterSeconds).toBeGreaterThan(0);
      await clearRateLimits(ctx);
    });

    it('refuses while busy, then deletes everything and ends the students’ sessions', async () => {
      const a = await admin();
      const studentSession = api(await login(ctx, STUDENT.username, STUDENT.password));
      await studentSession.get('/api/v1/auth/me').expect(200);
      // Students never get the admin routes.
      await studentSession.get(`${V1}/generations/${generationId}/deletion-preview`).expect(403);
      await studentSession
        .delete(`${V1}/generations/${generationId}`)
        .send({ confirmCode: 'GEN2026', password: STUDENT.password })
        .expect(403);
      await studentSession.get(`${V1}/generations/${generationId}/code-change?code=X1`).expect(403);
      await studentSession
        .patch(`${V1}/generations/${generationId}/code`, { code: 'X1' })
        .expect(403);

      const card = await a
        .post(`${V1}/followup/cards`, { studentId, doc: textDoc('Invented reason') })
        .expect(201);
      await a
        .post(`${V1}/followup/cards/${card.body.id}/comments`, { doc: textDoc('x') })
        .expect(201);
      const label = await a
        .post(`${V1}/followup/labels`, { name: 'Invented label', color: 'red' })
        .expect(201);
      await a.put(`${V1}/followup/cards/${card.body.id}/labels/${label.body.id}`).expect(204);
      await a.post(`${V1}/generations/${generationId}/archive`).expect(200);
      const job = await ctx.prisma.syncJob.create({
        data: { scope: 'GENERATION', generationId, requestedById: adminId },
      });
      const file = {
        cardId: card.body.id as string,
        kind: 'FILE' as const,
        fileName: 'invented.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1,
        uploadedBy: card.body.createdBy.id as string,
      };
      const kept = await ctx.prisma.followupAttachment.create({ data: file });
      // Already gone from storage: not counted, not queued.
      await ctx.prisma.followupAttachment.create({
        data: { ...file, status: 'FAILED', purgedAt: new Date() },
      });
      const followup = { followupCards: 1, followupComments: 1, followupFiles: 1 };
      const preview = await a.get(`${V1}/generations/${generationId}/deletion-preview`).expect(200);
      expect(preview.body).toMatchObject({ code: 'GEN2026', archived: true, busy: true });
      expect(preview.body.counts).toMatchObject({
        terms: 1,
        students: 1,
        users: 1,
        syncJobs: 1,
        ...followup,
      });
      const busy = await del(a, { confirmCode: 'GEN2026', password: ADMIN.password });
      expect(busy.status).toBe(409);
      expect(busy.body.error.code).toBe('GENERATION_BUSY');

      await ctx.prisma.syncJob.update({
        where: { id: job.id },
        data: { status: 'FAILED', finishedAt: new Date() },
      });
      const res = await del(a, { confirmCode: 'GEN2026', password: ADMIN.password });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        deleted: true,
        counts: { students: 1, terms: 1, ...followup },
      });
      expect(await ctx.prisma.followupCard.count()).toBe(0);
      expect(await ctx.prisma.followupAttachment.count()).toBe(0);
      expect((await ctx.prisma.followupFileDeletion.findMany()).map((d) => d.attachmentId)).toEqual(
        [kept.id],
      );
      expect(await ctx.prisma.generation.count({ where: { id: generationId } })).toBe(0);
      expect(await ctx.prisma.student.count()).toBe(0);
      expect(await ctx.prisma.auditLog.count({ where: { action: 'generation.deleted' } })).toBe(1);

      await studentSession.get('/api/v1/auth/me').expect(401);
      const relogin = await api(await login(ctx, ADMIN.username, ADMIN.password)).get(
        `${V1}/students`,
      );
      expect(relogin.status).toBe(200);
    });
  });

  describe('Delete a student created by mistake', () => {
    it('allows an unused account and removes only it', async () => {
      const a = await admin();
      const other = await seedUser(ctx, {
        username: 'GEN26-0002',
        password: STUDENT.password,
        role: 'STUDENT',
      });
      const check = await a.get(`${V1}/students/${studentId}/deletion-check`).expect(200);
      expect(check.body).toEqual({
        allowed: true,
        reason: null,
        termNumber: null,
        counts: {
          enrollments: 0,
          scores: 0,
          scoreRevisions: 0,
          studentTerms: 0,
          studentIssues: 0,
          sessions: 0,
        },
      });
      const mismatch = await a
        .delete(`${V1}/students/${studentId}`)
        .send({ confirmStudentId: 'GEN26-0009' });
      expect(mismatch.status).toBe(422);
      expect(mismatch.body.error.code).toBe('CONFIRMATION_MISMATCH');

      // A session the student never used (no sign-in recorded): its token stops at once.
      const unused = api(await insertSession(ctx, studentUserId));
      await unused.get('/api/v1/auth/me').expect(200);
      const res = await a
        .delete(`${V1}/students/${studentId}`)
        .send({ confirmStudentId: 'gen26-0001' });
      expect(res.status).toBe(200);
      expect(res.body.deleted).toBe(true);
      expect(res.body.counts.sessions).toBe(1);
      await unused.get('/api/v1/auth/me').expect(401);
      expect(await ctx.prisma.student.count({ where: { id: studentId } })).toBe(0);
      expect(await ctx.prisma.user.count({ where: { id: other.id } })).toBe(1);
      const audit = await ctx.prisma.auditLog.findFirstOrThrow({
        where: { action: 'student.deleted' },
      });
      expect(audit.metadata).toMatchObject({ studentCode: 'GEN26-0001' });
    });

    it('refuses a student with a follow-up card, saying no more than that', async () => {
      const a = await admin();
      await a
        .post(`${V1}/followup/cards`, { studentId, doc: textDoc('Invented reason') })
        .expect(201);
      const check = await a.get(`${V1}/students/${studentId}/deletion-check`).expect(200);
      expect(check.body).toMatchObject({ allowed: false, reason: 'HAS_FOLLOWUP_CARD' });
      const res = await a
        .delete(`${V1}/students/${studentId}`)
        .send({ confirmStudentId: 'GEN26-0001' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'STUDENT_PROTECTED',
        reason: 'HAS_FOLLOWUP_CARD',
        message: 'This student has a follow-up card.',
      });
      expect(await ctx.prisma.student.count({ where: { id: studentId } })).toBe(1);
    });

    it('refuses data in a term with no connected or a removed sheet (TERM_NO_SHEET, TERM_SHEET_REMOVED)', async () => {
      const a = await admin();
      // Term 1 has never had a sheet: a comment there is protected.
      const course = await ctx.prisma.course.create({ data: { code: 'TSR101', name: 'Course' } });
      const offering = await ctx.prisma.courseOffering.create({
        data: { termId, generationId, courseId: course.id, externalKey: 'TSR101', title: 'TSR101' },
      });
      await ctx.prisma.enrollment.create({
        data: { studentId, offeringId: offering.id, teacherComment: 'Example comment' },
      });
      const check = await a.get(`${V1}/students/${studentId}/deletion-check`).expect(200);
      expect(check.body).toMatchObject({ allowed: false, reason: 'TERM_NO_SHEET', termNumber: 1 });
      const none = await a
        .delete(`${V1}/students/${studentId}`)
        .send({ confirmStudentId: STUDENT.username });
      expect(none.status).toBe(409);
      expect(none.body.error).toMatchObject({
        code: 'STUDENT_PROTECTED',
        reason: 'TERM_NO_SHEET',
        termNumber: 1,
        message:
          'This student has data in Term 1, which has no connected sheet. Connect the correct sheet and sync, or use the Withdrawn status.',
      });

      // Its synced sheet was removed.
      await ctx.prisma.googleSheetSource.create({
        data: {
          generationId,
          termId,
          spreadsheetId: SHEET_OLD,
          label: 'Removed sheet',
          status: 'DISABLED',
          lastSyncedAt: new Date(),
          createdById: adminId,
        },
      });
      const removed = await a.get(`${V1}/students/${studentId}/deletion-check`).expect(200);
      expect(removed.body).toMatchObject({
        allowed: false,
        reason: 'TERM_SHEET_REMOVED',
        termNumber: 1,
      });
      const res = await a
        .delete(`${V1}/students/${studentId}`)
        .send({ confirmStudentId: STUDENT.username });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'STUDENT_PROTECTED',
        reason: 'TERM_SHEET_REMOVED',
        termNumber: 1,
        message:
          'This student has data in Term 1, whose sheet was removed. Connect the correct sheet and sync, or use the Withdrawn status.',
      });
      expect(await ctx.prisma.student.count({ where: { id: studentId } })).toBe(1);

      // A connected (ACTIVE) sheet whose roster no longer lists the student: deletable.
      await ctx.prisma.googleSheetSource.create({
        data: {
          generationId,
          termId,
          spreadsheetId: SHEET_NEW,
          label: 'Correct sheet',
          createdById: adminId,
          lastRosterRecorded: true,
          lastRosterCodes: [],
        },
      });
      await a
        .delete(`${V1}/students/${studentId}`)
        .send({ confirmStudentId: STUDENT.username })
        .expect(200);
    });

    it('refuses a signed-in account, one listed in ALL, and students get 403', async () => {
      const a = await admin();
      const s = api(await login(ctx, STUDENT.username, STUDENT.password));
      await s.get(`${V1}/students/${studentId}/deletion-check`).expect(403);
      await s
        .delete(`${V1}/students/${studentId}`)
        .send({ confirmStudentId: STUDENT.username })
        .expect(403);

      const check = await a.get(`${V1}/students/${studentId}/deletion-check`).expect(200);
      expect(check.body).toMatchObject({ allowed: false, reason: 'SIGNED_IN' });
      const used = await a
        .delete(`${V1}/students/${studentId}`)
        .send({ confirmStudentId: STUDENT.username });
      expect(used.status).toBe(409);
      expect(used.body.error).toMatchObject({ code: 'STUDENT_PROTECTED', reason: 'SIGNED_IN' });

      await ctx.prisma.user.updateMany({ where: { role: 'STUDENT' }, data: { lastLoginAt: null } });
      await ctx.prisma.googleSheetSource.create({
        data: {
          generationId,
          termId,
          spreadsheetId: SHEET_OLD,
          label: 'Main',
          createdById: adminId,
          lastRosterRecorded: true,
          lastRosterCodes: ['GEN26-0001'],
        },
      });
      const listed = await a
        .delete(`${V1}/students/${studentId}`)
        .send({ confirmStudentId: STUDENT.username });
      expect(listed.status).toBe(409);
      expect(listed.body.error.code).toBe('LISTED_IN_ROSTER');
      expect(await ctx.prisma.student.count({ where: { id: studentId } })).toBe(1);
    });
  });
});
