/* eslint-disable -- QA suite: uses expect messages, console evidence and supertest .expect() */
import { gen2028WorkbookFixture, termWorkbookFixture } from '@ssrs/sheets/testing';
import { confirmAllTabs } from '@ssrs/sync/testing';
import request from 'supertest';
import {
  accountAdmin,
  api,
  clearRateLimits,
  login,
  WEB_ORIGIN,
  type TestContext,
} from '../support/test-app.js';
import {
  ADMIN_V1,
  call,
  createHarness,
  fillPath,
  liveRoutes,
  sheetUrl,
  STUDENT_PASSWORD,
  V1,
  type Api,
  type Harness,
} from './support.js';
import { testPassword } from '../support/credentials.js';
import { generateApiKey, hashApiKey } from '../../src/integration/integration-key.js';

/** QA suite, area B. Routes come from the running app, so a new route is covered by itself. */

const ZERO = '00000000-0000-7000-8000-000000000000';
const CODE_A = 'PNC2027-001';
const CODE_B = 'PNC2027-002';
const CODE_C = 'PNC2027-003';
/** The Follow-up integration is on in this suite, so its routes are really guarded (not 404). */
const INTEGRATION_KEY = generateApiKey();

interface Results {
  student: { studentCode: string; id: string };
  terms: { number: number; courses: { offeringId: string; title: string; finalScore: string }[] }[];
}

