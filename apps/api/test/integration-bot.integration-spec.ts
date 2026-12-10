import request from 'supertest';
import { hashBotToken } from '../src/integration/integration-token.service.js';
import { call, fillPath, liveRoutes } from './qa/support.js';
import { testAdminPassword, testPassword } from './support/credentials.js';
import {
  clearRateLimits,
  createTestApp,
  login,
  resetState,
  seedUser,
  WEB_ORIGIN,
  type TestContext,
} from './support/test-app.js';

/**
 * Follow-up integration, bot authentication and route separation (contract A1, A2, A8;
 * decisions.md FU1–FU5). Invented accounts only.
 */
const V1 = '/api/v1';
const BOT = { username: 'followup', password: testPassword('followup-bot') };
const ADMIN = { username: 'admin', password: testAdminPassword() };
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const SEARCH = `${V1}/integration/generations/GEN2026/students?q=GEN26`;

describe('Follow-up bot authentication', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetState(ctx);
    await seedUser(ctx, { ...BOT, role: 'BOT' });
    await seedUser(ctx, { ...ADMIN, role: 'ADMIN' });
    await seedUser(ctx, { username: 'GEN26-0001', password: testPassword('s1'), role: 'STUDENT' });
  });

  const http = () => request(ctx.app.getHttpServer());
  const botLogin = (body: object = BOT) => http().post(`${V1}/integration/auth/login`).send(body);
  async function token(): Promise<string> {
    const res = await botLogin().expect(200);
    return (res.body as { token: string }).token;
  }

  it('signs in without an Origin header and returns a 90-day ssrsb_ token, stored as a hash', async () => {
    const before = Date.now();
    const res = await botLogin().expect(200);
    const body = res.body as { token: string; tokenType: string; expiresAt: string };
    expect(Object.keys(body).toSorted()).toEqual(['expiresAt', 'token', 'tokenType']);
    expect(body.tokenType).toBe('Bearer');
    expect(body.token).toMatch(/^ssrsb_[A-Za-z0-9_-]{43}$/);
    const ttl = new Date(body.expiresAt).getTime() - before;
    expect(Math.abs(ttl - 90 * 86_400_000)).toBeLessThan(60_000);
    expect(res.headers['set-cookie']).toBeUndefined();

    const rows = await ctx.prisma.integrationToken.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).toBe(hashBotToken(body.token));
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'bot.login.success' },
    });
    expect(audit.entityId).toBe(rows[0]!.id);
    expect(JSON.stringify(audit)).not.toContain(body.token);
    expect(JSON.stringify(audit)).not.toContain(BOT.password);
    await http().get(SEARCH).set(bearer(body.token)).expect(200);
  });

  it('answers INVALID_CREDENTIALS alike for a wrong password, unknown, non-bot and disabled', async () => {
    const answers = [
      await botLogin({ username: BOT.username, password: testPassword('wrong') }),
      await botLogin({ username: 'nobody-here', password: BOT.password }),
      await botLogin(ADMIN),
    ];
    await ctx.prisma.user.update({
      where: { username: BOT.username },
      data: { status: 'DISABLED' },
    });
    await clearRateLimits(ctx);
    answers.push(await botLogin());
    for (const res of answers) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(res.body.error.message).toBe('Invalid username or password');
    }
    const reasons = (
      await ctx.prisma.auditLog.findMany({ where: { action: 'bot.login.failure' } })
    ).map((a) => (a.metadata as { reason: string }).reason);
    expect(reasons.toSorted()).toEqual(
      ['ACCOUNT_DISABLED', 'NOT_A_BOT', 'UNKNOWN_ACCOUNT', 'WRONG_PASSWORD'].toSorted(),
    );
    expect(await ctx.prisma.integrationToken.count()).toBe(0);
  });

  it('validates the body (400) and locks the username from that address after 5 wrong passwords', async () => {
    await botLogin({ username: BOT.username }).expect(400);
    await clearRateLimits(ctx);
    for (let i = 0; i < 5; i++) {
      await botLogin({ username: BOT.username, password: testPassword(`wrong-${i}`) }).expect(401);
    }
    await clearRateLimits(ctx);
    const locked = await botLogin();
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    // The bot's users row is never locked (the lockout lives in Redis only).
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { username: BOT.username } });
    expect(user.lockedUntil).toBeNull();
    expect(user.failedLoginCount).toBe(0);
    // The website lockout is a different namespace: an admin from the same address signs in.
    await login(ctx, ADMIN.username, ADMIN.password);
  });

  it('limits sign-ins per username to 5 a minute', async () => {
    for (let i = 0; i < 5; i++) await botLogin().expect(200);
    const res = await botLogin();
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('keeps at most 2 valid tokens: the third sign-in revokes the oldest', async () => {
    const t1 = await token();
    const t2 = await token();
    await http().get(SEARCH).set(bearer(t1)).expect(200);
    const t3 = await token();
    const r1 = await http().get(SEARCH).set(bearer(t1));
    expect(r1.status).toBe(401);
    await http().get(SEARCH).set(bearer(t2)).expect(200);
    await http().get(SEARCH).set(bearer(t3)).expect(200);
    const rows = await ctx.prisma.integrationToken.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows.map((r) => r.revokeReason)).toEqual(['SUPERSEDED', null, null]);
  });

  it('a token works until it expires and is refused after (TOKEN_EXPIRED)', async () => {
    const t = await token();
    await http().get(SEARCH).set(bearer(t)).expect(200);
    const row = await ctx.prisma.integrationToken.findFirstOrThrow();
    expect(row.lastUsedAt).not.toBeNull();
    await ctx.prisma.integrationToken.update({
      where: { id: row.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const res = await http().get(SEARCH).set(bearer(t));
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('refuses revoked tokens and tokens of a disabled bot', async () => {
    const t = await token();
    await ctx.prisma.integrationToken.updateMany({
      data: { revokedAt: new Date(), revokeReason: 'REVOKED' },
    });
    expect((await http().get(SEARCH).set(bearer(t))).body.error.code).toBe('UNAUTHENTICATED');

    await clearRateLimits(ctx);
    const t2 = await token();
    await ctx.prisma.user.update({
      where: { username: BOT.username },
      data: { status: 'DISABLED' },
    });
    await http().get(SEARCH).set(bearer(t2)).expect(401);
  });

  it('refuses a missing, malformed or made-up bearer token, and ignores cookies', async () => {
    await http().get(SEARCH).expect(401);
    await http().get(SEARCH).set('Authorization', 'Basic abc').expect(401);
    await http()
      .get(SEARCH)
      .set(bearer(`ssrsb_${'A'.repeat(43)}`))
      .expect(401);
    const admin = await login(ctx, ADMIN.username, ADMIN.password);
    // A website session (cookies, even with Origin and CSRF) never opens an integration route.
    const res = await admin.agent
      .get(SEARCH)
      .set('Origin', WEB_ORIGIN)
      .set('X-CSRF-Token', admin.csrf);
    expect(res.status).toBe(401);
    const student = await login(ctx, 'GEN26-0001', testPassword('s1'));
    await student.agent.get(`${V1}/integration/students/GEN26-0001`).expect(401);
  });

  it('a bot cannot sign in on the website (INVALID_CREDENTIALS, audited BOT_ACCOUNT)', async () => {
    const res = await http()
      .post(`${V1}/auth/login`)
      .set('Origin', WEB_ORIGIN)
      .send({ identifier: BOT.username, password: BOT.password });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await ctx.prisma.authSession.count()).toBe(0);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'auth.login.failure' },
    });
    expect((audit.metadata as { reason: string }).reason).toBe('BOT_ACCOUNT');
  });

  it('a bot token is refused on EVERY non-integration route', async () => {
    const t = await token();
    const routes = liveRoutes(ctx).filter((r) => !r.path.startsWith(`${V1}/integration`));
    expect(routes.length).toBeGreaterThan(40);
    const PUBLIC = new Set([
      `get ${V1}/health`,
      `get ${V1}/health/ready`,
      `post ${V1}/auth/login`,
      `post ${V1}/auth/logout`,
      `post ${V1}/auth/refresh`,
    ]);
    const opened: string[] = [];
    for (const r of routes) {
      if (PUBLIC.has(`${r.method} ${r.path}`)) continue;
      const res = await call(http(), r.method, fillPath(r.path))
        .set(bearer(t))
        .set('Origin', WEB_ORIGIN);
      if (res.status !== 401) opened.push(`${r.method} ${r.path} → ${res.status}`);
    }
    expect(opened).toEqual([]);
    // The public ones do not treat the bearer as a session either.
    const me = await http().post(`${V1}/auth/refresh`).set(bearer(t)).set('Origin', WEB_ORIGIN);
    expect(me.status).toBe(401);
  });

  it('every POST/PUT/PATCH/DELETE route except the bot sign-in still requires Origin', async () => {
    const admin = await login(ctx, ADMIN.username, ADMIN.password);
    const mutating = liveRoutes(ctx).filter((r) =>
      ['post', 'put', 'patch', 'delete'].includes(r.method),
    );
    expect(mutating.length).toBeGreaterThan(20);
    const missing: string[] = [];
    for (const r of mutating) {
      const res = await call(admin.agent, r.method, fillPath(r.path)).set(
        'X-CSRF-Token',
        admin.csrf,
      );
      const refused = res.status === 403 && res.body?.error?.code === 'ORIGIN_NOT_ALLOWED';
      if (r.path === `${V1}/integration/auth/login`) {
        expect(refused).toBe(false);
      } else if (!refused) {
        missing.push(`${r.method} ${r.path} → ${res.status}`);
      }
    }
    expect(missing).toEqual([]);
    // A foreign Origin is refused too.
    const foreign = await admin.agent
      .post(`${V1}/auth/logout`)
      .set('Origin', 'https://evil.example')
      .set('X-CSRF-Token', admin.csrf);
    expect(foreign.status).toBe(403);
  });

  it('limits each bot to 120 calls a minute on the data routes', async () => {
    const t = await token();
    // Pre-fill the bucket instead of making 120 calls.
    const { createHash } = await import('node:crypto');
    const bot = await ctx.prisma.user.findUniqueOrThrow({ where: { username: BOT.username } });
    const digest = createHash('sha256').update(bot.id).digest('base64url').slice(0, 32);
    await ctx.redis.set(`ssrs:v1:rl:integration:bot:${digest}`, '120', 'EX', 60);
    const res = await http().get(SEARCH).set(bearer(t));
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // The refusal is audited for the bot (review S4), with no names.
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'integration.request', actorUserId: bot.id },
    });
    expect(audit.metadata).toMatchObject({
      status: 429,
      resultCount: 0,
      generationCode: 'GEN2026',
    });
  });
});
