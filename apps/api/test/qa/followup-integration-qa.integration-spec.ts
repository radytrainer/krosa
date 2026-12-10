/* eslint-disable -- QA suite: supertest .expect() chains and evidence helpers */
/* oxlint-disable unicorn/consistent-function-scoping -- the suite's helpers use its test app */
import fs from 'node:fs';
import { applyGradeDefaults } from '@ssrs/database';
import request from 'supertest';
import { testAdminPassword, testPassword } from '../support/credentials.js';
import {
  api,
  clearRateLimits,
  createTestApp,
  login,
  resetState,
  seedUser,
  WEB_ORIGIN,
  type TestContext,
} from '../support/test-app.js';

/**
 * QA: Follow-up integration (contract docs/integration/follow-up-api.md, decisions.md FU1–FU21).
 * Gaps not covered by the builders' specs:
 *  - admin and student sessions refused on all four integration data routes;
 *  - the API's own log output (pino, LOG_LEVEL=info) and the audit table never carry a password,
 *    a bot token, a student name or the search text;
 *  - updatedAt moves through the real admin flows (name edit, study status, class rename,
 *    program/class assignment, current term) and the change comes back in an incremental sync;
 *  - adversarial parameters.
 * Invented IDs and names only.
 */
const V1 = '/api/v1';
const INT = `${V1}/integration`;
const BOT = { username: 'qa-followup-bot', password: testPassword('qa-followup-bot') };
const ADMIN = { username: 'qa-admin', password: testAdminPassword() };
const GEN = 'QAGEN27';
/** Invented names; a distinctive token so a log hit is unambiguous. */
const NAME_A = 'Zorvath Quellin';
const NAME_KH = 'ក្វែលីន ហ្សូវ៉ាត';
const SEARCH_TEXT = 'Quelli';

