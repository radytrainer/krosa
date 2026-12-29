import { FOLLOWUP_QUEUE, QUEUE_PREFIX } from '@ssrs/shared';
import { buildFollowupFixture, type FollowupFixture } from '@ssrs/sync/testing';
import { Queue } from 'bullmq';
import { vi } from 'vitest';
import { FollowupService } from '../src/followup/followup.service.js';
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
 * Follow-up Part B in the API's release paths: after the release commits, the term button and the
 * per-sheet release add one `followup.release` job per term; a hide adds nothing; an enqueue
 * failure never fails the release; with the feature off nothing happens. Nothing is stored in
 * the database. The API never calls Follow-up itself, so the URL below is never contacted.
 */
const ADMIN = { username: 'admin', password: testAdminPassword() };
const V1 = '/api/v1/admin';
const ON = {
  FOLLOWUP_POSTS_ENABLED: 'true',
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

  const releaseJobs = async () =>
    (await queue.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed'])).filter(
      (j) => j.name === 'followup.release',
    );

  it('the term button enqueues after commit on every release, never on hide', async () => {
    const service = ctx.app.get(FollowupService);
    const internal = service as unknown as { queue: Queue };
    const visibleAtAdd: number[] = [];
    const add = vi.spyOn(internal.queue, 'add');
    add.mockImplementation(async function (this: Queue, ...args) {
      // Another connection: the release must already be committed.
      visibleAtAdd.push(
        await ctx.prisma.courseOffering.count({
          where: { termId: fx.termId, visibility: 'VISIBLE' },
        }),
      );
      add.mockRestore();
      return internal.queue.add(...args);
    });
    await admin.post(`${V1}/terms/${fx.termId}/release`, { visible: true }).expect(200);
    expect(visibleAtAdd).toEqual([3]);
    const [first] = await releaseJobs();
    expect(first!.data).toEqual({
      releaseKey: first!.id,
      termId: fx.termId,
      releasedAt: expect.any(String),
      trigger: 'TERM',
    });
    expect(first!.opts).toMatchObject({ attempts: 3 });

    // Already released: queued again with a new key.
    await admin.post(`${V1}/terms/${fx.termId}/release`, { visible: true }).expect(200);
    // Hide: nothing.
    await admin.post(`${V1}/terms/${fx.termId}/release`, { visible: false }).expect(200);
    const jobs = await releaseJobs();
    expect(jobs).toHaveLength(2);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(2);
    // Nothing stored for Follow-up.
    expect(
      await ctx.prisma.auditLog.count({ where: { action: { startsWith: 'followup.' } } }),
    ).toBe(0);
  });

  it('the per-sheet release enqueues once per term', async () => {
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
    await admin
      .post(`${V1}/sources/release`, { sourceIds: [source.id], visible: true })
      .expect(200);
    const jobs = await releaseJobs();
    expect(jobs.map((j) => [j.data.termId, j.data.trigger])).toEqual([[fx.termId, 'SOURCE']]);
    await admin
      .post(`${V1}/sources/release`, { sourceIds: [source.id], visible: false })
      .expect(200);
    expect(await releaseJobs()).toHaveLength(1);
  });

  it('an enqueue failure never fails the release; one not_queued audit entry', async () => {
    const internal = ctx.app.get(FollowupService) as unknown as { queue: Queue };
    const add = vi.spyOn(internal.queue, 'add').mockRejectedValueOnce(new Error('redis down'));
    try {
      await admin.post(`${V1}/terms/${fx.termId}/release`, { visible: true }).expect(200);
    } finally {
      add.mockRestore();
    }
    expect(
      await ctx.prisma.courseOffering.count({
        where: { termId: fx.termId, visibility: 'VISIBLE' },
      }),
    ).toBe(3);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'followup.release.not_queued' },
    });
    expect(audit).toMatchObject({ actorUserId: adminId, entityId: fx.termId });
    expect(audit.metadata).toEqual({ termId: fx.termId, trigger: 'TERM' });
    expect(await releaseJobs()).toHaveLength(0);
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

  it('a release enqueues nothing, writes nothing and still succeeds', async () => {
    expect(ctx.env.followup).toEqual({ enabled: false, reason: 'FOLLOWUP_PASSWORD not set' });
    expect(JSON.stringify(ctx.env)).not.toContain(ON.FOLLOWUP_PASSWORD);
    const { admin, fx } = await seed(ctx);
    await admin.post(`${V1}/terms/${fx.termId}/release`, { visible: true }).expect(200);
    expect(
      await ctx.prisma.auditLog.count({ where: { action: { startsWith: 'followup.' } } }),
    ).toBe(0);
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
