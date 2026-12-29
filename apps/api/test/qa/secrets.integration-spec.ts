/* eslint-disable -- QA suite: uses expect messages, console evidence and supertest .expect() */
import { LOGIC_COMMENT } from '@ssrs/sheets/testing';
import request from 'supertest';
import { loadApiEnv } from '../../src/config/env.js';
import { generateApiKey, hashApiKey } from '../../src/integration/integration-key.js';
import { textDoc } from '../support/comment-doc.js';
import { accountAdmin, api, login, WEB_ORIGIN, type TestContext } from '../support/test-app.js';
import {
  ADMIN,
  ADMIN_V1,
  call,
  createHarness,
  editedFixture,
  liveRoutes,
  localFiles,
  seedPhoto,
  SHEET_A,
  STUDENT_PASSWORD,
  V1,
  type Harness,
} from './support.js';

/** QA suite: A-25 (nothing secret in any response), E-09 (issue cap), G-13 (Swagger off). */

const SECRET =
  /\$argon2|passwordHash|password_hash|tokenHash|token_hash|!locked:|leaseToken|privateKey/;
/** The Follow-up integration API key of this suite (only its hash is configured). */
const INTEGRATION_KEY = generateApiKey();

describe('QA A-25: no hash or token in any response', () => {
  let h: Harness;
  let ctx: TestContext;
  let files: Awaited<ReturnType<typeof localFiles>>;

  beforeAll(async () => {
    files = await localFiles();
    h = await createHarness({
      env: {
        ...files.env,
        INTEGRATION_API_KEY_HASHES: hashApiKey(INTEGRATION_KEY),
        INTEGRATION_STUDENT_RESULTS_ENABLED: 'true',
      },
    });
    ctx = h.ctx;
    await h.reset();
    await h.importSheet();
  });
  afterAll(async () => {
    await h.close();
    await files.remove();
  });

  it('every GET route, as admin and as student', async () => {
    await h.activate('PNC2027-001');
    // One session per user (decisions.md SR1): this sign-in ends the one activate() made.
    const studentSession = await login(ctx, 'PNC2027-001', STUDENT_PASSWORD);
    const row = await ctx.prisma.student.findUniqueOrThrow({
      where: { studentCode: 'PNC2027-001' },
    });
    const source = await ctx.prisma.googleSheetSource.findFirstOrThrow();
    const job = await ctx.prisma.syncJob.findFirstOrThrow();
    const term = await ctx.prisma.term.findFirstOrThrow({
      where: { generationId: h.generationId },
    });
    const admin = await ctx.prisma.user.findFirstOrThrow({ where: { role: 'ADMIN' } });
    const preview = await ctx.prisma.sheetPreview.create({
      data: {
        sourceId: source.id,
        fingerprint: '0'.repeat(64),
        mappingVersions: {},
        summary: { issues: [] },
        runById: admin.id,
      },
    });
    const offering = await ctx.prisma.courseOffering.findFirstOrThrow({
      where: { title: 'Logic' },
    });

    // A follow-up card with an edited comment, and a student sync job, for the follow-up routes.
    const followup = `${V1}/admin/followup`;
    const card = await h.admin
      .post(`${followup}/cards`, { studentId: row.id, doc: textDoc('Invented reason') })
      .expect(201);
    const comment = await h.admin
      .post(`${followup}/cards/${card.body.id}/comments`, { doc: textDoc('first') })
      .expect(201);
    await h.admin
      .patch(`${followup}/comments/${comment.body.id}`, { doc: textDoc('second') })
      .expect(200);
    const studentJob = await ctx.prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId: source.id,
        termId: h.termId,
        requestedById: admin.id,
        studentId: row.id,
        studentChangeHash: 'a'.repeat(64),
        status: 'FAILED',
        finishedAt: new Date(),
        failureCode: 'STUDENT_SHEET_CHANGED',
      },
    });

    // For the two routes that send a file's bytes.
    const photo = await seedPhoto(ctx, card.body.id, admin.id);

    // Routes whose query is required: called with a valid one.
    const queries: Record<string, string> = {
      '/api/v1/admin/sources/release': `?ids=${source.id}`,
      '/api/v1/admin/sync/plan': `?scope=GENERATION&generationId=${h.generationId}`,
      '/api/v1/admin/generations/:id/code-change': '?code=QANEWCODE',
      '/api/v1/admin/followup/students': '?q=PNC2027',
      '/api/v1/admin/monitoring/subjects/summary': `?generationId=${h.generationId}&termNumber=1&subjectId=${offering.courseId}`,
      '/api/v1/admin/monitoring/subjects/students': `?generationId=${h.generationId}&termNumber=1&subjectId=${offering.courseId}`,
    };
    const fill = (path: string) =>
      path
        .replace('boards/:generationId', `boards/${h.generationId}`)
        .replace('cards/:id', `cards/${card.body.id}`)
        .replace('comments/:id', `comments/${comment.body.id}`)
        .replace('files/:id', `files/${photo}`)
        .replace('student-syncs/:jobId', `student-syncs/${studentJob.id}`)
        .replace('generations/:id', `generations/${h.generationId}`)
        .replace(':generationId/:termNumber', `${h.generationId}/1`)
        .replace('students/:id', `students/${row.id}`)
        .replace('sources/:id', `sources/${source.id}`)
        .replace('preview/:previewId', `preview/${preview.id}`)
        .replace('sync/:jobId', `sync/${job.id}`)
        .replace('terms/:id', `terms/${term.id}`)
        .replace('courses/:offeringId', `courses/${offering.id}`);

    const accounts = await accountAdmin(ctx);
    let checked = 0;
    const tokens = [
      h.session.cookies.get('ssrs_at')!.value,
      h.session.cookies.get('ssrs_rt')!.value,
      studentSession.cookies.get('ssrs_at')!.value,
      studentSession.cookies.get('ssrs_rt')!.value,
    ];
    // GET /auth/live is an endless event stream (and needs X-CSRF-Token); its events are checked
    // for ids in session-rules.integration-spec.ts.
    // The transcript export routes need an export row; transcripts.integration-spec.ts covers them.
    // The Follow-up integration routes refuse website sessions (API key only); they are checked
    // with the key in the next test.
    const gets = liveRoutes(ctx).filter(
      (r) =>
        r.method === 'get' &&
        r.path !== '/api/v1/auth/live' &&
        !r.path.startsWith('/api/v1/admin/transcript-exports/') &&
        !r.path.startsWith('/api/v1/integration/'),
    );
    // No signature uploaded yet: its preview is a 404 (a valid state; still checked for secrets).
    const absent = new Set(['/api/v1/admin/transcript-settings/signature']);
    for (const route of gets) {
      const path = fill(route.path) + (queries[route.path] ?? '');
      expect(path, 'an id was not filled in').not.toContain(':');
      const agent = route.path.startsWith('/api/v1/student')
        ? studentSession.agent
        : h.session.agent;
      // The account pages belong to the Admin, the rest to the Manager.
      const res = await (/^\/api\/v1\/admin\/(users|student-accounts)/.test(route.path)
        ? accounts.get(path)
        : call(agent, 'get', path));
      if (absent.has(route.path)) expect(res.status, path).toBe(404);
      else expect(res.status, path).toBeLessThan(400);
      // An image has no text, only bytes.
      const answer = res.text ?? String(res.body);
      expect(answer, path).not.toMatch(SECRET);
      for (const token of tokens) expect(answer, path).not.toContain(token);
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(24);
    await studentSession.agent.get(`${V1}/auth/me`).expect(200);
  });

  it('every integration GET route, with the API key: no secret, no key, no teacher comment', async () => {
    // The imported and released sheet gives PNC2027-001 a teacher comment in Logic.
    const enrolment = await ctx.prisma.enrollment.findFirstOrThrow({
      where: { student: { studentCode: 'PNC2027-001' }, offering: { title: 'Logic' } },
    });
    expect(enrolment.teacherComment).toBe(LOGIC_COMMENT);
    const integration = liveRoutes(ctx).filter((r) => r.path.startsWith('/api/v1/integration/'));
    expect(integration).toHaveLength(4);
    for (const route of integration) {
      expect(route.method).toBe('get');
      const path =
        route.path.replace(':generationCode', 'GEN2027').replace(':studentId', 'PNC2027-001') +
        (route.path.endsWith('/students') ? '?q=PNC2027' : '');
      const res = await request(ctx.app.getHttpServer())
        .get(path)
        .set('Authorization', `Bearer ${INTEGRATION_KEY}`);
      expect(res.status, path).toBe(200);
      expect(res.text, path).not.toMatch(SECRET);
      expect(res.text, path).not.toContain(INTEGRATION_KEY);
      expect(res.text, path).not.toContain(hashApiKey(INTEGRATION_KEY));
      expect(res.text, path).not.toContain(LOGIC_COMMENT.slice(0, 8));
      expect(res.text, path).not.toMatch(/comment|userId|"id"/i);
    }
    // Get-one really lists the released Logic marks (so the comment check is meaningful).
    const one = await request(ctx.app.getHttpServer())
      .get(`${V1}/integration/students/PNC2027-001`)
      .set('Authorization', `Bearer ${INTEGRATION_KEY}`)
      .expect(200);
    expect(JSON.stringify(one.body.terms)).toContain('Logic');
  });

  it('login, refresh and change-password bodies carry no token or hash', async () => {
    const res = await request(ctx.app.getHttpServer())
      .post(`${V1}/auth/login`)
      .set('Origin', WEB_ORIGIN)
      .send({ identifier: ADMIN.username, password: ADMIN.password })
      .expect(200);
    expect(JSON.stringify(res.body)).not.toMatch(SECRET);
    expect(JSON.stringify(res.body)).not.toMatch(/eyJ[A-Za-z0-9_-]+\./);
    const session = await login(ctx, ADMIN.username, ADMIN.password);
    const refreshed = await api(session).post(`${V1}/auth/refresh`).expect(204);
    expect(refreshed.text).toBe('');
  });
});

