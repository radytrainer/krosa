/* eslint-disable -- QA suite: supertest .expect() chains and evidence helpers */
/* oxlint-disable unicorn/consistent-function-scoping -- the suite's helpers use its test app */
import fs from 'node:fs';
import type { PrismaClient } from '@ssrs/database';
import { createOwnerTestClient } from '@ssrs/database/testing';
import { FOLLOWUP_QUEUE, QUEUE_PREFIX } from '@ssrs/shared';
import { buildFollowupFixture, type FollowupFixture } from '@ssrs/sync/testing';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import request from 'supertest';
import { vi } from 'vitest';
import { loadApiEnv } from '../../src/config/env.js';
import { FollowupService } from '../../src/followup/followup.service.js';
import { AuditBudget, IntegrationAuth } from '../../src/integration/integration-auth.js';
import { generateApiKey, hashApiKey } from '../../src/integration/integration-key.js';
import { testAdminPassword, testPassword } from '../support/credentials.js';
import {
  api,
  clearRateLimits,
  createTestApp,
  login,
  seedUser,
  resetState,
  WEB_ORIGIN,
  type TestContext,
} from '../support/test-app.js';

/**
 * QA acceptance: Follow-up integration, second design (no database change). Written from the
 * contract (docs/integration/follow-up-api.md A1–A8, B2 "When") and decisions.md FU2–FU14, not
 * from the builders' specs:
 *  - API key: header forms, rotation (a removed key 401s), sessions refused, feature off = 404
 *    everywhere and nothing written, bad configuration refused by name only;
 *  - limits: 10/min per address for bad keys, 120/min per key, the refusal audit cap (30/min per
 *    process) also while Redis is down (fail open);
 *  - search ACTIVE only, get-one released marks only and never comments, full sync paging over
 *    every status with term/class/program from the highest student_terms row;
 *  - reads write no database row (whole-database fingerprint); a release writes no Follow-up row
 *    and queues one Redis job after commit (never on hide or a failed release); a hanging Redis
 *    gives up after ~3 s without failing the release;
 *  - logs and audit rows never carry the key, the search text or a name.
 * Invented IDs and names only (fixture FUP-0001…, "Learner N").
 */
const V1 = '/api/v1';
const INT = `${V1}/integration`;
const KEY = generateApiKey();
const KEY2 = generateApiKey();
const ADMIN = { username: 'qa-fu-admin', password: testAdminPassword() };
const GEN = 'GENFU';
const OTHER_GEN = 'GENQAOTHER';
const KHMER_NAME = 'ក្វែលីន សាកល្បង';
const COMMENT = 'QA-COMMENT-TOKEN <b>never shown</b>';
const FOLLOWUP_ON = {
  FOLLOWUP_POSTS_ENABLED: 'true',
  FOLLOWUP_BASE_URL: 'http://127.0.0.1:9',
  FOLLOWUP_USERNAME: 'ssrs-qa',
  FOLLOWUP_PASSWORD: 'fu-QA-not-a-real-password-5519',
};
const A2_KEYS = [
  'class',
  'currentTerm',
  'firstName',
  'fullName',
  'gender',
  'generationCode',
  'lastName',
  'program',
  'studentId',
].toSorted();
const SYNC_KEYS = [...A2_KEYS, 'studyStatus'].toSorted();

const routes = (code = 'FUP-0001', gen = GEN) => [
  `${INT}/generations/${gen}/students?q=Learner`,
  `${INT}/students/${code}`,
  `${INT}/generations/${gen}/students/sync`,
  `${INT}/students/${code}/sync`,
];

interface Seed {
  fx: FollowupFixture;
  adminId: string;
  terms: Record<number, string>;
  programs: { P1: string; P2: string };
}