describe('QA B: authorization and data isolation', () => {
  let h: Harness;
  let ctx: TestContext;
  let a: Api;
  let b: Api;

  beforeAll(async () => {
    h = await createHarness({
      env: { INTEGRATION_API_KEY_HASHES: hashApiKey(INTEGRATION_KEY) },
    });
    ctx = h.ctx;
    await h.reset();
    await h.importSheet();
    a = await h.activate(CODE_A);
    b = await h.activate(CODE_B);
  });
  afterAll(async () => h.close());

  const results = async (session: Api) =>
    (await session.get(`${V1}/student/me/results`).expect(200)).body as Results;
  const offerings = (r: Results) => r.terms.flatMap((t) => t.courses);

  describe('route coverage', () => {
    // Counted from the controllers: generations 9, programs 7, sheets-sources 11, sync 8,
    // audit-logs 1, dashboard 1, monitoring 4, sheet-mappings 9, students 7 = 57 admin;
    // + auth 7, health 2, student/me 5 = 71 (students 7 since PATCH :id/name, 2026-11-14;
    // auth 7 since heartbeat and live, 2026-11-17). Group chat 7 since 2026-11-24 (chat GET/PUT/
    // DELETE, link-code, test, notifications, terms/:id/notice) = 64 admin, 78 in all. Transcripts 15
    // since 2026-12-01 (settings 2, signature 3, subjects 2, offering 1, study-status 1, student
    // check/export 2, generation check/export 2, export view/download 2) = 79 admin, 93 in all.
    // Generation lifecycle 6 since 2026-12-07 (code-change, PATCH code, deletion-preview, DELETE
    // generation, student deletion-check, DELETE student) = 85 admin, 99 in all. Student sync 2
    // since 2026-12-08 (sync-preview, sync) = 87 admin, 101 in all. Follow-up integration 4 since
    // 2026-12-11 (search, get one, sync generation, sync one; all GET, API key only, none public;
    // the bot login of the first design is gone) = 105 in all. Roles 7 since 2026-12-24 (users 5,
    // student-accounts 2) = 94 admin, 112 in all. Follow-up boards 17 since 2026-12-25 (boards 2,
    // tutors 1, cards 6, comments 4, students 3, student-syncs 1) = 111 admin, 129 in all.
    // Follow-up photo and files 8 since 2026-12-28 (files of a card 2, one file 6) = 119 admin, 137 in
    // all. Follow-up labels 5 since 2026-12-29 (labels 3, on a card 2) = 124 admin, 142 in all.
    // The restore of a follow-up file went on 2026-12-29 = 123 admin, 141 in all.
    const MONITORING_ROUTES = [
      '/api/v1/admin/monitoring/generations',
      '/api/v1/admin/monitoring/terms/:generationId/:termNumber/subjects',
      '/api/v1/admin/monitoring/subjects/summary',
      '/api/v1/admin/monitoring/subjects/students',
    ];
    it('sanity: the live route list matches the documented 141 routes', () => {
      const routes = liveRoutes(ctx);
      expect(routes.filter((r) => r.path.startsWith('/api/v1/admin'))).toHaveLength(123);
      expect(routes.filter((r) => r.path.startsWith('/api/v1/student'))).toHaveLength(5);
      const integration = routes.filter((r) => r.path.startsWith('/api/v1/integration'));
      expect(integration.map((r) => `${r.method} ${r.path}`).toSorted()).toEqual([
        'get /api/v1/integration/generations/:generationCode/students',
        'get /api/v1/integration/generations/:generationCode/students/sync',
        'get /api/v1/integration/students/:studentId',
        'get /api/v1/integration/students/:studentId/sync',
      ]);
      expect(routes).toHaveLength(141);
      // The four monitoring routes are live GETs, so B-01 and B-02 below cover them.
      const gets = new Set(routes.filter((r) => r.method === 'get').map((r) => r.path));
      for (const path of MONITORING_ROUTES) expect(gets.has(path), path).toBe(true);
    });

    it('B-01m a student token is refused on every monitoring route, with valid parameters', async () => {
      const term1 = await ctx.prisma.courseOffering.findFirstOrThrow({ where: { title: 'ENG' } });
      const q = `generationId=${h.generationId}&termNumber=1&subjectId=${term1.courseId}`;
      const urls = [
        `${ADMIN_V1}/monitoring/generations`,
        `${ADMIN_V1}/monitoring/terms/${h.generationId}/1/subjects`,
        `${ADMIN_V1}/monitoring/subjects/summary?${q}`,
        `${ADMIN_V1}/monitoring/subjects/students?${q}`,
      ];
      for (const url of urls) {
        const res = await aAgent().get(url);
        expect(res.status, url).toBe(403);
        expect(JSON.stringify(res.body), url).not.toMatch(/PNC2027|studentCode|fullName/);
        const anon = await request(ctx.app.getHttpServer()).get(url);
        expect(anon.status, url).toBe(401);
        expect((await h.admin.get(url)).status, url).toBe(200);
      }
    });

    it('B-01 a student token is refused on every admin route', async () => {
      const session = await login(ctx, CODE_C, 'x').catch(() => null);
      expect(session).toBeNull(); // C is still pending; A's session is the one under test.
      for (const route of liveRoutes(ctx).filter((r) => r.path.startsWith('/api/v1/admin'))) {
        const path = fillPath(route.path);
        const req = call(aAgent(), route.method, path)
          .set('Origin', WEB_ORIGIN)
          .set('X-CSRF-Token', aCsrf());
        const res = route.method === 'get' ? await req : await req.send({});
        expect(res.status, `${route.method} ${route.path}`).toBe(403);
        expect(JSON.stringify(res.body), route.path).not.toMatch(
          /generation|student_code|studentCode/,
        );
      }
    });

    it('B-02 no token, garbage token: 401 on every non-public route', async () => {
      const open = new Set(['/api/v1/auth/login', '/api/v1/auth/refresh', '/api/v1/auth/logout']);
      for (const route of liveRoutes(ctx)) {
        if (open.has(route.path) || route.path.startsWith('/api/v1/health')) continue;
        const path = fillPath(route.path);
        for (const cookie of [undefined, 'ssrs_at=garbage']) {
          const req = call(request(ctx.app.getHttpServer()), route.method, path)
            .set('Origin', WEB_ORIGIN)
            .set('X-CSRF-Token', 'x');
          if (cookie) req.set('Cookie', cookie);
          const res = route.method === 'get' ? await req : await req.send({});
          expect(res.status, `${route.method} ${route.path} ${cookie}`).toBe(401);
        }
      }
    });

    it('B-02i the integration API key is refused (401) on every non-integration route', async () => {
      // decisions.md FU4: the key works only on the four integration routes.
      for (const route of liveRoutes(ctx)) {
        if (route.path.startsWith('/api/v1/integration')) continue;
        if (route.path.startsWith('/api/v1/health')) continue;
        if (
          ['/api/v1/auth/login', '/api/v1/auth/refresh', '/api/v1/auth/logout'].includes(route.path)
        )
          continue;
        const req = call(request(ctx.app.getHttpServer()), route.method, fillPath(route.path))
          .set('Origin', WEB_ORIGIN)
          .set('X-CSRF-Token', 'x')
          .set('Authorization', `Bearer ${INTEGRATION_KEY}`);
        const res = route.method === 'get' ? await req : await req.send({});
        expect(res.status, `${route.method} ${route.path}`).toBe(401);
      }
      // And the same key really is valid on the integration routes.
      const ok = await request(ctx.app.getHttpServer())
        .get(`${V1}/integration/students/${CODE_A}/sync`)
        .set('Authorization', `Bearer ${INTEGRATION_KEY}`);
      expect(ok.status).toBe(200);
    });

    it('B-02s student and admin sessions are refused (401) on every integration route', async () => {
      for (const route of liveRoutes(ctx).filter((r) => r.path.startsWith('/api/v1/integration'))) {
        const path = route.path.replace(':generationCode', 'GEN2027').replace(':studentId', CODE_A);
        // Each refusal counts toward the per-address limit (10 a minute; B-02 used it up).
        await clearRateLimits(ctx);
        const asStudent = await aAgent().get(`${path}?q=PNC2027`).set('Origin', WEB_ORIGIN);
        expect(asStudent.status, `student ${path}`).toBe(401);
        const asAdmin = await h.admin.get(`${path}?q=PNC2027`);
        expect(asAdmin.status, `admin ${path}`).toBe(401);
        expect(JSON.stringify(asStudent.body) + JSON.stringify(asAdmin.body)).not.toMatch(
          /PNC2027|fullName/,
        );
      }
    });

    it('B-03 an admin token is refused on the student routes', async () => {
      for (const route of liveRoutes(ctx).filter((r) => r.path.startsWith('/api/v1/student'))) {
        const res = await h.admin.get(fillPath(route.path));
        expect(res.status, route.path).toBe(403);
      }
    });
  });

  // B-01 needs raw access to A's agent, so keep the session objects as well.
  let sessionA: Awaited<ReturnType<typeof login>>;
  const aAgent = () => sessionA.agent;
  const aCsrf = () => sessionA.csrf;
  beforeAll(async () => {
    sessionA = await login(ctx, CODE_A, STUDENT_PASSWORD);
    // One session per user (decisions.md SR1): this sign-in ended the one from activate().
    a = api(sessionA);
  });

  describe('student A cannot reach student B', () => {
    it('B-04 foreign, hidden, unknown offerings all give an identical 404', async () => {
      const eng = await ctx.prisma.courseOffering.findFirstOrThrow({ where: { title: 'ENG' } });
      await h.activate(CODE_C).then(async (c) => {
        // C has no row in ENG: the offering exists and is visible, but is not theirs.
        const foreign = await c.get(`${V1}/student/me/courses/${eng.id}`);
        const unknown = await c.get(`${V1}/student/me/courses/${ZERO}`);
        expect(foreign.status).toBe(404);
        expect(unknown.status).toBe(404);
        const strip = (r: request.Response) => ({ ...r.body.error, requestId: undefined });
        expect(strip(foreign)).toEqual(strip(unknown));
      });
    });

    it('B-05 identity parameters are refused or ignored everywhere', async () => {
      const victim = await ctx.prisma.student.findUniqueOrThrow({ where: { studentCode: CODE_B } });
      const victimUser = victim.userId;
      const mine = await results(a);
      const refused: string[] = [];
      for (const q of [
        `studentId=${victim.id}`,
        `studentCode=${CODE_B}`,
        `userId=${victimUser}`,
        `id=${victim.id}`,
        `student=${victim.id}`,
      ]) {
        for (const path of ['', '/results', '/summary', '/courses']) {
          const res = await a.get(`${V1}/student/me${path}?${q}`);
          // The leak check: never another student's data, whatever the status.
          expect(JSON.stringify(res.body), `${path}?${q}`).not.toContain(CODE_B);
          if (res.status !== 400) refused.push(`${path}?${q.split('=')[0]} -> ${res.status}`);
        }
      }
      expect.soft(refused, 'spec: unknown query parameters give 400').toEqual([]);
      const spoofed = await a
        .get(`${V1}/student/me/results`)
        .set('X-Student-Id', victim.id)
        .set('X-User-Id', victimUser)
        .set('X-Forwarded-User', victimUser);
      expect(spoofed.body.student.id).toBe(mine.student.id);
    });

    it('B-06 parameter pollution on term', async () => {
      for (const q of ['term=1&term=2', 'term[]=1', 'term[a]=1', 'term=1&term[x]=2']) {
        const res = await a.get(`${V1}/student/me/results?${q}`);
        expect(res.status, q).toBe(400);
      }
    });

    it('B-07 malformed offering ids', async () => {
      for (const id of [
        'abc',
        '1',
        "1'%20OR%20'1'='1",
        `${ZERO}%00`,
        'x'.repeat(5000),
        '..%2F..%2Fadmin%2Fdashboard',
      ]) {
        const res = await a.get(`${V1}/student/me/courses/${id}`);
        expect(res.status, id.slice(0, 40)).toBeGreaterThanOrEqual(400);
        expect(res.status, id.slice(0, 40)).toBeLessThan(500);
      }
    });

    it('B-08 term filter bounds', async () => {
      for (const t of ['0', '6', '-1', '1.5', 'abc', '', '999999999999']) {
        const res = await a.get(`${V1}/student/me/results?term=${t}`);
        expect(res.status, `term=${t}`).toBe(400);
      }
      for (const t of [1, 2, 3, 4, 5])
        await a.get(`${V1}/student/me/results?term=${t}`).expect(200);
    });

    it('B-09 cached responses never cross students', async () => {
      for (let i = 0; i < 3; i++) {
        const [ra, rb] = await Promise.all([results(a), results(b)]);
        expect(ra.student.studentCode).toBe(CODE_A);
        expect(rb.student.studentCode).toBe(CODE_B);
      }
      const keys = await ctx.redis.keys('ssrs:v5:results:*');
      expect(keys.length).toBeGreaterThanOrEqual(2);
      for (const key of keys) expect(key).toMatch(/:student:[0-9a-f-]{36}$/);
    });

    it('B-13 a student of another generation sees nothing of this one', async () => {
      const gen = (
        await h.admin
          .post(`${ADMIN_V1}/generations`, {
            code: 'GEN2028',
            name: 'Generation 2028',
            startDate: '2027-11-02',
          })
          .expect(201)
      ).body;
      const terms = (await h.admin.get(`${ADMIN_V1}/generations/${gen.id}/terms`).expect(200)).body;
      const sheetId = '1QaOtherGenerationSheet00000000000000000';
      // _meta names GEN2028, Term 1; student IDs are PNC2028-…
      h.reader.set(sheetId, gen2028WorkbookFixture());
      const source = (
        await h.admin
          .post(`${ADMIN_V1}/terms/${terms[0].id}/sources`, {
            url: sheetUrl(sheetId),
            label: 'G28',
          })
          .expect(201)
      ).body;
      await confirmAllTabs(ctx.prisma, h.reader, source.id);
      await h.sync(source.id);
      await h.admin.post(`${ADMIN_V1}/terms/${terms[0].id}/release`, { visible: true }).expect(200);
      const other = await h.activate('PNC2028-001');

      const mine = offerings(await results(other));
      const theirs = offerings(await results(a));
      expect(mine.length).toBeGreaterThan(0);
      const ids = new Set(mine.map((c) => c.offeringId));
      for (const course of theirs) expect(ids.has(course.offeringId)).toBe(false);
      await other.get(`${V1}/student/me/courses/${theirs[0]!.offeringId}`).expect(404);
    });

    it('B-15 path tricks do not bypass guards', async () => {
      for (const path of [
        '/API/V1/ADMIN/DASHBOARD',
        '/api/v1/admin/dashboard/',
        '/api/v1//admin/dashboard',
        '/api/v1/student/../admin/dashboard',
        '/api/v1/student/%2e%2e/admin/dashboard',
        '/api/v2/admin/dashboard',
        '/api/admin/dashboard',
        '/api/v1/admin/dashboard;x=1',
        '/api/v1/admin/dashboard%00',
        '/api/v1/admin/dashboard%20',
      ]) {
        const res = await sessionA.agent.get(path);
        expect(res.status, path).not.toBe(200);
        expect(res.status, path).toBeLessThan(500);
      }
      const override = await sessionA.agent
        .post(`${V1}/auth/me`)
        .set('Origin', WEB_ORIGIN)
        .set('X-CSRF-Token', sessionA.csrf)
        .set('X-HTTP-Method-Override', 'GET');
      expect(override.status).toBe(404);
    });

    it('B-16 unusual methods on protected routes', async () => {
      const server = request(ctx.app.getHttpServer());
      expect((await server.head(`${V1}/admin/dashboard`)).status).toBe(401);
      expect((await sessionA.agent.head(`${V1}/admin/dashboard`)).status).toBe(403);
      const opt = await server.options(`${V1}/admin/dashboard`);
      expect(opt.status).toBeLessThan(500);
      expect(opt.text).not.toMatch(/generation/i);
      for (const m of ['put', 'delete', 'patch'] as const) {
        const res = await sessionA.agent[m](`${V1}/student/me`)
          .set('Origin', WEB_ORIGIN)
          .set('X-CSRF-Token', sessionA.csrf);
        expect(res.status, m).toBe(404);
      }
    });

    it('B-19 mass assignment: forbidden fields on each write route', async () => {
      const row = await ctx.prisma.student.findUniqueOrThrow({ where: { studentCode: CODE_A } });
      const url = `${ADMIN_V1}/students/${row.id}/status`;
      for (const extra of [{ role: 'ADMIN' }, { passwordHash: 'x' }, { generationId: ZERO }]) {
        const res = await (await accountAdmin(ctx)).patch(url, { status: 'ACTIVE', ...extra });
        expect(res.status, JSON.stringify(extra)).toBe(400);
      }
      const patchGen = await h.admin.patch(`${ADMIN_V1}/generations/${h.generationId}`, {
        status: 'ARCHIVED',
      });
      expect(patchGen.status).toBe(400);
      const pw = await a.post(`${V1}/auth/change-password`, {
        currentPassword: STUDENT_PASSWORD,
        newPassword: testPassword('new-password'),
        role: 'ADMIN',
      });
      expect(pw.status).toBe(400);
      const signIn = await request(ctx.app.getHttpServer())
        .post(`${V1}/auth/login`)
        .set('Origin', WEB_ORIGIN)
        .send({ identifier: CODE_A, password: STUDENT_PASSWORD, role: 'ADMIN' });
      expect(signIn.status).toBe(400);
    });
  });

  describe('hidden terms and the cache', () => {
    const visibleTitles = async (s: Api) => offerings(await results(s)).map((c) => c.title);

    it('B-10 / B-12 hide takes effect at once on all four views, cached or not', async () => {
      expect((await visibleTitles(a)).length).toBeGreaterThan(0);
      const course = offerings(await results(a))[0]!;
      await a.get(`${V1}/student/me/courses/${course.offeringId}`).expect(200);

      await h.admin.post(`${ADMIN_V1}/terms/${h.termId}/release`, { visible: false }).expect(200);

      expect(await visibleTitles(a)).toEqual([]);
      expect((await a.get(`${V1}/student/me/courses`).expect(200)).body).toEqual([]);
      await a.get(`${V1}/student/me/courses/${course.offeringId}`).expect(404);
      const summary = (await a.get(`${V1}/student/me/summary`).expect(200)).body;
      expect(summary.overall).toEqual({ status: 'EMPTY', completedCourses: 0, totalCourses: 0 });
      expect(summary.latestTermHighest).toBeNull();
      for (const t of summary.terms) expect(t.summary.topScoring).toBeNull();
      expect(JSON.stringify(summary)).not.toContain(course.title);

      await h.admin.post(`${ADMIN_V1}/terms/${h.termId}/release`, { visible: true }).expect(200);
      expect((await visibleTitles(a)).length).toBeGreaterThan(0);
    });

    it('B-11 a sync change reaches a student with a cached view at once', async () => {
      await results(a);
      const sheet = termWorkbookFixture();
      sheet.tabs['Logic']![1]![5] = 10;
      h.reader.set(sheetIdA(), sheet);
      const source = await ctx.prisma.googleSheetSource.findFirstOrThrow({
        where: { spreadsheetId: sheetIdA() },
      });
      const job = await h.sync(source.id);
      expect(job.counts.scores['updated']).toBe(1);
      const logic = offerings(await results(a)).find((c) => c.title === 'Logic')!;
      // 78.9 - (90 - 10) × 10% = 70.9
      expect(logic.finalScore).toBe('70.90');
    });
  });
});

const sheetIdA = () => '1TermWorkbookFixture00000000000000000000';