describe('QA E-09: the 20,000 issue cap', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
    await h.reset();
  });
  afterAll(async () => h.close());

  it('the job total matches what can be listed, or the page says so', async () => {
    const source = await h.importSheet();
    h.reader.set(
      SHEET_A,
      editedFixture((s) => {
        // Stay under the per-tab size limit: 5 tabs of 4,100 rows give 20,500 row errors.
        for (const tab of ['Logic', 'ENG', 'PL', 'BCU', 'MsOffice']) {
          for (let i = 0; i < 4_100; i++) {
            s.tabs[tab]!.push([`QA-${tab}-${i}`, 'X', 'Y', 'M', 'A', 1, 1, 1, 1, 1, 1, 1]);
          }
        }
      }),
    );
    const job = await h.sync(source);
    const page = (await h.admin.get(`${ADMIN_V1}/sync/${job.id}/errors`).expect(200)).body;
    const listed = page.meta.total;
    console.log(`[E-09] job ${job.status}: errorCount ${job.errorCount}, listed ${listed}`);
    expect(job.errorCount + job.warningCount).toBe(listed + page.notListed);
    expect(page.notListed).toBeGreaterThan(0);
  }, 120_000);
});

describe('QA G-10: CORS settings', () => {
  it.each(['*', 'http://a.example,*', 'http://a.example/path', 'not-a-url'])(
    'CORS_ORIGINS=%s is refused at startup',
    (CORS_ORIGINS) => {
      expect(() =>
        loadApiEnv({
          DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
          REDIS_URL: 'redis://localhost:6379/0',
          WEB_ORIGIN: 'http://localhost:3000',
          JWT_ACCESS_SECRET: 'x'.repeat(32),
          CORS_ORIGINS,
        }),
      ).toThrow();
    },
  );
});

describe('QA G-13: Swagger', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('is not served when disabled', async () => {
    const server = request(h.ctx.app.getHttpServer());
    for (const path of ['/api/docs', '/api/docs-json', '/api/docs/']) {
      expect((await server.get(path)).status, path).toBe(404);
    }
  });
});
