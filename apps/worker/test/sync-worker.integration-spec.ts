import 'reflect-metadata';
import { Test, type TestingModule } from '@nestjs/testing';
import { applyTermDefaults, type PrismaClient, type SyncStatus } from '@ssrs/database';
import { assertTestAppDatabaseUrl, truncateAllTables } from '@ssrs/database/testing';
import {
  InMemorySheetsReader,
  TERM_FIXTURE_SPREADSHEET_ID,
  termWorkbookFixture,
} from '@ssrs/sheets/testing';
import { confirmAllTabs } from '@ssrs/sync/testing';
import { QUEUE_PREFIX, SYNC_QUEUE, SYNC_SOURCE_JOB, syncJobQueueOptions } from '@ssrs/shared';
import { loadRootEnv } from '@ssrs/shared/node';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { loadWorkerEnv } from '../src/config/env.js';
import { PrismaService } from '../src/infra/prisma.service.js';
import { SHEETS_READER, SWEEP_GRACE_MS, SyncProcessor } from '../src/sync/sync.processor.js';
import { WorkerModule } from '../src/worker.module.js';

const TERMINAL: SyncStatus[] = ['SUCCEEDED', 'SUCCEEDED_WITH_ERRORS', 'FAILED', 'CANCELLED'];

function testEnv() {
  loadRootEnv();
  // The worker under test connects as the restricted role, like production.
  const db = assertTestAppDatabaseUrl();
  const redis = process.env['TEST_REDIS_URL'];
  if (!redis || new URL(redis).pathname !== '/15') {
    throw new Error('TEST_REDIS_URL (database 15) must be set');
  }
  return loadWorkerEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: db,
    REDIS_URL: redis,
    // Never reach Telegram from these tests, whatever the root .env says.
    TELEGRAM_BOT_TOKEN: undefined,
  });
}

describe('Sync worker (integration)', () => {
  const env = testEnv();
  let redis: Redis;
  let queue: Queue;
  let worker: TestingModule | undefined;
  let prisma: PrismaClient;
  let reader: InMemorySheetsReader;
  let adminId: string;
  let generationId: string;

  async function startWorker() {
    worker = await Test.createTestingModule({ imports: [WorkerModule.forRoot(env)] })
      .overrideProvider(SHEETS_READER)
      .useValue(reader)
      .compile();
    await worker.init();
    prisma = worker.get(PrismaService).client;
  }

  /** One workbook per term, so each source takes the next free term. */
  async function createSource(spreadsheetId: string, termNumber = 1) {
    const term = await prisma.term.findFirstOrThrow({
      where: { generationId, number: termNumber },
    });
    return prisma.googleSheetSource.create({
      data: {
        generationId,
        termId: term.id,
        spreadsheetId,
        label: spreadsheetId.slice(0, 8),
        createdById: adminId,
      },
    });
  }

  async function waitForTerminal(jobId: string, timeoutMs = 20_000) {
    const started = Date.now();
    for (;;) {
      const job = await prisma.syncJob.findUniqueOrThrow({ where: { id: jobId } });
      if (TERMINAL.includes(job.status)) return job;
      if (Date.now() - started > timeoutMs) throw new Error(`Job ${jobId} still ${job.status}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async function seed() {
    await truncateAllTables(prisma);
    adminId = (
      await prisma.user.create({ data: { username: 'admin', role: 'ADMIN', passwordHash: 'x' } })
    ).id;
    generationId = (
      await prisma.generation.create({
        data: {
          code: 'GEN2027',
          name: 'Generation 2026',
          startDate: new Date('2026-01-05'),
          terms: { create: [1, 2, 3, 4, 5].map((n) => ({ number: n, name: `Term ${n}` })) },
        },
      })
    ).id;
    // Default programs and classes, as creating a generation through the API gives them.
    await applyTermDefaults(prisma, generationId);
  }

  beforeAll(async () => {
    redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
    queue = new Queue(SYNC_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });
  });

  beforeEach(async () => {
    await redis.flushdb();
    reader = new InMemorySheetsReader().set(TERM_FIXTURE_SPREADSHEET_ID, termWorkbookFixture());
  });

  afterEach(async () => {
    await worker?.close();
    worker = undefined;
  });

  afterAll(async () => {
    await queue.close();
    await redis.quit();
  });

  it('processes a queued job end to end through BullMQ', async () => {
    await startWorker();
    await seed();
    const source = await createSource(TERM_FIXTURE_SPREADSHEET_ID);
    await confirmAllTabs(prisma, reader, source.id);
    const job = await prisma.syncJob.create({
      data: { scope: 'SOURCE', sourceId: source.id, requestedById: adminId },
    });

    await queue.add(SYNC_SOURCE_JOB, { syncJobId: job.id }, syncJobQueueOptions(job.id));
    const done = await waitForTerminal(job.id);

    expect(done.status).toBe('SUCCEEDED');
    expect(await prisma.student.count()).toBe(3);
    expect(await prisma.assessmentScore.count()).toBe(74);
    const queued = await queue.getJob(job.id);
    expect(await queued?.getState()).toBe('completed');
  });

  it('recovers orphaned jobs at startup', async () => {
    // Seed with a throwaway context, then start the worker so recovery sees the orphans.
    await startWorker();
    await seed();
    const lostSource = await createSource('1LostSpreadsheetId00000000000000000000000', 2);
    const queuedSource = await createSource(TERM_FIXTURE_SPREADSHEET_ID);
    await confirmAllTabs(prisma, reader, queuedSource.id);
    const lost = await prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId: lostSource.id,
        requestedById: adminId,
        status: 'RUNNING',
        startedAt: new Date(),
      },
    });
    const waiting = await prisma.syncJob.create({
      data: { scope: 'SOURCE', sourceId: queuedSource.id, requestedById: adminId },
    });
    await worker!.close();

    await startWorker();
    const lostAfter = await waitForTerminal(lost.id);
    expect(lostAfter).toMatchObject({ status: 'FAILED', failureCode: 'WORKER_LOST' });
    const waitingAfter = await waitForTerminal(waiting.id);
    expect(waitingAfter.status).toBe('SUCCEEDED');
  });

  it('sweeps orphans while running, but leaves jobs younger than the grace period alone', async () => {
    await startWorker();
    await seed();
    const old = await prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId: (await createSource('1OldOrphanSpreadsheet000000000000000000', 1)).id,
        requestedById: adminId,
        status: 'RUNNING',
        startedAt: new Date(),
        queuedAt: new Date(Date.now() - SWEEP_GRACE_MS - 60_000),
      },
    });
    // Just recorded by the API and not yet enqueued: must not be touched.
    const young = await prisma.syncJob.create({
      data: {
        scope: 'SOURCE',
        sourceId: (await createSource('1YoungJobSpreadsheet0000000000000000000', 2)).id,
        requestedById: adminId,
      },
    });

    const result = await worker!
      .get(SyncProcessor)
      .recoverOrphans(redis, { olderThanMs: SWEEP_GRACE_MS });
    expect(result).toEqual({ requeued: 0, failed: 1 });
    expect(await prisma.syncJob.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({
      status: 'FAILED',
      failureCode: 'WORKER_LOST',
    });
    expect((await prisma.syncJob.findUniqueOrThrow({ where: { id: young.id } })).status).toBe(
      'QUEUED',
    );
    expect(await queue.getJob(young.id)).toBeUndefined();
  });
});