describe('QA Follow-up integration', () => {
  let ctx: TestContext;
  const logLines: string[] = [];
  const realWriteSync = fs.writeSync;
  const realStdout = process.stdout.write.bind(process.stdout);

  beforeAll(async () => {
    // Capture the API's pino output (pino writes fd 1 through fs.writeSync).
    (fs as { writeSync: unknown }).writeSync = ((fd: number, data: unknown, ...rest: unknown[]) => {
      if (fd === 1 || fd === 2) {
        logLines.push(typeof data === 'string' ? data : Buffer.from(data as Uint8Array).toString());
        return typeof data === 'string' ? Buffer.byteLength(data) : (data as Uint8Array).length;
      }
      return (realWriteSync as (...a: unknown[]) => number)(fd, data, ...rest);
    }) as typeof fs.writeSync;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      logLines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    ctx = await createTestApp({ env: { LOG_LEVEL: 'info' } });
  });
  afterAll(async () => {
    await ctx.close();
    (fs as { writeSync: unknown }).writeSync = realWriteSync;
    process.stdout.write = realStdout;
  });

  const http = () => request(ctx.app.getHttpServer());

  interface Seed {
    adminId: string;
    generationId: string;
    termIds: string[];
    programs: { A: string; B: string };
    classIds: Record<string, string>;
    studentIds: Record<string, string>;
  }

  async function seed(): Promise<Seed> {
    await resetState(ctx);
    const adminId = (await seedUser(ctx, { ...ADMIN, role: 'ADMIN' })).id;
    await seedUser(ctx, { ...BOT, role: 'BOT' });
    const generation = await ctx.prisma.generation.create({
      data: {
        code: GEN,
        name: 'QA Generation',
        startDate: new Date('2027-01-01'),
        terms: { create: [1, 2].map((n) => ({ number: n, name: `Term ${n}` })) },
      },
      include: { terms: { orderBy: { number: 'asc' } } },
    });
    await applyGradeDefaults(ctx.prisma, generation.id);
    const termIds = generation.terms.map((t) => t.id);
    const pa = await ctx.prisma.program.create({ data: { code: 'QAPA', name: 'QA Program A' } });
    const pb = await ctx.prisma.program.create({ data: { code: 'QAPB', name: 'QA Program B' } });
    const classIds: Record<string, string> = {};
    for (const [i, termId] of termIds.entries()) {
      // Start each term from only the QA programs (defaults, if any, are removed).
      await ctx.prisma.termClass.deleteMany({ where: { termId } });
      await ctx.prisma.termProgram.deleteMany({ where: { termId } });
      for (const p of [pa, pb]) {
        await ctx.prisma.termProgram.create({ data: { termId, programId: p.id } });
      }
      classIds[`T${i + 1}-qa1`] = (
        await ctx.prisma.termClass.create({ data: { termId, programId: pa.id, name: 'qa1' } })
      ).id;
      classIds[`T${i + 1}-QB1`] = (
        await ctx.prisma.termClass.create({ data: { termId, programId: pb.id, name: 'QB1' } })
      ).id;
    }
    const studentIds: Record<string, string> = {};
    const names = [NAME_A, NAME_KH, 'Invented Third'];
    for (const [i, fullName] of names.entries()) {
      const code = `QA27-00${i + 1}`;
      const user = await ctx.prisma.user.create({
        data: { username: code, role: 'STUDENT', status: 'PENDING', passwordHash: 'x' },
      });
      const s = await ctx.prisma.student.create({
        data: {
          studentCode: code,
          userId: user.id,
          generationId: generation.id,
          fullName,
          className: 'qa1',
          programId: pa.id,
          latestTermNumber: 1,
        },
      });
      studentIds[code] = s.id;
      await ctx.prisma.studentTerm.create({
        data: {
          studentId: s.id,
          termId: termIds[0]!,
          generationId: generation.id,
          programId: pa.id,
          classId: classIds['T1-qa1']!,
        },
      });
    }
    return {
      adminId,
      generationId: generation.id,
      termIds,
      programs: { A: pa.id, B: pb.id },
      classIds,
      studentIds,
    };
  }

  async function botToken(): Promise<string> {
    await clearRateLimits(ctx);
    const res = await http().post(`${INT}/auth/login`).send(BOT).expect(200);
    return res.body.token as string;
  }

  const routes = (code = 'QA27-001') => [
    `${INT}/generations/${GEN}/students?q=QA27`,
    `${INT}/students/${code}`,
    `${INT}/generations/${GEN}/students/sync`,
    `${INT}/students/${code}/sync`,
  ];

  describe('sessions on integration routes', () => {
    let s: Seed;
    beforeEach(async () => {
      s = await seed();
    });

    it('admin and student website sessions are refused (401) on all four data routes', async () => {
      const admin = await login(ctx, ADMIN.username, ADMIN.password);
      await seedUser(ctx, { username: 'qa-stud-1', password: testPassword('qs1'), role: 'STUDENT' });
      const student = await login(ctx, 'QA-STUD-1', testPassword('qs1'));
      for (const url of routes()) {
        const a = await admin.agent.get(url).set('Origin', WEB_ORIGIN).set('X-CSRF-Token', admin.csrf);
        expect([url, a.status]).toEqual([url, 401]);
        const st = await student.agent.get(url).set('Origin', WEB_ORIGIN);
        expect([url, st.status]).toEqual([url, 401]);
      }
      // The same routes answer 200 for the bot (the 401s above are not a routing artefact).
      const t = await botToken();
      for (const url of routes()) {
        const r = await http().get(url).set('Authorization', `Bearer ${t}`);
        expect([url, r.status]).toEqual([url, 200]);
      }
      void s;
    });

    it('an admin session cookie sent along with a bearer does not upgrade or replace the bot', async () => {
      const admin = await login(ctx, ADMIN.username, ADMIN.password);
      const t = await botToken();
      // Admin cookie + bot bearer on an admin route: still the admin cookie decides (works as
      // admin), but on the integration route only the bearer counts.
      const r = await admin.agent
        .get(`${INT}/students/QA27-001/sync`)
        .set('Authorization', `Bearer ${t}`);
      expect(r.status).toBe(200);
      const revoked = await admin.agent
        .get(`${INT}/students/QA27-001/sync`)
        .set('Authorization', 'Bearer ssrsb_' + 'B'.repeat(43));
      expect(revoked.status).toBe(401);
    });

    it('the bot login route is POST-only and refuses an admin website login body shape', async () => {
      await http().get(`${INT}/auth/login`).expect((r) => expect([401, 404, 405]).toContain(r.status));
      const res = await http()
        .post(`${INT}/auth/login`)
        .send({ identifier: BOT.username, password: BOT.password });
      expect(res.status).toBe(400);
      // An admin's credentials on the bot login: same INVALID_CREDENTIALS answer.
      await clearRateLimits(ctx);
      const adm = await http()
        .post(`${INT}/auth/login`)
        .send({ username: ADMIN.username, password: ADMIN.password });
      expect(adm.status).toBe(401);
      expect(adm.body.error.code).toBe('INVALID_CREDENTIALS');
    });
  });

  describe('adversarial parameters', () => {
    let t: string;
    beforeEach(async () => {
      await seed();
      t = await botToken();
    });
    const get = (url: string) => http().get(url).set('Authorization', `Bearer ${t}`);

    it('no hash, token or comment in any integration response', async () => {
      const SECRET =
        /\$argon2|passwordHash|password_hash|tokenHash|token_hash|!locked:|leaseToken|privateKey|teacherComment|"comments?"/;
      for (const url of routes()) {
        const r = await get(url).expect(200);
        expect([url, SECRET.test(r.text)]).toEqual([url, false]);
        expect(r.text).not.toContain(t);
      }
    });

    it('SQL-looking, very long, and control-character search text never errors', async () => {
      for (const q of ["' OR 1=1 --", '%%', '\\\\', 'x'.repeat(500), 'QA\u0000x']) {
        const r = await get(`${INT}/generations/${GEN}/students?q=${encodeURIComponent(q)}`);
        expect([q.slice(0, 20), r.status < 500]).toEqual([q.slice(0, 20), true]);
        if (r.status === 200) expect(r.body.students).toEqual([]);
      }
    });

    it('large or invalid limits are refused with 400, never a big page', async () => {
      for (const l of ['21', '0', '-1', 'abc', '1e3', '20.5']) {
        const r = await get(`${INT}/generations/${GEN}/students?q=QA27&limit=${l}`);
        expect([l, r.status]).toEqual([l, 400]);
      }
      for (const l of ['201', '0', '100000', 'abc']) {
        const r = await get(`${INT}/generations/${GEN}/students/sync?limit=${l}`);
        expect([l, r.status]).toEqual([l, 400]);
      }
    });

    it('odd generation codes and student IDs answer 4xx, never 500', async () => {
      for (const url of [
        `${INT}/generations/${encodeURIComponent("x' OR '1'='1")}/students/sync`,
        `${INT}/generations/${'G'.repeat(300)}/students?q=QA27`,
        `${INT}/students/${encodeURIComponent('../admin')}`,
        `${INT}/students/${'9'.repeat(300)}/sync`,
        `${INT}/students/%00/sync`,
      ]) {
        const r = await get(url);
        expect([url.slice(0, 60), r.status >= 400 && r.status < 500]).toEqual([
          url.slice(0, 60),
          true,
        ]);
      }
    });
  });

  describe('updatedAt through the real admin flows', () => {
    let s: Seed;
    let t: string;
    let admin: ReturnType<typeof api>;

    beforeEach(async () => {
      s = await seed();
      t = await botToken();
      admin = api(await login(ctx, ADMIN.username, ADMIN.password));
      await ctx.prisma
        .$executeRaw`UPDATE students SET profile_updated_at = now() - interval '1 day'`;
    });

    const since = () => new Date(Date.now() - 3_600_000).toISOString();
    async function changedSince(at: string) {
      const r = await http()
        .get(`${INT}/generations/${GEN}/students/sync?updatedSince=${encodeURIComponent(at)}`)
        .set('Authorization', `Bearer ${t}`)
        .expect(200);
      return r.body.students as Record<string, unknown>[];
    }

    it('starts with nothing changed', async () => {
      expect(await changedSince(since())).toEqual([]);
    });

    it('admin name edit', async () => {
      const at = since();
      await admin
        .patch(`${V1}/admin/students/${s.studentIds['QA27-003']}/name`, {
          firstName: 'Invented',
          lastName: 'Renamed',
        })
        .expect((r) => expect(r.status).toBeLessThan(300));
      const c = await changedSince(at);
      expect(c.map((x) => x.studentId)).toEqual(['QA27-003']);
    });

    it('study status via the transcript route', async () => {
      const at = since();
      await admin
        .patch(`${V1}/admin/students/${s.studentIds['QA27-002']}/study-status`, {
          status: 'WITHDRAWN',
          date: '2027-03-01',
          reason: 'Invented reason',
        })
        .expect((r) => expect(r.status).toBeLessThan(300));
      const c = await changedSince(at);
      expect(c).toEqual([expect.objectContaining({ studentId: 'QA27-002', studyStatus: 'WITHDRAWN' })]);
    });

    it('class rename (case) through PUT terms/:id/classes', async () => {
      const at = since();
      await admin
        .put(`${V1}/admin/terms/${s.termIds[0]}/classes`, {
          programs: [
            { program: 'QAPA', classes: ['QA1'] },
            { program: 'QAPB', classes: ['QB1'] },
          ],
        })
        .expect((r) => expect([r.status, r.body]).toEqual([200, expect.anything()]));
      const c = await changedSince(at);
      expect(c.map((x) => x.studentId).toSorted()).toEqual(['QA27-001', 'QA27-002', 'QA27-003']);
      expect(c.every((x) => x.class === 'QA1')).toBe(true);
    });

    it('program and class change (admin assignment in the same term)', async () => {
      const at = since();
      await admin
        .put(`${V1}/admin/students/${s.studentIds['QA27-001']}/terms/${s.termIds[0]}`, {
          program: 'QAPB',
          className: 'QB1',
        })
        .expect((r) => expect(r.status).toBeLessThan(300));
      const c = await changedSince(at);
      expect(c).toEqual([
        expect.objectContaining({
          studentId: 'QA27-001',
          class: 'QB1',
          program: { code: 'QAPB', name: 'QA Program B' },
        }),
      ]);
    });

    it('current term moves when the student is assigned in a later term', async () => {
      const at = since();
      await admin
        .put(`${V1}/admin/students/${s.studentIds['QA27-001']}/terms/${s.termIds[1]}`, {
          program: 'QAPA',
          className: 'qa1',
        })
        .expect((r) => expect(r.status).toBeLessThan(300));
      const c = await changedSince(at);
      expect(c).toEqual([expect.objectContaining({ studentId: 'QA27-001', currentTerm: { number: 2 } })]);
    });

    it('generation code change moves every student; old code 404', async () => {
      const at = since();
      await admin
        .patch(`${V1}/admin/generations/${s.generationId}/code`, { code: 'QAGEN28' })
        .expect((r) => expect(r.status).toBeLessThan(300));
      await http()
        .get(`${INT}/generations/${GEN}/students/sync`)
        .set('Authorization', `Bearer ${t}`)
        .expect(404);
      const r = await http()
        .get(`${INT}/generations/QAGEN28/students/sync?updatedSince=${encodeURIComponent(at)}`)
        .set('Authorization', `Bearer ${t}`)
        .expect(200);
      expect(r.body.students).toHaveLength(3);
      expect(r.body.students.every((x: { generationCode: string }) => x.generationCode === 'QAGEN28')).toBe(
        true,
      );
    });
  });

  describe('no secret, token, name or search text in logs or audit', () => {
    it('drives every integration route, then scans the captured log lines and audit rows', async () => {
      await seed();
      // Failures and successes.
      await clearRateLimits(ctx);
      await http().post(`${INT}/auth/login`).send({ ...BOT, password: 'Wrong-' + BOT.password }).expect(401);
      const t = await botToken();
      const g = (url: string) => http().get(url).set('Authorization', `Bearer ${t}`);
      await g(`${INT}/generations/${GEN}/students?q=${encodeURIComponent(SEARCH_TEXT)}`).expect(200);
      await g(`${INT}/generations/${GEN}/students?q=${encodeURIComponent(NAME_KH.slice(0, 4))}`).expect(200);
      await g(`${INT}/generations/${GEN}/students?q=${encodeURIComponent('Q')}`).expect(400); // too short
      await g(`${INT}/generations/NOPE/students?q=${encodeURIComponent(SEARCH_TEXT)}`).expect(404);
      await g(`${INT}/students/QA27-001`).expect(200);
      await g(`${INT}/generations/${GEN}/students/sync?limit=1`).expect(200);
      await g(`${INT}/students/QA27-002/sync`).expect(200);
      await g(`${INT}/students/QA27-999/sync`).expect(404);
      // Bot on the website login.
      await http()
        .post(`${V1}/auth/login`)
        .set('Origin', WEB_ORIGIN)
        .send({ identifier: BOT.username, password: BOT.password })
        .expect(401);

      const all = logLines.join('\n');
      expect(logLines.length).toBeGreaterThan(5);
      // The request log really is captured (else the scan proves nothing).
      expect(all).toContain('/api/v1/integration/generations/');
      expect(all).not.toContain(BOT.password);
      expect(all).not.toContain(t);
      expect(all).not.toMatch(/ssrsb_[A-Za-z0-9_-]{20,}/);
      expect(all).not.toContain(SEARCH_TEXT);
      expect(all).not.toContain(encodeURIComponent(NAME_KH.slice(0, 4)));
      expect(all).not.toContain('Zorvath');
      expect(all).not.toContain(NAME_KH);
      expect(all).not.toMatch(/[?&]q=/);

      const audit = JSON.stringify(await ctx.prisma.auditLog.findMany());
      expect(audit).toContain('integration.request');
      expect(audit).not.toContain(BOT.password);
      expect(audit).not.toContain(t);
      expect(audit).not.toContain(SEARCH_TEXT);
      expect(audit).not.toContain('Zorvath');
      expect(audit).not.toContain(NAME_KH);
      expect(audit).not.toMatch(/"q"\s*:/);
    });
  });
});
