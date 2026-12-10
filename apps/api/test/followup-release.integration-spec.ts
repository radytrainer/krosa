import { FOLLOWUP_QUEUE, QUEUE_PREFIX } from '@ssrs/shared';
import { buildFollowupFixture, type FollowupFixture } from '@ssrs/sync/testing';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { testAdminPassword } from './support/credentials.js';
import {
  api,
  createTestApp,
  login,
  resetState,
  seedUser,
  type TestContext,
} from './support/test-app.js';

/**
 * Follow-up Part B in the API's release paths (decisions.md FU15–FU17): the term button and the
 * per-sheet release queue posts in the release transaction and enqueue them after commit; a hide
 * queues nothing; with the feature off nothing is written. The API never calls Follow-up itself,
 * so the URL below is never contacted.
 */
const ADMIN = { username: 'admin', password: testAdminPassword() };
const V1 = '/api/v1/admin';
const ON = {
  FOLLOWUP_BASE_URL: 'http://127.0.0.1:9',
  FOLLOWUP_USERNAME: 'ssrs-test',
  FOLLOWUP_PASSWORD: 'fu-TEST-not-a-real-password-7731',
};

// Every third of the first ten students fails one subject: students 0, 1, 2.
const fails = (i: number, j: number) => i < 3 && j === i % 3;

async function seed(ctx: TestContext) {
  await resetState(ctx);
  const adminId = (await seedUser(ctx, { ...ADMIN, role: 'ADMIN' })).id;
  const admin = api(await login(ctx, ADMIN.username, ADMIN.password));
  const fx = await buildFollowupFixture(ctx.prisma, { students: 10, subjects: 3, fails });
  return { admin, adminId, fx };
}

describe('Follow-up posts on release (feature on)', () => {
  let ctx: TestContext;
  let redis: Redis;
  let queue: Queue;
  let admin: ReturnType<typeof api>;
  let adminId: string;
  let fx: FollowupFixture;

  beforeAll(async () => {
    ctx = await createTestApp({ env: ON });
    redis = new Redis(ctx.env.REDIS_URL, { maxRetriesPerRequest: null });
    queue = new Queue(FOLLOWUP_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });
  });
  afterAll(async () => {
    await queue.close();
    await redis.quit();
    await ctx.close();
  });
  beforeEach(async () => {
    ({ admin, adminId, fx } = await seed(ctx));
    await queue.obliterate({ force: true });
  });

  it('the term button queues the failing students on every release, never on hide', async () => {
    await admin.post(`${V1}/terms/${fx.termId}/release`, { visible: true }).expect(200);
    const first = await ctx.prisma.followupRelease.findFirstOrThrow({ include: { posts: true } });
    expect(first).toMatchObject({ trigger: 'TERM', requestedById: adminId, queuedCount: 3 });
    expect(first.posts).toHaveLength(3);
    // Enqueued after commit: one job per post, the job id is the post id.
    for (const p of first.posts) expect(await queue.getJob(p.id)).toBeTruthy();
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'followup.release.queued' },
    });
    expect(audit).toMatchObject({ actorUserId: adminId, entityId: fx.termId });
    expect(audit.metadata).toMatchObject({ trigger: 'TERM', queued: 3, termNumber: 1 });

    // Already released: posts again (FU15).
    await admin.post(`${V1}/terms/${fx.termId}/release`, { visible: true }).expect(200);
    // Hide: nothing.
    await admin.post(`${V1}/terms/${fx.termId}/release`, { visible: false }).expect(200);
    expect(await ctx.prisma.followupRelease.count()).toBe(2);
    expect(await ctx.prisma.followupPost.count()).toBe(6);
  });

  it('the per-sheet release queues once per term, with the source in the audit', async () => {
    const source = await ctx.prisma.googleSheetSource.create({
      data: {
        generationId: fx.generationId,
        termId: fx.termId,
        spreadsheetId: '1FuTestSheetAbcdefghijklmnopqrstuvwxyz0123',
        label: 'Term 1',
        createdById: adminId,
        status: 'ACTIVE',
      },
    });
    await admin.post(`${V1}/sources/release`, { sourceIds: [source.id], visible: true }).expect(200);
    const rel = await ctx.prisma.followupRelease.findFirstOrThrow();
    expect(rel).toMatchObject({ trigger: 'SOURCE', queuedCount: 3 });
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'followup.release.queued' },
    });
    expect(audit.metadata).toMatchObject({ trigger: 'SOURCE', sourceId: source.id });
    await admin.post(`${V1}/sources/release`, { sourceIds: [source.id], visible: false }).expect(200);
    expect(await ctx.prisma.followupRelease.count()).toBe(1);
  });

  it('a generation code change moves every student of it for incremental syncs (S2)', async () => {
    const before = new Date((await ctx.prisma.$queryRaw<{ now: Date }[]>`SELECT now() AS now`)[0]!.now);
    const old = await ctx.prisma.student.findMany({ select: { profileUpdatedAt: true } });
    expect(old.every((s) => s.profileUpdatedAt < before)).toBe(true);
    await admin.patch(`${V1}/generations/${fx.generationId}/code`, { code: 'GENFU2' }).expect(200);
    const moved = await ctx.prisma.student.findMany({
      where: { generationId: fx.generationId, profileUpdatedAt: { gt: before } },
    });
    expect(moved).toHaveLength(10);
  });
});

describe('Follow-up posts on release (feature off)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp({ env: { ...ON, FOLLOWUP_PASSWORD: '' } });
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('a release writes nothing and still succeeds', async () => {
    expect(ctx.env.followup).toEqual({ enabled: false, reason: 'FOLLOWUP_PASSWORD not set' });
    expect(JSON.stringify(ctx.env)).not.toContain(ON.FOLLOWUP_PASSWORD);
    const { admin, fx } = await seed(ctx);
    await admin.post(`${V1}/terms/${fx.termId}/release`, { visible: true }).expect(200);
    expect(await ctx.prisma.followupRelease.count()).toBe(0);
    expect(await ctx.prisma.auditLog.count({ where: { action: { startsWith: 'followup.' } } })).toBe(
      0,
    );
  });

  it('the API env never keeps the password, even when on', async () => {
    const on = await createTestApp({ env: ON });
    try {
      expect(on.env.followup.enabled).toBe(true);
      expect(JSON.stringify(on.env)).not.toContain(ON.FOLLOWUP_PASSWORD);
      expect('FOLLOWUP_PASSWORD' in on.env).toBe(false);
    } finally {
      await on.close();
    }
  });
});
