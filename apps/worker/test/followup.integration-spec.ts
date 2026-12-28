import 'reflect-metadata';
import type { LoggerService } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import type { PrismaClient } from '@ssrs/database';
import { assertTestAppDatabaseUrl, truncateAllTables } from '@ssrs/database/testing';
import { InMemorySheetsReader } from '@ssrs/sheets/testing';
import {
  FOLLOWUP_QUEUE,
  FOLLOWUP_RELEASE_JOB,
  FOLLOWUP_SEND_JOB,
  QUEUE_PREFIX,
  followupSendJobOptions,
  type FollowupSendJobData,
} from '@ssrs/shared';
import { loadRootEnv } from '@ssrs/shared/node';
import { computeTermFailures, setTermVisibility } from '@ssrs/sync';
import { Queue, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { buildFollowupFixture, fixtureCode, type FollowupFixture } from '@ssrs/sync/testing';
import { loadWorkerEnv, type WorkerEnv } from '../src/config/env.js';
import { FollowupQueue } from '../src/followup/followup-queue.js';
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
    FOLLOWUP_POSTS_ENABLED: undefined,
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
      FOLLOWUP_POSTS_ENABLED: 'true',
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
    await prisma.$transaction((tx) => setTermVisibility(tx, fx.termId, true));
  }

  /** The release action's after-commit producer. */
  async function release(m: TestingModule): Promise<string> {
    const key = await m.get(FollowupQueue).enqueueRelease({ termId: fx.termId, trigger: 'TERM' });
    if (!key) throw new Error('Follow-up is off');
    return key;
  }

  /** One send job for student `i`, as the release job would add it. */
  async function sendJob(m: TestingModule, i: number, releaseKey = 'rel-test', attempts?: number) {
    const failures = await computeTermFailures(prisma, fx.termId);
    const data: FollowupSendJobData = {
      releaseKey,
      termId: fx.termId,
      releasedAt: new Date().toISOString(),
      studentCode: fixtureCode(i),
      failedSubjects:
        failures.students.find((s) => s.studentCode === fixtureCode(i))?.failedSubjects ?? [],
    };
    if (attempts === undefined) {
      await m.get(FollowupQueue).enqueueSends([data]);
    } else {
      await queue.add(FOLLOWUP_SEND_JOB, data, {
        ...followupSendJobOptions(releaseKey, data.studentCode),
        attempts,
      });
    }
    return `${releaseKey}.${fixtureCode(i)}`;
  }

  async function waitForJob(id: string, states: string[], timeoutMs = 15_000): Promise<Job> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const job = await queue.getJob(id);
      const state = job ? await job.getState() : 'missing';
      // Read again after the state: the first read may predate the result.
      if (job && states.includes(state)) return (await queue.getJob(id)) ?? job;
      if (Date.now() > end) throw new Error(`job ${id} still ${state}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const failedAudits = () =>
    prisma.auditLog.findMany({ where: { action: 'followup.post.failed' }, orderBy: { id: 'asc' } });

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

  it('a release fans out one post per failing ACTIVE student, with all their failed subjects', async () => {
    const m = await startWorker();
    await seed();
    const key = await release(m);
    const rel = await waitForJob(key, ['completed']);
    expect(rel.returnvalue).toBe('QUEUED_4');
    for (const i of [0, 1, 2, 3]) {
      const job = await waitForJob(`${key}.${fixtureCode(i)}`, ['completed']);
      expect(job.returnvalue).toBe('SENT');
      // Ids only in Redis: never a name.
      expect(JSON.stringify(job.data)).not.toMatch(/Learner/);
    }
    expect(fu.posts.map((p) => p.status)).toEqual([200, 200, 200, 200]);
    expect(fu.logins).toEqual([{ ok: true, status: 200 }]); // one sign-in, token reused

    const first = fu.posts.find(
      (p) => (p.body['student'] as { studentId: string }).studentId === fixtureCode(0),
    )!;
    expect(first.key).toBe(`${key}.${fixtureCode(0)}`);
    expect(first.auth).toMatch(/^Bearer fu-/);
    expect(first.body).toEqual({
      idempotencyKey: first.key,
      event: 'term.released.failures',
      releasedAt: rel.data.releasedAt,
      sentAt: expect.any(String),
      generationCode: 'GENFU',
      termNumber: 1,
      student: {
        studentId: fixtureCode(0),
        fullName: 'Learner 1',
        firstName: 'Learner',
        lastName: '1',
        gender: 'UNSPECIFIED',
        generationCode: 'GENFU',
        // The fixture has no student_terms rows.
        currentTerm: null,
        class: null,
        program: null,
      },
      failedSubjects: [
        { subjectCode: 'FU01', subjectName: 'Subject 1', finalScore: '36.00', grade: 'E' },
        { subjectCode: 'FU03', subjectName: 'Subject 3', finalScore: '36.00', grade: 'E' },
      ],
    });
    // Nothing stored in the database for a delivered release.
    expect(await prisma.auditLog.count({ where: { action: { startsWith: 'followup.' } } })).toBe(0);
  });

  it('a release with nobody failing adds no post', async () => {
    const m = await startWorker();
    await seed();
    await prisma.$transaction((tx) => setTermVisibility(tx, fx.termId, false));
    const key = await release(m);
    expect((await waitForJob(key, ['completed'])).returnvalue).toBe('QUEUED_0');
    expect(fu.posts).toEqual([]);
  });

  it('retries after their 500 on the B4 schedule, with the same idempotency key', async () => {
    const m = await startWorker();
    await seed();
    fu.script('post', [500]);
    const id = await sendJob(m, 0);
    const job = await waitForJob(id, ['delayed']);
    expect(job.attemptsMade).toBe(1);
    // First wait of the B4 schedule: about 1 minute.
    expect(job.delay).toBe(60_000);
    await job.promote();
    expect((await waitForJob(id, ['completed'])).returnvalue).toBe('SENT');
    expect(fu.posts.map((p) => [p.key, p.status])).toEqual([
      [id, 500],
      [id, 200],
    ]);
    expect(await failedAudits()).toEqual([]);
  });

  it('honours a short Retry-After on 503', async () => {
    const m = await startWorker();
    await seed();
    fu.retryAfter = '0';
    fu.script('post', [503]);
    const id = await sendJob(m, 1);
    await waitForJob(id, ['completed']);
    expect(fu.posts.map((p) => p.status)).toEqual([503, 200]);
  });

  it('signs in again exactly once after their 401, then sends', async () => {
    const m = await startWorker();
    await seed();
    await waitForJob(await sendJob(m, 0, 'rel-a'), ['completed']);
    fu.revokeTokens();
    fu.posts = [];
    fu.logins = [];
    const tokenBefore = await redis.get('ssrs:v1:followup:token');
    expect(tokenBefore).toBeTruthy();
    await waitForJob(await sendJob(m, 0, 'rel-b'), ['completed']);
    expect(fu.logins).toEqual([{ ok: true, status: 200 }]);
    expect(fu.posts.map((p) => p.status)).toEqual([401, 200]);
    expect(await redis.get('ssrs:v1:followup:token')).not.toBe(tokenBefore);
  });

  it('treats 409 as sent', async () => {
    const m = await startWorker();
    await seed();
    fu.script('post', [409]);
    const job = await waitForJob(await sendJob(m, 2), ['completed']);
    expect(job.returnvalue).toBe('SENT');
    expect(await failedAudits()).toEqual([]);
  });

  it('422 is a permanent failure: failed at once, never retried, audited once', async () => {
    const m = await startWorker();
    await seed();
    fu.script('post', [422]);
    const id = await sendJob(m, 3);
    const job = await waitForJob(id, ['failed']);
    expect(job.attemptsMade).toBe(1);
    await new Promise((res) => setTimeout(res, 300));
    expect(fu.posts).toHaveLength(1);
    const audits = await failedAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: 'SYSTEM', entityId: fx.termId });
    expect(audits[0]!.metadata).toEqual({
      termId: fx.termId,
      releaseKey: 'rel-test',
      studentCode: fixtureCode(3),
      code: 'HTTP_422',
      httpStatus: 422,
      attempts: 1,
    });
  });

  it('after the last attempt a retryable failure fails for good and is audited', async () => {
    const m = await startWorker();
    await seed();
    fu.script('post', [500]);
    // A job on its last attempt (attempts 1) behaves like the 8th attempt of a real one.
    const id = await sendJob(m, 0, 'rel-last', 1);
    await waitForJob(id, ['failed']);
    const audits = await failedAudits();
    expect(audits.map((a) => a.metadata)).toEqual([
      expect.objectContaining({ code: 'HTTP_500', httpStatus: 500, attempts: 1 }),
    ]);
  });

  it('send jobs carry 8 attempts and the custom backoff', async () => {
    const m = await startWorker();
    await seed();
    fu.script('post', [500]);
    const job = await waitForJob(await sendJob(m, 0), ['delayed']);
    expect(job.opts).toMatchObject({ attempts: 8, backoff: { type: 'followup' } });
  });

  it('re-checks at send time: a term hidden since the release is skipped (TERM_HIDDEN)', async () => {
    const m = await startWorker();
    await seed();
    // The job was computed while released; the term is hidden by the time it is sent.
    const id = await (async () => {
      const failed = await computeTermFailures(prisma, fx.termId);
      await prisma.$transaction((tx) => setTermVisibility(tx, fx.termId, false));
      await m.get(FollowupQueue).enqueueSends([
        {
          releaseKey: 'rel-hidden',
          termId: fx.termId,
          releasedAt: new Date().toISOString(),
          studentCode: fixtureCode(0),
          failedSubjects: failed.students[0]!.failedSubjects,
        },
      ]);
      return `rel-hidden.${fixtureCode(0)}`;
    })();
    expect((await waitForJob(id, ['completed'])).returnvalue).toBe('SKIPPED_TERM_HIDDEN');
    expect(fu.posts).toEqual([]);
  });

  it('re-checks at send time: one subject hidden since, only the other is sent', async () => {
    const m = await startWorker();
    await seed();
    const failed = await computeTermFailures(prisma, fx.termId);
    await prisma.courseOffering.update({
      where: { id: fx.offeringIds[0]! },
      data: { visibility: 'HIDDEN' },
    });
    await m.get(FollowupQueue).enqueueSends([
      {
        releaseKey: 'rel-one',
        termId: fx.termId,
        releasedAt: new Date().toISOString(),
        studentCode: fixtureCode(0),
        failedSubjects: failed.students[0]!.failedSubjects,
      },
    ]);
    await waitForJob(`rel-one.${fixtureCode(0)}`, ['completed']);
    expect(
      (fu.posts[0]!.body['failedSubjects'] as { subjectCode: string }[]).map((x) => x.subjectCode),
    ).toEqual(['FU03']);
  });

  it('re-checks at send time: a student withdrawn since is skipped (NOT_ACTIVE)', async () => {
    const m = await startWorker();
    await seed();
    await prisma.student.update({
      where: { id: fx.studentIds[1]! },
      data: {
        studyStatus: 'WITHDRAWN',
        studyStatusDate: new Date('2026-12-02'),
        studyStatusReason: 'Test',
      },
    });
    const id = await sendJob(m, 1);
    expect((await waitForJob(id, ['completed'])).returnvalue).toBe('SKIPPED_NOT_ACTIVE');
    expect(fu.posts).toEqual([]);
  });

  it('recomputes at send time: a corrected mark sends the fresh score, a passing one is dropped', async () => {
    const m = await startWorker();
    await seed();
    // Computed at fan-out: student 0 fails FU01 and FU03 (36.00 each).
    const id = await (async () => {
      const failed = await computeTermFailures(prisma, fx.termId);
      const subjects = failed.students.find((s) => s.studentCode === fixtureCode(0))!;
      expect(subjects.failedSubjects.map((x) => x.finalScore)).toEqual(['36.00', '36.00']);
      // Corrected before the send: FU01 now passes, FU03 is lower.
      await prisma.assessmentScore.updateMany({
        where: { enrollment: { studentId: fx.studentIds[0]!, offeringId: fx.offeringIds[0]! } },
        data: { mark: 95 },
      });
      await prisma.assessmentScore.updateMany({
        where: { enrollment: { studentId: fx.studentIds[0]!, offeringId: fx.offeringIds[2]! } },
        data: { mark: 20 },
      });
      await m.get(FollowupQueue).enqueueSends([
        {
          releaseKey: 'rel-fresh',
          termId: fx.termId,
          releasedAt: new Date().toISOString(),
          studentCode: fixtureCode(0),
          failedSubjects: subjects.failedSubjects,
        },
      ]);
      return `rel-fresh.${fixtureCode(0)}`;
    })();
    expect((await waitForJob(id, ['completed'])).returnvalue).toBe('SENT');
    const sent = fu.posts[0]!.body['failedSubjects'] as {
      subjectCode: string;
      finalScore: string;
    }[];
    expect(sent.map((x) => [x.subjectCode, x.finalScore])).toEqual([['FU03', '20.00']]);
  });

  it('recomputes at send time: nothing fails any more → not sent (NO_LONGER_FAILING)', async () => {
    const m = await startWorker();
    await seed();
    const failed = await computeTermFailures(prisma, fx.termId);
    await prisma.assessmentScore.updateMany({
      where: { enrollment: { studentId: fx.studentIds[1]! } },
      data: { mark: 95 },
    });
    await m.get(FollowupQueue).enqueueSends([
      {
        releaseKey: 'rel-pass',
        termId: fx.termId,
        releasedAt: new Date().toISOString(),
        studentCode: fixtureCode(1),
        failedSubjects: failed.students.find((s) => s.studentCode === fixtureCode(1))!
          .failedSubjects,
      },
    ]);
    const job = await waitForJob(`rel-pass.${fixtureCode(1)}`, ['completed']);
    expect(job.returnvalue).toBe('SKIPPED_NO_LONGER_FAILING');
    expect(fu.posts).toEqual([]);
  });

  it('a release job that fails its last attempt is audited once (followup.release.failed)', async () => {
    await startWorker();
    await seed();
    const missingTerm = '0193f6c2-0000-7000-8000-00000000beef';
    await queue.add(
      FOLLOWUP_RELEASE_JOB,
      {
        releaseKey: 'rel-broken',
        termId: missingTerm,
        releasedAt: new Date().toISOString(),
        trigger: 'TERM',
      },
      { jobId: 'rel-broken', attempts: 1 },
    );
    await waitForJob('rel-broken', ['failed']);
    const audits = await prisma.auditLog.findMany({
      where: { action: 'followup.release.failed' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: 'SYSTEM', entityId: missingTerm });
    expect(audits[0]!.metadata).toEqual({
      termId: missingTerm,
      releaseKey: 'rel-broken',
      trigger: 'TERM',
      attempts: 1,
    });
  });

  it('skips a post whose student no longer exists (STUDENT_DELETED)', async () => {
    const m = await startWorker();
    await seed();
    await m.get(FollowupQueue).enqueueSends([
      {
        releaseKey: 'rel-gone',
        termId: fx.termId,
        releasedAt: new Date().toISOString(),
        studentCode: 'FUP-9999',
        failedSubjects: [
          { subjectCode: 'FU01', subjectName: 'Subject 1', finalScore: '36.00', grade: 'E' },
        ],
      },
    ]);
    const job = await waitForJob('rel-gone.FUP-9999', ['completed']);
    expect(job.returnvalue).toBe('SKIPPED_STUDENT_DELETED');
    expect(fu.posts).toEqual([]);
  });

  it('"release after sync" deps enqueue a release job', async () => {
    const m = await startWorker();
    await seed();
    const deps = m.get(FollowupQueue).syncDeps!;
    expect(deps.enabled).toBe(true);
    await deps.enqueueRelease({ termId: fx.termId, trigger: 'AFTER_SYNC' });
    const deadline = Date.now() + 15_000;
    while (fu.posts.length < 4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fu.posts).toHaveLength(4);
  });

  it('is off by default, when a variable is missing, or the URL is http in production', async () => {
    const missing = followupEnv({ FOLLOWUP_PASSWORD: '' });
    expect(missing.followup).toEqual({ enabled: false, reason: 'FOLLOWUP_PASSWORD not set' });
    const notSwitchedOn = followupEnv({ FOLLOWUP_POSTS_ENABLED: '' });
    expect(notSwitchedOn.followup).toEqual({
      enabled: false,
      reason: 'FOLLOWUP_POSTS_ENABLED is not true',
    });
    const prod = loadWorkerEnv({
      ...baseEnv(),
      NODE_ENV: 'production',
      FOLLOWUP_FILES_STORAGE: '', // a developer's .env may say local, which production refuses
      FOLLOWUP_POSTS_ENABLED: 'true',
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
    expect(await m.get(FollowupQueue).enqueueRelease({ termId: 'x', trigger: 'TERM' })).toBeNull();
    expect(
      logLines.slice(before).filter((l) => l.includes('Follow-up posts are off')),
    ).toHaveLength(1);
    // Nothing consumes the queue when off.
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
