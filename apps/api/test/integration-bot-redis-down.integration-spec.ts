import request from 'supertest';
import { testPassword } from './support/credentials.js';
import { createTestApp, resetState, seedUser, type TestContext } from './support/test-app.js';

/**
 * Bot sign-in fails closed when Redis cannot answer (no rate limit, no lockout → no password
 * check, no token), while the bot's read routes keep working (their per-bot limit fails open).
 * Redis is made unreachable by closing this test app's own connection; the shared Redis server
 * is not touched. Invented accounts only.
 */
const V1 = '/api/v1/integration';
const BOT = { username: 'followup', password: testPassword('followup-bot') };

describe('Follow-up bot with Redis unavailable', () => {
  let ctx: TestContext;
  let token: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    await resetState(ctx);
    await seedUser(ctx, { ...BOT, role: 'BOT' });
    // GEN2026 with one student, for the read route.
    await seedUser(ctx, { username: 'GEN26-0001', password: testPassword('s1'), role: 'STUDENT' });
    const res = await request(ctx.app.getHttpServer())
      .post(`${V1}/auth/login`)
      .send(BOT)
      .expect(200);
    token = (res.body as { token: string }).token;
    // From here on every Redis command fails at once (offline queue disabled).
    ctx.redis.disconnect();
  });
  afterAll(async () => {
    await ctx.close().catch(() => undefined);
  });

  it('refuses the bot sign-in with 503 + Retry-After, audited without the username', async () => {
    const before = await ctx.prisma.integrationToken.count();
    const res = await request(ctx.app.getHttpServer()).post(`${V1}/auth/login`).send(BOT);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(Number(res.headers['retry-after'])).toBe(30);
    expect(res.body.token).toBeUndefined();
    expect(await ctx.prisma.integrationToken.count()).toBe(before);

    const audits = await ctx.prisma.auditLog.findMany({ where: { action: 'bot.login.failure' } });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toEqual({ reason: 'RATE_LIMIT_UNAVAILABLE' });
    expect(audits[0]!.actorUserId).toBeNull();
    expect(JSON.stringify(audits)).not.toContain(BOT.username);

    // A wrong password gets the same 503: nothing is checked.
    const wrong = await request(ctx.app.getHttpServer())
      .post(`${V1}/auth/login`)
      .send({ username: BOT.username, password: testPassword('wrong') });
    expect(wrong.status).toBe(503);
  });

  it('keeps answering the read routes with a valid token', async () => {
    const res = await request(ctx.app.getHttpServer())
      .get(`${V1}/generations/GEN2026/students?q=GEN26`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.students.map((s: { studentId: string }) => s.studentId)).toEqual([
      'GEN26-0001',
    ]);
    await request(ctx.app.getHttpServer())
      .get(`${V1}/students/GEN26-0001/sync`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
  });
});