describe('QA Follow-up integration (no database change)', () => {
  let ctx: TestContext;
  let owner: PrismaClient;
  let redis: Redis;
  let queue: Queue;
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
    process.stdout.write = ((chunk: unknown) => {
      logLines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    ctx = await createTestApp({
      env: {
        LOG_LEVEL: 'info',
        INTEGRATION_API_KEY_HASHES: `${hashApiKey(KEY)}, ${hashApiKey(KEY2)}`,
        INTEGRATION_STUDENT_RESULTS_ENABLED: 'true',
        ...FOLLOWUP_ON,
      },
    });
    owner = createOwnerTestClient();
    redis = new Redis(ctx.env.REDIS_URL, { maxRetriesPerRequest: null });
    queue = new Queue(FOLLOWUP_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });
  });
  afterAll(async () => {
    await queue.close();
    await redis.quit();
    await owner.$disconnect();
    await ctx.close();
    (fs as { writeSync: unknown }).writeSync = realWriteSync;
    process.stdout.write = realStdout;
  });

  const http = () => request(ctx.app.getHttpServer());
  const get = (url: string, key: string = KEY) =>
    http().get(url).set('Authorization', `Bearer ${key}`);

  /** md5 of every public table's full content: any written row changes it. */
  async function fingerprint(): Promise<Record<string, string>> {
    const tables = await owner.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables
       WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY tablename`;
    const out: Record<string, string> = {};
    for (const { tablename } of tables) {
      const [row] = await owner.$queryRawUnsafe<{ h: string }[]>(
        `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM "public"."${tablename}" t`,
      );
      out[tablename] = row!.h;
    }
    return out;
  }
  const changedTables = (a: Record<string, string>, b: Record<string, string>) =>
    Object.keys({ ...a, ...b })
      .filter((k) => a[k] !== b[k])
      .toSorted();

  const releaseJobs = async () =>
    (await queue.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'prioritized']))
      .filter((j) => j.name === 'followup.release')
      .toSorted((x, y) => x.timestamp - y.timestamp);

  /**
   * GENFU (fixture, 12 students, 3 subjects in term 1, all hidden): FUP-0001 fails FU01,
   * FUP-0002 fails FU03. FUP-0003 has a Khmer name, FUP-0004 is WITHDRAWN, FUP-0005 DROPPED_OUT.
   * FUP-0001 is enrolled in term 3 (class QA-T3-B, QAP2) and term 1 (QA-T1-A, QAP1), term 3
   * inserted first; its mirror columns say something else. Every enrollment has a comment.
   * GENQAOTHER has one ACTIVE student with the same name as FUP-0001.
   */
  async function seed(): Promise<Seed> {
    await resetState(ctx);
    await queue.obliterate({ force: true });
    const adminId = (await seedUser(ctx, { ...ADMIN, role: 'ADMIN' })).id;
    const fx = await buildFollowupFixture(ctx.prisma, {
      students: 12,
      subjects: 3,
      fails: (i, j) => (i === 0 && j === 0) || (i === 1 && j === 2),
    });
    const p = ctx.prisma;
    const terms = Object.fromEntries(
      (await p.term.findMany({ where: { generationId: fx.generationId } })).map((t) => [
        t.number,
        t.id,
      ]),
    ) as Record<number, string>;
    const P1 = (await p.program.create({ data: { code: 'QAP1', name: 'QA Program One' } })).id;
    const P2 = (await p.program.create({ data: { code: 'QAP2', name: 'QA Program Two' } })).id;
    for (const [term, programId] of [
      [1, P1],
      [3, P2],
    ] as const) {
      await p.termProgram.upsert({
        where: { termId_programId: { termId: terms[term]!, programId } },
        create: { termId: terms[term]!, programId },
        update: {},
      });
    }
    const t1a = await p.termClass.create({
      data: { termId: terms[1]!, programId: P1, name: 'QA-T1-A' },
    });
    const t3b = await p.termClass.create({
      data: { termId: terms[3]!, programId: P2, name: 'QA-T3-B' },
    });
    const sid = (i: number) => fx.studentIds[i]!;
    const enrol = (i: number, termId: string, programId: string, classId: string) =>
      p.studentTerm.create({
        data: { studentId: sid(i), generationId: fx.generationId, termId, programId, classId },
      });
    await enrol(0, terms[3]!, P2, t3b.id);
    await enrol(0, terms[1]!, P1, t1a.id);
    await enrol(3, terms[1]!, P1, t1a.id);
    await p.student.update({
      where: { id: sid(0) },
      data: { className: 'MIRROR-ONLY', programId: P1 },
    });
    await p.student.update({ where: { id: sid(2) }, data: { fullName: KHMER_NAME } });
    for (const [i, status] of [
      [3, 'WITHDRAWN'],
      [4, 'DROPPED_OUT'],
    ] as const) {
      await p.student.update({
        where: { id: sid(i) },
        data: {
          studyStatus: status,
          studyStatusDate: new Date('2027-02-01'),
          studyStatusReason: 'Invented reason',
        },
      });
    }
    await p.enrollment.updateMany({ data: { teacherComment: COMMENT } });
    const other = await p.generation.create({
      data: { code: OTHER_GEN, name: 'QA Other', startDate: new Date('2028-01-01') },
    });
    const u = await p.user.create({
      data: { username: 'oth-0001', role: 'STUDENT', passwordHash: 'x' },
    });
    await p.student.create({
      data: {
        studentCode: 'OTH-0001',
        userId: u.id,
        generationId: other.id,
        fullName: 'Learner 1',
      },
    });
    await clearRateLimits(ctx);
    ctx.app.get(IntegrationAuth).budget = new AuditBudget();
    return { fx, adminId, terms, programs: { P1, P2 } };
  }

  // ---------------------------------------------------------------------------------------------
  describe('A1 API key', () => {
    beforeEach(async () => {
      await seed();
    });

    it('every route: 200 with either configured key; 401 UNAUTHENTICATED envelope otherwise', async () => {
      for (const url of routes()) {
        expect([url, (await get(url)).status]).toEqual([url, 200]);
        expect([url, (await get(url, KEY2)).status]).toEqual([url, 200]);
      }
      await clearRateLimits(ctx);
      const bad: [string, Record<string, string>][] = [
        ['none', {}],
        ['Basic', { Authorization: `Basic ${Buffer.from(`x:${KEY}`).toString('base64')}` }],
        ['raw key, no scheme', { Authorization: KEY }],
        ['key + extra', { Authorization: `Bearer ${KEY}x` }],
        ['its hash', { Authorization: `Bearer ${hashApiKey(KEY)}` }],
        ['another well-formed key', { Authorization: `Bearer ${generateApiKey()}` }],
        ['X-Api-Key header', { 'X-Api-Key': KEY }],
        ['as a cookie', { Cookie: `Authorization=Bearer ${KEY}; api_key=${KEY}` }],
      ];
      for (const [what, headers] of bad) {
        await clearRateLimits(ctx);
        const res = await http().get(`${INT}/students/FUP-0001`).set(headers);
        expect([what, res.status, res.body.error?.code]).toEqual([what, 401, 'UNAUTHENTICATED']);
        expect(typeof res.body.error.requestId).toBe('string');
        expect(JSON.stringify(res.body)).not.toMatch(/FUP-0001|Learner/);
      }
      // The key in the URL is not read either.
      await clearRateLimits(ctx);
      const inUrl = await http().get(`${INT}/students/FUP-0001?api_key=${KEY}&key=${KEY}`);
      expect(inUrl.status).toBe(401);
    });

    it('rotation: a key removed from the configuration answers 401, the remaining one 200', async () => {
      const rotated = await createTestApp({
        env: { INTEGRATION_API_KEY_HASHES: hashApiKey(KEY2) },
      });
      try {
        const r = (key: string) =>
          request(rotated.app.getHttpServer())
            .get(`${INT}/students/FUP-0001/sync`)
            .set('Authorization', `Bearer ${key}`);
        expect((await r(KEY)).status).toBe(401);
        expect((await r(KEY2)).status).toBe(200);
      } finally {
        await rotated.close();
      }
    });

    it('admin and student website sessions are refused (401) on all four routes', async () => {
      const admin = await login(ctx, ADMIN.username, ADMIN.password);
      await seedUser(ctx, {
        username: 'qa-fu-stud',
        password: testPassword('qa-fu-stud'),
        role: 'STUDENT',
      });
      const student = await login(ctx, 'QA-FU-STUD', testPassword('qa-fu-stud'));
      for (const url of routes()) {
        await clearRateLimits(ctx);
        const a = await admin.agent
          .get(url)
          .set('Origin', WEB_ORIGIN)
          .set('X-CSRF-Token', admin.csrf);
        expect([url, a.status]).toEqual([url, 401]);
        const s = await student.agent.get(url).set('Origin', WEB_ORIGIN);
        expect([url, s.status]).toEqual([url, 401]);
        // A session plus a wrong key: still 401 (the cookie never rescues a bad key).
        const both = await admin.agent.get(url).set('Authorization', `Bearer ${generateApiKey()}`);
        expect([url, both.status]).toEqual([url, 401]);
      }
    });

    it('writing methods on integration paths never succeed, with or without the key', async () => {
      for (const url of routes()) {
        for (const method of ['post', 'put', 'patch', 'delete'] as const) {
          const res = await http()[method](url).set('Authorization', `Bearer ${KEY}`).send({});
          expect([method, url, res.status >= 400 && res.status < 500]).toEqual([method, url, true]);
        }
      }
      // The removed bot sign-in route is gone.
      const gone = await http().post(`${INT}/auth/login`).send({ username: 'x', password: 'y' });
      expect(gone.status).toBe(404);
    });

    it('feature off: 404 NOT_FOUND on every route with any credentials; nothing written', async () => {
      const off = await createTestApp({ env: { INTEGRATION_API_KEY_HASHES: '' } });
      try {
        const before = await fingerprint();
        for (const url of [...routes(), `${INT}/students/UNKNOWN-1`, `${INT}/nope`]) {
          for (const auth of [undefined, `Bearer ${KEY}`, 'Bearer junk']) {
            const req = request(off.app.getHttpServer()).get(url);
            if (auth) req.set('Authorization', auth);
            const res = await req;
            expect([url, auth?.slice(0, 10), res.status]).toEqual([url, auth?.slice(0, 10), 404]);
            expect(JSON.stringify(res.body)).not.toMatch(/FUP-|Learner|UNAUTH/);
          }
        }
        // Even 30 tries never become 429 nor audit rows (the feature reveals nothing).
        for (let i = 0; i < 30; i++) {
          const res = await request(off.app.getHttpServer())
            .get(`${INT}/students/FUP-0001`)
            .set('Authorization', 'Bearer junk');
          expect(res.status).toBe(404);
        }
        expect(changedTables(before, await fingerprint())).toEqual([]);
      } finally {
        await off.close();
      }
    });

    it('a bad INTEGRATION_API_KEY_HASHES is refused at startup, by name only', () => {
      const good = hashApiKey(KEY);
      const base = {
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/ssrs_test',
        REDIS_URL: 'redis://localhost:6379/15',
        WEB_ORIGIN: 'http://localhost:3000',
        JWT_ACCESS_SECRET: 'x'.repeat(32),
      };
      for (const value of [
        `${good},${hashApiKey(KEY2)},${hashApiKey(generateApiKey())}`, // 3 hashes
        good.toUpperCase(),
        good.slice(0, 63),
        `${good},${good}`,
        KEY, // the key itself, not its hash
      ]) {
        let message = '';
        try {
          loadApiEnv({ ...base, INTEGRATION_API_KEY_HASHES: value });
        } catch (err) {
          message = err instanceof Error ? err.message : String(err);
        }
        expect([value.slice(0, 12), message.includes('INTEGRATION_API_KEY_HASHES')]).toEqual([
          value.slice(0, 12),
          true,
        ]);
        expect(message).not.toContain(value);
        expect(message).not.toContain(good.slice(0, 16));
        expect(message).not.toContain(KEY.slice(6, 20));
      }
      // Blank and spaced lists are accepted.
      expect(
        loadApiEnv({ ...base, INTEGRATION_API_KEY_HASHES: '' }).INTEGRATION_API_KEY_HASHES,
      ).toEqual([]);
      expect(
        loadApiEnv({ ...base, INTEGRATION_API_KEY_HASHES: ` ${good} , ${hashApiKey(KEY2)} ` })
          .INTEGRATION_API_KEY_HASHES,
      ).toEqual([good, hashApiKey(KEY2)]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('A7 limits and the refusal audit', () => {
    beforeEach(async () => {
      await seed();
    });

    const refusals = () =>
      ctx.prisma.auditLog.findMany({
        where: { action: { startsWith: 'integration.' } },
        orderBy: { createdAt: 'asc' },
      });

    it('10 missing keys a minute from one address, then 429 RATE_LIMITED with Retry-After', async () => {
      for (let i = 0; i < 10; i++) {
        expect((await http().get(`${INT}/students/FUP-0001`)).status).toBe(401);
      }
      for (let i = 0; i < 3; i++) {
        const r = await http().get(`${INT}/generations/${GEN}/students/sync`);
        expect(r.status).toBe(429);
        expect(r.body.error.code).toBe('RATE_LIMITED');
        const after = Number(r.headers['retry-after']);
        expect(after).toBeGreaterThan(0);
        expect(after).toBeLessThanOrEqual(60);
      }
      const rows = await refusals();
      expect(rows.filter((r) => r.action === 'integration.auth.failed')).toHaveLength(10);
      expect(rows.filter((r) => r.action === 'integration.rate_limited')).toHaveLength(1);
      for (const r of rows) {
        expect(r.actorType).toBe('SYSTEM');
        expect(r.actorUserId).toBeNull();
        expect(Object.keys(r.metadata as object).toSorted()).toEqual(
          r.action === 'integration.auth.failed'
            ? ['route', 'status']
            : ['reason', 'route', 'status'],
        );
      }
    });

    it('120 calls a minute per key; the other key has its own budget; audited once, no key', async () => {
      for (let i = 0; i < 120; i++) {
        const r = await get(`${INT}/students/FUP-0001/sync`);
        if (r.status !== 200) throw new Error(`call ${i + 1}: ${r.status}`);
      }
      const limited = await get(`${INT}/students/FUP-0001/sync`);
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await get(`${INT}/generations/${GEN}/students?q=Learner`)).status).toBe(429);
      expect((await get(`${INT}/students/FUP-0001/sync`, KEY2)).status).toBe(200);
      const rows = await refusals();
      expect(rows.map((r) => r.action)).toEqual(['integration.rate_limited']);
      expect(rows[0]!.metadata).toMatchObject({
        status: 429,
        reason: 'KEY_LIMIT',
        keyId: hashApiKey(KEY).slice(0, 8),
      });
      expect(JSON.stringify(rows)).not.toContain(KEY.slice(6));
    });

    it('refusal audit rows are capped at 30 a minute per process, whatever the addresses', async () => {
      // A frozen clock: the budget does not refill during the test.
      ctx.app.get(IntegrationAuth).budget = new AuditBudget(30, 60_000, () => 0);
      // 5 rounds of 12 bad calls; each round is a fresh per-address window (another address).
      const statuses: number[] = [];
      for (let round = 0; round < 5; round++) {
        await clearRateLimits(ctx);
        for (let i = 0; i < 12; i++) {
          statuses.push((await get(`${INT}/students/FUP-0001`, generateApiKey())).status);
        }
      }
      expect(statuses.filter((s) => s === 401)).toHaveLength(50);
      expect(statuses.filter((s) => s === 429)).toHaveLength(10);
      // Uncapped this would be 5 × (10 + 1) = 55 rows.
      expect((await refusals()).length).toBe(30);
    });

    it('Redis down: both limits fail open (right key 200, wrong key 401) and the audit cap holds', async () => {
      ctx.app.get(IntegrationAuth).budget = new AuditBudget(30, 60_000, () => 0);
      const multi = vi.spyOn(ctx.redis, 'multi').mockImplementation(() => {
        throw new Error('redis down (QA)');
      });
      try {
        const results: number[] = [];
        for (let i = 0; i < 40; i++) {
          results.push((await get(`${INT}/students/FUP-0001`, generateApiKey())).status);
        }
        expect(new Set(results)).toEqual(new Set([401]));
        for (let i = 0; i < 125; i++) {
          const r = await get(`${INT}/students/FUP-0001/sync`);
          if (r.status !== 200) throw new Error(`call ${i + 1}: ${r.status}`);
        }
      } finally {
        multi.mockRestore();
      }
      expect((await refusals()).length).toBe(30);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('A3 search', () => {
    beforeEach(async () => {
      await seed();
    });
    const search = async (q: string, extra = '') => {
      const r = await get(`${INT}/generations/${GEN}/students?q=${encodeURIComponent(q)}${extra}`);
      return r;
    };
    const ids = (r: request.Response) =>
      (r.body.students as { studentId: string }[]).map((s) => s.studentId);

    it('ACTIVE students of that generation only, exactly the A2 fields', async () => {
      const r = await search('learner');
      expect(r.status).toBe(200);
      expect(Object.keys(r.body)).toEqual(['students']);
      // 12 students: FUP-0003 renamed (Khmer), FUP-0004/5 not ACTIVE; OTH-0001 another generation.
      expect(ids(r)).toEqual(
        ['FUP-0001', 'FUP-0002', 'FUP-0006', 'FUP-0007', 'FUP-0008', 'FUP-0009', 'FUP-0010'].concat(
          ['FUP-0011', 'FUP-0012'],
        ),
      );
      for (const s of r.body.students) expect(Object.keys(s).toSorted()).toEqual(A2_KEYS);
      expect(ids(await search('FUP-0004'))).toEqual([]);
      expect(ids(await search('FUP-0005'))).toEqual([]);
      expect(ids(await search('OTH-'))).toEqual([]);
    });

    it('case-insensitive on ID and name, Khmer part of a name, exact ID first', async () => {
      expect(ids(await search('fup-0002'))).toEqual(['FUP-0002']);
      expect(ids(await search('LEARNER 1', '&limit=20'))).toEqual([
        'FUP-0001',
        'FUP-0010',
        'FUP-0011',
        'FUP-0012',
      ]);
      expect(ids(await search(KHMER_NAME.slice(0, 4)))).toEqual(['FUP-0003']);
      expect(ids(await search('FUP-0001'))).toEqual(['FUP-0001']);
      // Exact ID first even when it sorts after other hits.
      expect(ids(await search('FUP-0012'))[0]).toBe('FUP-0012');
      const r = (await search('FUP-001')).body.students as { studentId: string }[];
      expect(r.map((s) => s.studentId)).toEqual(['FUP-0010', 'FUP-0011', 'FUP-0012']);
    });

    it('validation: q 2–100 after trimming, limit 1–20; unknown generation 404', async () => {
      for (const [q, status] of [
        ['', 400],
        ['L', 400],
        ['  L  ', 400],
        ['Le', 200],
        ['x'.repeat(100), 200],
        ['x'.repeat(101), 400],
      ] as const) {
        expect([q.slice(0, 8), (await search(q)).status]).toEqual([q.slice(0, 8), status]);
      }
      expect((await get(`${INT}/generations/${GEN}/students`)).status).toBe(400);
      for (const l of ['0', '21', '-1', 'abc', '2.5', '1e2']) {
        const r = await search('Learner', `&limit=${l}`);
        expect([l, r.status, r.body.error?.code]).toEqual([l, 400, 'VALIDATION_FAILED']);
      }
      expect(ids(await search('Learner', '&limit=1'))).toEqual(['FUP-0001']);
      const nf = await get(`${INT}/generations/NOPE/students?q=Learner`);
      expect([nf.status, nf.body.error.code]).toEqual([404, 'GENERATION_NOT_FOUND']);
      // SQL-looking and wildcard text never errors and never matches everyone.
      for (const q of ["' OR 1=1 --", '%%', '__', '\\\\', 'QA\u0000x']) {
        const res = await search(q);
        expect([q, res.status < 500]).toEqual([q, true]);
        if (res.status === 200) expect(ids(res)).toEqual([]);
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('A4 get one: released marks only, never comments', () => {
    let s: Seed;
    beforeEach(async () => {
      s = await seed();
    });
    const release = (offeringIds: string[]) =>
      ctx.prisma.courseOffering.updateMany({
        where: { id: { in: offeringIds } },
        data: { visibility: 'VISIBLE' },
      });

    it('nothing released: terms is empty', async () => {
      const r = await get(`${INT}/students/FUP-0001`).expect(200);
      expect(r.body.terms).toEqual([]);
      expect(r.text).not.toContain('QA-COMMENT-TOKEN');
    });

    it('two of three subjects released: only those, with status, score and grade; no comment', async () => {
      await release([s.fx.offeringIds[0]!, s.fx.offeringIds[1]!]);
      // FUP-0002 loses its FINAL mark in FU02: INCOMPLETE.
      const finalOf = await ctx.prisma.assessmentCriterion.findFirstOrThrow({
        where: { offeringId: s.fx.offeringIds[1]!, key: 'FINAL' },
      });
      await ctx.prisma.assessmentScore.deleteMany({
        where: { criterionId: finalOf.id, enrollment: { studentId: s.fx.studentIds[1]! } },
      });
      const one = await get(`${INT}/students/FUP-0001`).expect(200);
      expect(Object.keys(one.body).toSorted()).toEqual([...A2_KEYS, 'terms'].toSorted());
      expect(one.body.terms).toEqual([
        {
          termNumber: 1,
          subjects: [
            {
              subjectCode: 'FU01',
              subjectName: 'Subject 1',
              status: 'COMPLETE',
              finalScore: '36.00',
              grade: 'E',
            },
            {
              subjectCode: 'FU02',
              subjectName: 'Subject 2',
              status: 'COMPLETE',
              finalScore: '76.00',
              grade: expect.any(String),
            },
          ],
        },
      ]);
      const two = await get(`${INT}/students/fup-0002`).expect(200);
      expect(two.body.studentId).toBe('FUP-0002');
      expect(two.body.terms[0].subjects).toEqual([
        expect.objectContaining({ subjectCode: 'FU01', status: 'COMPLETE' }),
        {
          subjectCode: 'FU02',
          subjectName: 'Subject 2',
          status: 'INCOMPLETE',
          finalScore: null,
          grade: null,
        },
      ]);
      // FU03 (hidden) is where FUP-0002 fails: not listed.
      for (const r of [one, two]) {
        expect(r.text).not.toContain('FU03');
        expect(r.text).not.toContain('QA-COMMENT-TOKEN');
        expect(r.text).not.toMatch(/comment/i);
        expect(r.text).not.toMatch(/"id"|userId|enrollmentId|offeringId/);
      }
    });

    it('a withdrawn enrollment and an archived subject are not listed', async () => {
      await release(s.fx.offeringIds);
      await ctx.prisma.enrollment.updateMany({
        where: { studentId: s.fx.studentIds[0]!, offeringId: s.fx.offeringIds[1]! },
        data: { status: 'WITHDRAWN' },
      });
      await ctx.prisma.courseOffering.update({
        where: { id: s.fx.offeringIds[2]! },
        data: { status: 'ARCHIVED' },
      });
      const r = await get(`${INT}/students/FUP-0001`).expect(200);
      expect(r.body.terms[0].subjects.map((x: { subjectCode: string }) => x.subjectCode)).toEqual([
        'FU01',
      ]);
    });

    it('404 STUDENT_NOT_FOUND for WITHDRAWN, DROPPED_OUT, unknown and malformed IDs', async () => {
      await release(s.fx.offeringIds);
      for (const id of ['FUP-0004', 'FUP-0005', 'FUP-9999', 'bad id!', 'x'.repeat(300)]) {
        const r = await get(`${INT}/students/${encodeURIComponent(id)}`);
        expect([id.slice(0, 10), r.status, r.body.error?.code]).toEqual([
          id.slice(0, 10),
          404,
          'STUDENT_NOT_FOUND',
        ]);
        expect(r.text).not.toMatch(/Learner|FU0/);
      }
      // A6 still finds the non-ACTIVE ones.
      expect((await get(`${INT}/students/FUP-0004/sync`)).body.studyStatus).toBe('WITHDRAWN');
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('A5 / A6 sync', () => {
    let s: Seed;
    beforeEach(async () => {
      s = await seed();
    });
    async function pageAll(limit?: number) {
      const seen: { studentId: string; studyStatus: string }[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const q = new URLSearchParams();
        if (cursor) q.set('cursor', cursor);
        if (limit) q.set('limit', String(limit));
        const r = await get(`${INT}/generations/${GEN}/students/sync?${q}`).expect(200);
        expect(Object.keys(r.body).toSorted()).toEqual(['nextCursor', 'students']);
        seen.push(...r.body.students);
        cursor = r.body.nextCursor;
        pages++;
        if (pages > 400) throw new Error('paging does not end');
      } while (cursor);
      return { seen, pages };
    }
    const allCodes = () => s.fx.codes.toSorted();

    it('every student, any status, by student ID, no duplicate or gap, at every page size', async () => {
      for (const limit of [undefined, 1, 5, 11, 12, 13, 200]) {
        const { seen, pages } = await pageAll(limit);
        expect([limit, seen.map((x) => x.studentId)]).toEqual([limit, allCodes()]);
        expect([limit, pages]).toEqual([limit, limit ? Math.max(1, Math.ceil(12 / limit)) : 1]);
      }
      const { seen } = await pageAll();
      for (const x of seen) expect(Object.keys(x).toSorted()).toEqual(SYNC_KEYS);
      expect(Object.fromEntries(seen.map((x) => [x.studentId, x.studyStatus]))).toMatchObject({
        'FUP-0003': 'ACTIVE',
        'FUP-0004': 'WITHDRAWN',
        'FUP-0005': 'DROPPED_OUT',
      });
      expect(JSON.stringify(seen)).not.toMatch(/OTH-0001|QA-COMMENT|"terms"/);
    });

    it('term, class and program come from the highest student_terms row, not the mirrors', async () => {
      const { seen } = await pageAll();
      const by = Object.fromEntries(seen.map((x) => [x.studentId, x])) as Record<
        string,
        Record<string, unknown>
      >;
      expect(by['FUP-0001']).toMatchObject({
        currentTerm: { number: 3 },
        class: 'QA-T3-B',
        program: { code: 'QAP2', name: 'QA Program Two' },
      });
      expect(by['FUP-0004']).toMatchObject({
        currentTerm: { number: 1 },
        class: 'QA-T1-A',
        program: { code: 'QAP1', name: 'QA Program One' },
      });
      expect(by['FUP-0002']).toMatchObject({ currentTerm: null, class: null, program: null });
      // A6 and A3 agree with A5 for the same student.
      const one = await get(`${INT}/students/FUP-0001/sync`).expect(200);
      expect(one.body).toEqual(by['FUP-0001']);
      const found = await get(`${INT}/generations/${GEN}/students?q=FUP-0001`).expect(200);
      const { studyStatus: _s, ...a2 } = by['FUP-0001']!;
      expect(found.body.students[0]).toEqual(a2);
      // A new term-3 class for the student moves A5 at once (read at request time).
      await ctx.prisma.studentTerm.deleteMany({
        where: { studentId: s.fx.studentIds[0]!, termId: s.terms[3]! },
      });
      const after = await get(`${INT}/students/FUP-0001/sync`).expect(200);
      expect(after.body).toMatchObject({ currentTerm: { number: 1 }, class: 'QA-T1-A' });
    });

    it('the contract example "?cursor=&limit=200" (empty cursor) starts from the beginning', async () => {
      const r = await get(`${INT}/generations/${GEN}/students/sync?cursor=&limit=200`);
      expect([r.status, r.body.students?.length]).toEqual([200, 12]);
    });

    it('bad cursors and limits: 400 VALIDATION_FAILED; unknown or renamed generation 404', async () => {
      const valid = (await get(`${INT}/generations/${GEN}/students/sync?limit=2`).expect(200)).body
        .nextCursor as string;
      expect(typeof valid).toBe('string');
      for (const cursor of [
        'not base64!',
        `${valid}=`,
        Buffer.from('fup-0002').toString('base64url'), // not a stored (upper case) ID
        Buffer.from('FUP 0002').toString('base64url'),
        'A'.repeat(201),
        valid.slice(0, -1) + (valid.endsWith('A') ? 'B' : 'A') + '%',
      ]) {
        const r = await get(
          `${INT}/generations/${GEN}/students/sync?cursor=${encodeURIComponent(cursor)}`,
        );
        expect([cursor.slice(0, 12), r.status, r.body.error?.code]).toEqual([
          cursor.slice(0, 12),
          400,
          'VALIDATION_FAILED',
        ]);
      }
      for (const l of ['0', '201', '100000', 'abc', '-5']) {
        const r = await get(`${INT}/generations/${GEN}/students/sync?limit=${l}`);
        expect([l, r.status]).toEqual([l, 400]);
      }
      const nf = await get(`${INT}/generations/NOPE/students/sync`);
      expect([nf.status, nf.body.error.code]).toEqual([404, 'GENERATION_NOT_FOUND']);
      // A cursor names a student ID only: it continues in another generation without leaking.
      const other = await get(
        `${INT}/generations/${OTHER_GEN}/students/sync?cursor=${encodeURIComponent(valid)}`,
      ).expect(200);
      expect(other.body.students.map((x: { studentId: string }) => x.studentId)).toEqual([
        'OTH-0001',
      ]);
      // Code changed: the old code is 404, the new one lists everyone.
      await ctx.prisma.generation.update({ where: { code: GEN }, data: { code: 'GENFU2' } });
      expect((await get(`${INT}/generations/${GEN}/students/sync`)).status).toBe(404);
      const renamed = await get(`${INT}/generations/GENFU2/students/sync`).expect(200);
      expect(renamed.body.students).toHaveLength(12);
      expect(
        renamed.body.students.every(
          (x: { generationCode: string }) => x.generationCode === 'GENFU2',
        ),
      ).toBe(true);
    });

    it('an empty generation: no students, null cursor', async () => {
      await ctx.prisma.generation.create({
        data: { code: 'GENEMPTY', name: 'Empty', startDate: new Date('2029-01-01') },
      });
      const r = await get(`${INT}/generations/GENEMPTY/students/sync`).expect(200);
      expect(r.body).toEqual({ students: [], nextCursor: null });
    });

    it('A6: any study status; unknown or malformed 404 STUDENT_NOT_FOUND (no 410)', async () => {
      for (const [code, status] of [
        ['FUP-0003', 'ACTIVE'],
        ['FUP-0004', 'WITHDRAWN'],
        ['FUP-0005', 'DROPPED_OUT'],
      ] as const) {
        const r = await get(`${INT}/students/${code}/sync`).expect(200);
        expect(Object.keys(r.body).toSorted()).toEqual(SYNC_KEYS);
        expect([r.body.studentId, r.body.studyStatus]).toEqual([code, status]);
      }
      for (const id of ['FUP-9999', '%20', 'a%20b', '..%2F..%2Fadmin']) {
        const r = await get(`${INT}/students/${id}/sync`);
        expect([id, r.status]).toEqual([id, 404]);
      }
    });

    it('a page of 200 out of 250 students, then 50', async () => {
      const g = await ctx.prisma.generation.create({
        data: { code: 'GENBIG', name: 'Big', startDate: new Date('2029-01-01') },
      });
      const codes = Array.from({ length: 250 }, (_, i) => `BIG-${String(i + 1).padStart(4, '0')}`);
      await ctx.prisma.user.createMany({
        data: codes.map((c) => ({ username: c.toLowerCase(), role: 'STUDENT', passwordHash: 'x' })),
      });
      const users = await ctx.prisma.user.findMany({
        where: { username: { startsWith: 'big-' } },
        select: { id: true, username: true },
      });
      await ctx.prisma.student.createMany({
        data: users.map((u, i) => ({
          studentCode: u.username.toUpperCase(),
          userId: u.id,
          generationId: g.id,
          fullName: `Bulk ${i}`,
        })),
      });
      const first = await get(`${INT}/generations/GENBIG/students/sync`).expect(200);
      expect(first.body.students).toHaveLength(200);
      expect(first.body.nextCursor).toEqual(expect.any(String));
      const second = await get(
        `${INT}/generations/GENBIG/students/sync?cursor=${first.body.nextCursor}`,
      ).expect(200);
      expect(second.body.students).toHaveLength(50);
      expect(second.body.nextCursor).toBeNull();
      expect(
        [...first.body.students, ...second.body.students].map(
          (x: { studentId: string }) => x.studentId,
        ),
      ).toEqual(codes);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('storage: reads write nothing', () => {
    it('a battery of successful and failed reads leaves every table unchanged', async () => {
      const s = await seed();
      await ctx.prisma.courseOffering.updateMany({
        where: { id: { in: s.fx.offeringIds } },
        data: { visibility: 'VISIBLE' },
      });
      const before = await fingerprint();
      for (const url of [
        ...routes(),
        ...routes('FUP-0004'),
        `${INT}/generations/${GEN}/students/sync?limit=3`,
        `${INT}/generations/${GEN}/students?q=${encodeURIComponent(KHMER_NAME.slice(0, 3))}`,
        `${INT}/students/FUP-9999`,
        `${INT}/generations/NOPE/students/sync`,
        `${INT}/generations/${GEN}/students/sync?cursor=bad!`,
      ]) {
        const r = await get(url);
        expect([url, r.status < 500]).toEqual([url, true]);
        await get(url, KEY2);
      }
      expect(changedTables(before, await fingerprint())).toEqual([]);
      // Refusals write audit rows only.
      await get(`${INT}/students/FUP-0001`, generateApiKey()).expect(401);
      expect(changedTables(before, await fingerprint())).toEqual(['audit_logs']);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Part B: release queues one Redis job after commit, stores nothing', () => {
    let s: Seed;
    let admin: ReturnType<typeof api>;
    beforeEach(async () => {
      s = await seed();
      admin = api(await login(ctx, ADMIN.username, ADMIN.password));
    });
    const releaseTerm = (visible: boolean, termId = s.fx.termId) =>
      admin.post(`${V1}/admin/terms/${termId}/release`, { visible });

    it('every release (also a re-release) queues one job with a new key; hide and failures none', async () => {
      const before = await fingerprint();
      await releaseTerm(true).expect(200);
      await releaseTerm(true).expect(200);
      await releaseTerm(false).expect(200);
      // A release that fails (unknown term) queues nothing.
      const unknown = await releaseTerm(true, '00000000-0000-7000-8000-000000000000');
      expect([400, 404]).toContain(unknown.status);
      const jobs = await releaseJobs();
      expect(jobs).toHaveLength(2);
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      for (const j of jobs) {
        expect(j.id).toMatch(uuid);
        expect(j.data).toEqual({
          releaseKey: j.id,
          termId: s.fx.termId,
          releasedAt: expect.any(String),
          trigger: 'TERM',
        });
        expect(new Date(j.data.releasedAt).toISOString()).toBe(j.data.releasedAt);
        expect(j.opts).toMatchObject({
          attempts: 3,
          removeOnComplete: { age: 86_400, count: 1_000 },
          removeOnFail: { age: 604_800, count: 1_000 },
        });
        // No names in Redis.
        expect(JSON.stringify(j.data)).not.toMatch(/Learner|FUP-/);
      }
      expect(jobs[0]!.id).not.toBe(jobs[1]!.id);
      // No send job is added by the API (the worker fans out).
      expect(
        (await queue.getJobs(['waiting', 'delayed'])).every((j) => j.name !== 'followup.send'),
      ).toBe(true);
      // Database: only the release itself (offerings, the generation's cacheVersion, audit) and one
      // run per release for the worker (Follow-up Phase 4), none for the hide or the failure. No Follow-up audit entry on success.
      const changed = changedTables(before, await fingerprint());
      const releaseOwn = [
        'audit_logs',
        'auth_sessions',
        'course_offerings',
        'followup_release_runs',
        'generations',
      ];
      expect(changed.filter((t) => !releaseOwn.includes(t))).toEqual([]);
      expect(await ctx.prisma.followupReleaseRun.count({ where: { termId: s.fx.termId } })).toBe(2);
      const fuAudit = await ctx.prisma.auditLog.count({
        where: { action: { startsWith: 'followup.' } },
      });
      expect(fuAudit).toBe(0);
    });

    it('the job is visible only once the release is committed', async () => {
      const internal = ctx.app.get(FollowupService) as unknown as { queue: Queue };
      const seenVisible: number[] = [];
      const add = vi.spyOn(internal.queue, 'add');
      add.mockImplementationOnce(async (...args) => {
        // Read on the owner connection: proves commit, not the request's transaction.
        seenVisible.push(
          await owner.courseOffering.count({
            where: { termId: s.fx.termId, visibility: 'VISIBLE' },
          }),
        );
        add.mockRestore();
        return internal.queue.add(...(args as Parameters<Queue['add']>));
      });
      await releaseTerm(true).expect(200);
      expect(seenVisible).toEqual([3]);
      expect(await releaseJobs()).toHaveLength(1);
    });

    it('a Redis that never answers: the release answers in ~3 s, succeeds and audits not_queued', async () => {
      const internal = ctx.app.get(FollowupService) as unknown as { queue: Queue };
      const add = vi
        .spyOn(internal.queue, 'add')
        .mockImplementation(() => new Promise(() => undefined));
      const started = Date.now();
      try {
        await releaseTerm(true).expect(200);
      } finally {
        add.mockRestore();
      }
      const ms = Date.now() - started;
      expect(ms).toBeGreaterThanOrEqual(2_900);
      expect(ms).toBeLessThan(8_000);
      expect(
        await ctx.prisma.courseOffering.count({
          where: { termId: s.fx.termId, visibility: 'VISIBLE' },
        }),
      ).toBe(3);
      const rows = await ctx.prisma.auditLog.findMany({
        where: { action: 'followup.release.not_queued' },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorUserId: s.adminId, entityId: s.fx.termId });
      expect(rows[0]!.metadata).toMatchObject({ termId: s.fx.termId, trigger: 'TERM' });
      expect(JSON.stringify(rows)).not.toMatch(/Learner|FUP-/);
      expect(await releaseJobs()).toHaveLength(0);
    }, 20_000);

    it('feature off: a release queues nothing and opens no Follow-up queue', async () => {
      const off = await createTestApp({
        // Fully configured, but the switch is left at its default.
        env: { ...FOLLOWUP_ON, FOLLOWUP_POSTS_ENABLED: '' },
      });
      try {
        expect(off.app.get(FollowupService).enabled).toBe(false);
        const session = api(await login(off, ADMIN.username, ADMIN.password));
        await session
          .post(`${V1}/admin/terms/${s.fx.termId}/release`, { visible: true })
          .expect(200);
        expect(await releaseJobs()).toHaveLength(0);
        expect(
          await ctx.prisma.auditLog.count({ where: { action: { startsWith: 'followup.' } } }),
        ).toBe(0);
      } finally {
        await off.close();
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('logs and audit never carry the key, the search text or a name', () => {
    it('drives every route and refusal, then scans log lines and audit rows', async () => {
      const s = await seed();
      await ctx.prisma.courseOffering.updateMany({
        where: { id: { in: s.fx.offeringIds } },
        data: { visibility: 'VISIBLE' },
      });
      logLines.length = 0;
      const SEARCH = 'earner 1';
      const wrong = generateApiKey();
      await get(`${INT}/students/FUP-0001`, wrong).expect(401);
      await get(`${INT}/generations/${GEN}/students?q=${encodeURIComponent(SEARCH)}`).expect(200);
      await get(
        `${INT}/generations/${GEN}/students?q=${encodeURIComponent(KHMER_NAME.slice(0, 4))}`,
      ).expect(200);
      await get(`${INT}/generations/${GEN}/students?q=L`).expect(400);
      await get(`${INT}/students/FUP-0001`).expect(200);
      await get(`${INT}/generations/${GEN}/students/sync?limit=2`).expect(200);
      await get(`${INT}/students/FUP-0004/sync`, KEY2).expect(200);
      await get(`${INT}/students/FUP-9999/sync`).expect(404);

      const all = logLines.join('\n');
      expect(all).toContain('integration request');
      expect(all).toContain(hashApiKey(KEY).slice(0, 8));
      for (const secret of [KEY, KEY2, wrong, KEY.slice(6, 26), wrong.slice(6, 26)]) {
        expect(all).not.toContain(secret);
      }
      expect(all).not.toContain(hashApiKey(KEY));
      expect(all).not.toMatch(/ssrsk_[A-Za-z0-9_-]{10,}/);
      expect(all).not.toContain(SEARCH);
      expect(all).not.toContain(encodeURIComponent(SEARCH));
      expect(all).not.toContain(KHMER_NAME);
      expect(all).not.toContain(encodeURIComponent(KHMER_NAME.slice(0, 4)));
      expect(all).not.toMatch(/[?&]q=/);
      expect(all).not.toMatch(/Learner \d/);
      expect(all).not.toContain('QA-COMMENT-TOKEN');

      const audit = JSON.stringify(await ctx.prisma.auditLog.findMany());
      expect(audit).toContain('integration.auth.failed');
      expect(audit).not.toContain('integration.request');
      expect(audit).not.toContain(wrong.slice(6, 26));
      expect(audit).not.toContain(KEY.slice(6, 26));
      expect(audit).not.toContain(SEARCH);
      expect(audit).not.toMatch(/Learner|FUP-|"q"\s*:/);
    });
  });
});
