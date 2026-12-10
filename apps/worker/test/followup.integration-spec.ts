import 'reflect-metadata';
import type { LoggerService } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import type { FollowupPostStatus, PrismaClient } from '@ssrs/database';
import { assertTestAppDatabaseUrl, truncateAllTables } from '@ssrs/database/testing';
import { InMemorySheetsReader } from '@ssrs/sheets/testing';
import { FOLLOWUP_QUEUE, QUEUE_PREFIX } from '@ssrs/shared';
import { loadRootEnv } from '@ssrs/shared/node';
import { queueFollowupFailures, setTermVisibility } from '@ssrs/sync';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { buildFollowupFixture, fixtureCode, type FollowupFixture } from '@ssrs/sync/testing';
import { loadWorkerEnv, type WorkerEnv } from '../src/config/env.js';
import { FollowupQueue } from '../src/followup/followup-queue.js';
import { FollowupProcessor } from '../src/followup/followup.processor.js';
import { PrismaService } from '../src/infra/prisma.service.js';
import { SHEETS_READER } from '../src/sync/sync.processor.js';
import { WorkerModule } from '../src/worker.module.js';
import { FakeFollowup } from './support/fake-followup.js';

// Fake credentials only. Checked against every captured log line.
const USERNAME = 'ssrs-test';
const PASSWORD = 'fu-TEST-not-a-real-password-7731';

const logLines: string[] = [];
const captureLogger: LoggerService = {
  log: (...args: unknown[]) => void logLines.push(JSON.stringify(args)),
  error: (...args: unknown[]) => void logLines.push(JSON.stringify(args)),
  warn: (...args: unknown[]) => void logLines.push(JSON.stringify(args)),
  debug: (...args: unknown[]) => void logLines.push(JSON.stringify(args)),
  verbose: (...args: unknown[]) => void logLines.push(JSON.stringify(args)),
  fatal: (...args: unknown[]) => void logLines.push(JSON.stringify(args)),
};

function baseEnv(): Record<string, string | undefined> {
  loadRootEnv();
  const redis = process.env['TEST_REDIS_URL'];
  if (!redis || new URL(redis).pathname !== '/15') {
    throw new Error('TEST_REDIS_URL (database 15) must be set');
  }
  return {
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: assertTestAppDatabaseUrl(),
    REDIS_URL: redis,
    TELEGRAM_BOT_TOKEN: undefined,
    TELEGRAM_BOT_USERNAME: undefined,
    FOLLOWUP_BASE_URL: undefined,
    FOLLOWUP_USERNAME: undefined,
    FOLLOWUP_PASSWORD: undefined,
  };
}

/**
 * Students 0–3 fail (student 0 in two subjects); student 4 (withdrawn) and 5 (dropped out) fail
 * too but are never posted; everyone else passes.
 */
const fails = (i: number, j: number) =>
  (i === 0 && (j === 0 || j === 2)) || (i <= 5 && i > 0 && j === 1);

describe('Follow-up worker (integration)', () => {
  let fu: FakeFollowup;
  let redis: Redis;
  let queue: Queue;
  let prisma: PrismaClient;
  let fx: FollowupFixture;
  const modules: TestingModule[] = [];

  const followupEnv = (overrides: Record<string, string | undefined> = {}): WorkerEnv =>
    loadWorkerEnv({
      ...baseEnv(),
      FOLLOWUP_BASE_URL: fu.baseUrl,
      FOLLOWUP_USERNAME: USERNAME,
      FOLLOWUP_PASSWORD: PASSWORD,
      ...overrides,
    });

  async function startWorker(env: WorkerEnv = followupEnv()) {
    const m = await Test.createTestingModule({ imports: [WorkerModule.forRoot(env)] })
      .overrideProvider(SHEETS_READER)
      .useValue(new InMemorySheetsReader())
      .compile();
    m.useLogger(captureLogger);
    await m.init();
    modules.push(m);
    prisma = m.get(PrismaService).client;
    return m;
  }

  async function seed() {
    await truncateAllTables(prisma);
    fx = await buildFollowupFixture(prisma, { students: 10, subjects: 3, fails });
    const status = { studyStatusDate: new Date('2026-12-01'), studyStatusReason: 'Test' };
    await prisma.student.update({
      where: { id: fx.studentIds[4]! },
      data: { studyStatus: 'WITHDRAWN', ...status },
    });
    await prisma.student.update({
      where: { id: fx.studentIds[5]! },
      data: { studyStatus: 'DROPPED_OUT', ...status },
    });
  }

  /** The term button's transaction, then the enqueue after commit. */
  async function release(m: TestingModule) {
    const result = await prisma.$transaction(async (tx) => {
      await setTermVisibility(tx, fx.termId, true);
      return queueFollowupFailures(tx, {
        termId: fx.termId,
        trigger: 'TERM',
        actorUserId: fx.adminId,
        enabled: true,
      });
    });
    await m.get(FollowupQueue).enqueue(result!.postIds);
    return result!;
  }

  async function waitForPosts(
    releaseId: string,
    statuses: FollowupPostStatus[],
    timeoutMs = 15_000,
  ) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const rows = await prisma.followupPost.findMany({
        where: { releaseId },
        orderBy: { studentCode: 'asc' },
      });
      if (rows.length > 0 && rows.every((r) => statuses.includes(r.status))) return rows;
      if (Date.now() > end) throw new Error(`posts still ${rows.map((r) => r.status).join(',')}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async function waitForRelease(releaseId: string, timeoutMs = 15_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const rel = await prisma.followupRelease.findUniqueOrThrow({ where: { id: releaseId } });
      if (rel.completedAt) return rel;
      if (Date.now() > end) throw new Error('release not completed');
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  beforeAll(async () => {
    fu = await FakeFollowup.start({ username: USERNAME, password: PASSWORD });
    redis = new Redis(baseEnv()['REDIS_URL']!, { maxRetriesPerRequest: null });
    queue = new Queue(FOLLOWUP_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });
  });

  beforeEach(async () => {
    await redis.flushdb();
    fu.reset();
  });

  afterEach(async () => {
    while (modules.length) await modules.pop()!.close();
  });

  afterAll(async () => {
    await queue.close();
    await redis.quit();
    await fu.close();
  });

  it('a release posts exactly the failing ACTIVE students with all their failed subjects', async () => {
    const m = await startWorker();
    await seed();
    const r = await release(m);
    expect(r.queued).toBe(4);
    const rows = await waitForPosts(r.releaseId, ['SENT']);
    expect(rows.map((p) => p.studentCode)).toEqual([0, 1, 2, 3].map(fixtureCode));
    expect(rows.every((p) => p.attempts === 1 && p.lastHttpStatus === 200 && p.sentAt)).toBe(true);

    expect(fu.logins).toEqual([{ ok: true, status: 200 }]); // one sign-in, token reused
    const bodies = fu.posts
      .map((p) => p.body)
      .toSorted((a, b) =>
        String((a['student'] as { studentId: string }).studentId).localeCompare(
          String((b['student'] as { studentId: string }).studentId),
        ),
      );
    expect(bodies.map((b) => (b['student'] as { studentId: string }).studentId)).toEqual(
      [0, 1, 2, 3].map(fixtureCode),
    );
    const first = fu.posts.find(
      (p) => (p.body['student'] as { studentId: string }).studentId === fixtureCode(0),
    )!;
    expect(first.key).toBe(`${r.releaseId}.${fixtureCode(0)}`);
    expect(first.auth).toMatch(/^Bearer fu-/);
    expect(first.body).toMatchObject({
      idempotencyKey: first.key,
      event: 'term.released.failures',
      generationCode: 'GENFU',
      termNumber: 1,
      student: {
        studentId: fixtureCode(0),
        fullName: 'Learner 1',
        firstName: 'Learner',
        lastName: '1',
        gender: 'UNSPECIFIED',
        generationCode: 'GENFU',
        currentTerm: { number: 1 },
        class: null,
        program: null,
      },
      failedSubjects: [
        { subjectCode: 'FU01', subjectName: 'Subject 1', finalScore: '36.00', grade: 'E' },
        { subjectCode: 'FU03', subjectName: 'Subject 3', finalScore: '36.00', grade: 'E' },
      ],
    });
    expect(typeof first.body['releasedAt']).toBe('string');
    expect(typeof first.body['sentAt']).toBe('string');

    const rel = await waitForRelease(r.releaseId);
    expect(rel).toMatchObject({ sentCount: 4, failedCount: 0, deadCount: 0, skippedCount: 0 });
    expect(rel.completedAt).not.toBeNull();
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'followup.release.delivered' },
    });
    expect(audit.metadata).toEqual({
      releaseId: r.releaseId,
      termId: fx.termId,
      sent: 4,
      failed: 0,
      dead: 0,
      skipped: 0,
    });
  });

  it('retries after their 500, with the same idempotency key', async () => {
    const m = await startWorker();
    await seed();
    fu.script('post', [500]);
    const r = await release(m);
    // One post got 500: back to PENDING, attempt 1, delayed by the B4 schedule (1 minute).
    await fu.waitFor(() => fu.posts.length >= 4);
    const failed = fu.posts.find((p) => p.status === 500)!;
    const postId = (
      await prisma.followupPost.findUniqueOrThrow({ where: { idempotencyKey: failed.key! } })
    ).id;
    const end = Date.now() + 10_000;
    let job = await queue.getJob(postId);
    while ((await job?.getState()) !== 'delayed' && Date.now() < end) {
      await new Promise((res) => setTimeout(res, 50));
      job = await queue.getJob(postId);
    }
    expect(await job!.getState()).toBe('delayed');
    expect(await prisma.followupPost.findUniqueOrThrow({ where: { id: postId } })).toMatchObject({
      status: 'PENDING',
      attempts: 1,
      lastErrorCode: 'HTTP_500',
      lastHttpStatus: 500,
    });
    await job!.promote();
    const rows = await waitForPosts(r.releaseId, ['SENT']);
    expect(rows.find((p) => p.id === postId)!.attempts).toBe(2);
    expect(fu.posts.filter((p) => p.key === failed.key).map((p) => p.status)).toEqual([500, 200]);
    await waitForRelease(r.releaseId);
  });

  it('honours a short Retry-After on 503', async () => {
    const m = await startWorker();
    await seed();
    fu.retryAfter = '0';
    fu.script('post', [503]);
    const r = await release(m);
    await waitForPosts(r.releaseId, ['SENT']);
    expect(fu.posts.filter((p) => p.status === 503)).toHaveLength(1);
    await waitForRelease(r.releaseId);
  });

  it('signs in again exactly once after their 401, then sends', async () => {
    const m = await startWorker();
    await seed();
    // A token is cached, then they forget it.
    const r1 = await release(m);
    await waitForPosts(r1.releaseId, ['SENT']);
    await waitForRelease(r1.releaseId);
    fu.revokeTokens();
    fu.posts = [];
    fu.logins = [];
    const tokenBefore = await redis.get('ssrs:v1:followup:token');
    expect(tokenBefore).toBeTruthy();

    // One post only, so exactly one 401 and one re-login.
    const snapshot = (
      await prisma.followupPost.findFirstOrThrow({ where: { studentCode: fixtureCode(0) } })
    ).failedSubjects as object[];
    await prisma.followupPost.deleteMany({});
    const one = await prisma.$transaction(async (tx) =>
      tx.followupPost.create({
        data: {
          releaseId: r1.releaseId,
          studentCode: fixtureCode(0),
          idempotencyKey: `${r1.releaseId}.${fixtureCode(0)}.again`,
          failedSubjects: snapshot,
        },
      }),
    );
    await m.get(FollowupQueue).enqueue([one.id]);
    await waitForPosts(r1.releaseId, ['SENT']);
    expect(fu.logins).toEqual([{ ok: true, status: 200 }]);
    expect(fu.posts.map((p) => p.status)).toEqual([401, 200]);
    expect(await redis.get('ssrs:v1:followup:token')).not.toBe(tokenBefore);
  });

  it('treats 409 as sent', async () => {
    const m = await startWorker();
    await seed();
    fu.script('post', [409, 409, 409, 409]);
    const r = await release(m);
    const rows = await waitForPosts(r.releaseId, ['SENT']);
    expect(rows.every((p) => p.lastHttpStatus === 409)).toBe(true);
    expect(await waitForRelease(r.releaseId)).toMatchObject({ sentCount: 4 });
  });

  it('422 is a permanent failure: FAILED, never retried', async () => {
    const m = await startWorker();
    await seed();
    fu.script('post', [422, 422, 422, 422]);
    const r = await release(m);
    const rows = await waitForPosts(r.releaseId, ['FAILED']);
    expect(rows.every((p) => p.lastErrorCode === 'HTTP_422' && p.attempts === 1)).toBe(true);
    await new Promise((res) => setTimeout(res, 500));
    expect(fu.posts).toHaveLength(4);
    expect(await waitForRelease(r.releaseId)).toMatchObject({ sentCount: 0, failedCount: 4 });
  });

  it('dead-letters a post after its 8th attempt', async () => {
    const m = await startWorker();
    await seed();
    const r = await prisma.$transaction(async (tx) => {
      await setTermVisibility(tx, fx.termId, true);
      return queueFollowupFailures(tx, {
        termId: fx.termId,
        trigger: 'TERM',
        actorUserId: fx.adminId,
        enabled: true,
      });
    });
    await prisma.followupPost.updateMany({
      where: { releaseId: r!.releaseId },
      data: { attempts: 7 },
    });
    fu.script('post', [500, 500, 500, 500]);
    await m.get(FollowupQueue).enqueue(r!.postIds);
    const rows = await waitForPosts(r!.releaseId, ['DEAD']);
    expect(rows.every((p) => p.attempts === 8 && p.lastErrorCode === 'HTTP_500')).toBe(true);
    expect(await waitForRelease(r!.releaseId)).toMatchObject({ deadCount: 4 });
  });

  async function queueOnly() {
    const r = await prisma.$transaction(async (tx) => {
      await setTermVisibility(tx, fx.termId, true);
      return queueFollowupFailures(tx, {
        termId: fx.termId,
        trigger: 'TERM',
        actorUserId: fx.adminId,
        enabled: true,
      });
    });
    return r!;
  }

  it('re-checks at send time: a term hidden since the release is SKIPPED TERM_HIDDEN', async () => {
    const m = await startWorker();
    await seed();
    const r = await queueOnly();
    await prisma.$transaction((tx) => setTermVisibility(tx, fx.termId, false));
    await m.get(FollowupQueue).enqueue(r.postIds);
    const rows = await waitForPosts(r.releaseId, ['SKIPPED']);
    expect(rows.every((p) => p.lastErrorCode === 'TERM_HIDDEN')).toBe(true);
    expect(fu.posts).toHaveLength(0);
    await waitForRelease(r.releaseId);
  });

  it('re-checks at send time: one subject hidden since, only the other is sent', async () => {
    const m = await startWorker();
    await seed();
    const r = await queueOnly();
    // Student 0 failed subjects 1 and 3; subject 1 is hidden again.
    await prisma.courseOffering.update({
      where: { id: fx.offeringIds[0]! },
      data: { visibility: 'HIDDEN' },
    });
    await m.get(FollowupQueue).enqueue(r.postIds);
    await waitForPosts(r.releaseId, ['SENT', 'SKIPPED']);
    const zero = fu.posts.find(
      (p) => (p.body['student'] as { studentId: string }).studentId === fixtureCode(0),
    )!;
    expect((zero.body['failedSubjects'] as { subjectCode: string }[]).map((x) => x.subjectCode)).toEqual(['FU03']);
    await waitForRelease(r.releaseId);
  });

  it('re-checks at send time: a student withdrawn since is SKIPPED NOT_ACTIVE', async () => {
    const m = await startWorker();
    await seed();
    const r = await queueOnly();
    await prisma.student.update({
      where: { id: fx.studentIds[0]! },
      data: {
        studyStatus: 'WITHDRAWN',
        studyStatusDate: new Date('2026-12-02'),
        studyStatusReason: 'Test',
      },
    });
    await m.get(FollowupQueue).enqueue(r.postIds);
    await waitForPosts(r.releaseId, ['SENT', 'SKIPPED']);
    const row = await prisma.followupPost.findFirstOrThrow({
      where: { releaseId: r.releaseId, studentCode: fixtureCode(0) },
    });
    expect(row).toMatchObject({ status: 'SKIPPED', lastErrorCode: 'NOT_ACTIVE' });
    expect(await waitForRelease(r.releaseId)).toMatchObject({ skippedCount: 1, sentCount: 3 });
  });

  it('skips a post whose student no longer exists', async () => {
    const m = await startWorker();
    await seed();
    const r = await prisma.$transaction(async (tx) => {
      await setTermVisibility(tx, fx.termId, true);
      return queueFollowupFailures(tx, {
        termId: fx.termId,
        trigger: 'TERM',
        actorUserId: fx.adminId,
        enabled: true,
      });
    });
    await prisma.followupPost.updateMany({
      where: { releaseId: r!.releaseId },
      data: { studentCode: 'FUP-GONE' },
    });
    await m.get(FollowupQueue).enqueue(r!.postIds.slice(0, 1));
    await prisma.followupPost.deleteMany({ where: { id: { in: r!.postIds.slice(1) } } });
    const rows = await waitForPosts(r!.releaseId, ['SKIPPED']);
    expect(rows[0]!.lastErrorCode).toBe('STUDENT_DELETED');
    expect(fu.posts).toHaveLength(0);
    expect(await waitForRelease(r!.releaseId)).toMatchObject({ skippedCount: 1 });
  });

  it('the sweep resends a post left SENDING and re-queues an orphan PENDING one', async () => {
    const m = await startWorker();
    await seed();
    const r = await prisma.$transaction(async (tx) => {
      await setTermVisibility(tx, fx.termId, true);
      return queueFollowupFailures(tx, {
        termId: fx.termId,
        trigger: 'TERM',
        actorUserId: fx.adminId,
        enabled: true,
      });
    });
    const old = new Date(Date.now() - 10 * 60_000);
    await prisma.followupPost.updateMany({
      where: { releaseId: r!.releaseId },
      data: { createdAt: old },
    });
    await prisma.followupPost.update({
      where: { id: r!.postIds[0]! },
      data: { status: 'SENDING' },
    });
    const swept = await m.get(FollowupProcessor).sweep();
    expect(swept).toEqual({ resent: 1, requeued: 3 });
    await waitForPosts(r!.releaseId, ['SENT']);
    await waitForRelease(r!.releaseId);
  });

  it('is off when a variable is missing, or the URL is http in production', async () => {
    const missing = followupEnv({ FOLLOWUP_PASSWORD: '' });
    expect(missing.followup).toEqual({ enabled: false, reason: 'FOLLOWUP_PASSWORD not set' });
    const prod = loadWorkerEnv({
      ...baseEnv(),
      NODE_ENV: 'production',
      FOLLOWUP_BASE_URL: 'http://followup.example.org',
      FOLLOWUP_USERNAME: USERNAME,
      FOLLOWUP_PASSWORD: PASSWORD,
    });
    expect(prod.followup.enabled).toBe(false);
    expect(prod.followup.reason).toBe(
      'FOLLOWUP_BASE_URL must be https outside development and test',
    );

    const before = logLines.length;
    const m = await startWorker(missing);
    expect(m.get(FollowupQueue).enabled).toBe(false);
    expect(m.get(FollowupQueue).queue).toBeUndefined();
    expect(
      logLines.slice(before).filter((l) => l.includes('Follow-up posts are off')),
    ).toHaveLength(1);
    // Nothing consumes the queue when off.
    await seed();
    expect(await queue.getWorkers()).toHaveLength(0);
  });

  // Runs last: every log line captured by the tests above.
  it('never logs the password, their token or a student name', () => {
    expect(logLines.length).toBeGreaterThan(0);
    const all = logLines.join('\n');
    expect(all).not.toContain(PASSWORD);
    expect(all).not.toMatch(/fu-[0-9a-f]{8}-/);
    expect(all).not.toMatch(/Learner/);
  });
});
