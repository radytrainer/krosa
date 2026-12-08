import 'reflect-metadata';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import type { LoggerService } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { applyTermDefaults, type ChatNotificationStatus, type PrismaClient } from '@ssrs/database';
import { assertTestAppDatabaseUrl, truncateAllTables } from '@ssrs/database/testing';
import { InMemorySheetsReader } from '@ssrs/sheets/testing';
import { NOTIFY_QUEUE, NOTIFY_SEND_JOB, QUEUE_PREFIX, notifyJobOptions } from '@ssrs/shared';
import { generateLinkCode, hashLinkCode, loadRootEnv } from '@ssrs/shared/node';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { loadWorkerEnv, type WorkerEnv } from '../src/config/env.js';
import { PrismaService } from '../src/infra/prisma.service.js';
import { NotifyProcessor } from '../src/notify/notify.processor.js';
import {
  LINK_ATTEMPTS_KEY_PREFIX,
  POLLER_LOCK_KEY,
  POLLER_OFFSET_KEY,
  REPLY_CHAT_TAKEN,
  REPLY_INVALID,
  REPLY_PRIVATE,
  TelegramPoller,
} from '../src/notify/telegram.poller.js';
import { SHEETS_READER } from '../src/sync/sync.processor.js';
import { WorkerModule } from '../src/worker.module.js';
import { FakeTelegram } from './support/fake-telegram.js';

// Fake values only. The secret part is checked separately against every log line.
const TOKEN = '123456:TEST-not-a-real-token';
const TOKEN_SECRET = 'TEST-not-a-real-token';
const BOT = 'krosa_test_bot';
const WEB = 'https://krosa.test';
const CHAT = -1001000000001;
const OTHER_CHAT = -1001000000002;

/** Every log call of every worker started in this file. */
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
  const db = assertTestAppDatabaseUrl();
  const redis = process.env['TEST_REDIS_URL'];
  if (!redis || new URL(redis).pathname !== '/15') {
    throw new Error('TEST_REDIS_URL (database 15) must be set');
  }
  return {
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: db,
    REDIS_URL: redis,
    TELEGRAM_BOT_TOKEN: undefined,
    TELEGRAM_BOT_USERNAME: undefined,
    TELEGRAM_API_BASE: undefined,
  };
}

describe('Notify worker and Telegram poller (integration)', () => {
  let tg: FakeTelegram;
  let env: WorkerEnv;
  let redis: Redis;
  let queue: Queue;
  let prisma: PrismaClient;
  const modules: TestingModule[] = [];
  let generationId: string;
  let termId: string;
  let adminId: string;

  function telegramEnv(overrides: Record<string, string | undefined> = {}): WorkerEnv {
    return loadWorkerEnv({
      ...baseEnv(),
      TELEGRAM_BOT_TOKEN: TOKEN,
      TELEGRAM_BOT_USERNAME: BOT,
      TELEGRAM_API_BASE: tg.apiBase,
      WEB_ORIGIN: WEB,
      TELEGRAM_POLL_TIMEOUT_S: '1',
      ...overrides,
    });
  }

  async function startWorker(workerEnv: WorkerEnv = env, before?: (m: TestingModule) => void) {
    const m = await Test.createTestingModule({ imports: [WorkerModule.forRoot(workerEnv)] })
      .overrideProvider(SHEETS_READER)
      .useValue(new InMemorySheetsReader())
      .compile();
    m.useLogger(captureLogger);
    const poller = m.get(TelegramPoller);
    poller.timings = {
      lockTtlMs: 3_000,
      renewEveryMs: 1_000,
      lockRetryMs: 200,
      conflictBackoffMs: 200,
      errorBackoffMs: 100,
    };
    before?.(m);
    await m.init();
    modules.push(m);
    prisma = m.get(PrismaService).client;
    return { module: m, poller, processor: m.get(NotifyProcessor) };
  }

  async function seed() {
    await truncateAllTables(prisma);
    adminId = (
      await prisma.user.create({ data: { username: 'admin', role: 'ADMIN', passwordHash: 'x' } })
    ).id;
    generationId = (
      await prisma.generation.create({
        data: {
          code: 'GEN2026',
          name: 'Generation 2026',
          startDate: new Date('2026-01-05'),
          terms: { create: [1, 2].map((n) => ({ number: n, name: `Term ${n}` })) },
        },
      })
    ).id;
    await applyTermDefaults(prisma, generationId);
    termId = (await prisma.term.findFirstOrThrow({ where: { generationId, number: 1 } })).id;
    for (const code of ['NTX1', 'NTX2']) {
      const course = await prisma.course.create({ data: { code, name: `Course ${code}` } });
      await prisma.courseOffering.create({
        data: {
          termId,
          generationId,
          courseId: course.id,
          externalKey: code,
          title: code,
          visibility: 'VISIBLE',
        },
      });
    }
  }

  async function linkChat(
    options: { verified?: boolean; enabled?: boolean; broken?: boolean; chatId?: number } = {},
  ) {
    return prisma.generationChat.create({
      data: {
        generationId,
        chatId: String(options.chatId ?? CHAT),
        linkedAt: new Date(),
        verifiedAt: options.verified === false ? null : new Date(),
        enabled: options.enabled ?? true,
        ...(options.broken ? { status: 'BROKEN', brokenReason: 'BOT_REMOVED' } : {}),
      },
    });
  }

  let dedupe = 0;
  async function notice(
    kind: 'TERM_RELEASED' | 'TERM_UPDATED' | 'TERM_HIDDEN' | 'TEST' = 'TERM_RELEASED',
    extra: { status?: ChatNotificationStatus; createdAt?: Date } = {},
  ) {
    return prisma.chatNotification.create({
      data: {
        generationId,
        termId: kind === 'TEST' ? null : termId,
        kind,
        dedupeKey: `test:${++dedupe}`,
        requestedById: adminId,
        ...extra,
      },
    });
  }

  async function enqueue(id: string, options: Record<string, unknown> = {}) {
    await queue.add(
      NOTIFY_SEND_JOB,
      { notificationId: id },
      { ...notifyJobOptions(id), ...options },
    );
  }

  async function waitForNotice(id: string, statuses: ChatNotificationStatus[], timeoutMs = 15_000) {
    const started = Date.now();
    for (;;) {
      const row = await prisma.chatNotification.findUniqueOrThrow({ where: { id } });
      if (statuses.includes(row.status)) return row;
      if (Date.now() - started > timeoutMs) throw new Error(`Notice ${id} still ${row.status}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Waits until the poller has handled every update up to `updateId`. */
  async function waitHandled(updateId: number, timeoutMs = 10_000) {
    const started = Date.now();
    for (;;) {
      const offset = Number(await redis.get(POLLER_OFFSET_KEY));
      if (offset > updateId) return;
      if (Date.now() - started > timeoutMs) throw new Error(`Update ${updateId} not handled`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async function createCode(
    overrides: { expiresAt?: Date; createdAt?: Date; usedAt?: Date; revokedAt?: Date } = {},
    forGeneration = generationId,
  ) {
    const code = generateLinkCode();
    const row = await prisma.chatLinkCode.create({
      data: {
        generationId: forGeneration,
        codeHash: hashLinkCode(code),
        expiresAt: new Date(Date.now() + 10 * 60_000),
        createdById: adminId,
        ...overrides,
      },
    });
    return { code, id: row.id };
  }

  const auditActions = async () =>
    (await prisma.auditLog.findMany({ orderBy: { createdAt: 'asc' } })).map((a) => a.action);

  beforeAll(async () => {
    tg = await FakeTelegram.start({ token: TOKEN, botUsername: BOT });
    env = telegramEnv();
    redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
    queue = new Queue(NOTIFY_QUEUE, { connection: redis, prefix: QUEUE_PREFIX });
  });

  beforeEach(async () => {
    await redis.flushdb();
    tg.reset();
  });

  afterEach(async () => {
    while (modules.length) await modules.pop()!.close();
  });

  afterAll(async () => {
    await queue.close();
    await redis.quit();
    await tg.close();
  });

  // --- Sending ---------------------------------------------------------------------------------

  describe('sending', () => {
    it('sends a release notice as Telegram HTML and records it', async () => {
      await startWorker();
      await seed();
      await linkChat();
      const n = await notice('TERM_RELEASED');
      await enqueue(n.id);

      const done = await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED']);
      expect(done.status).toBe('SENT');
      const [sent] = tg.sent;
      expect(tg.sent).toHaveLength(1);
      expect(sent!.chatId).toBe(String(CHAT));
      expect(sent!.parseMode).toBe('HTML');
      expect(sent!.body['link_preview_options']).toEqual({ is_disabled: true });
      // The product is never named (the test origin's host aside).
      expect(sent!.text.replaceAll(WEB, '')).not.toMatch(/krosa/i);
      const lines = sent!.text.split('\n');
      expect(lines[0]).toBe('<b>Generation 2026</b>');
      expect(lines[1]).toBe('<b>Term 1 results are now available.</b>');
      expect(lines.at(-1)).toBe(`<a href="${WEB}/student/results">View your results</a>`);
      expect(lines.length).toBeGreaterThan(3);
      expect(lines.slice(2, -1).every((l) => l.startsWith('<i>Term 1 · '))).toBe(true);
      expect(done).toMatchObject({
        chatId: String(CHAT),
        text: sent!.text,
        externalMessageId: String(sent!.messageId),
        attempts: 1,
        reason: null,
      });
      expect(done.sentAt).toBeInstanceOf(Date);
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat.lastSentAt).toBeInstanceOf(Date);
      expect(await auditActions()).toEqual(['notification.sent']);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'notification.sent' },
      });
      expect(audit).toMatchObject({
        actorType: 'SYSTEM',
        entityType: 'generation',
        entityId: generationId,
      });
      expect(audit.metadata).toMatchObject({ notificationId: n.id, kind: 'TERM_RELEASED' });
    });

    it.each([
      ['graduated', { endDate: new Date('2026-01-05') }],
      ['archived', { status: 'ARCHIVED' as const }],
    ])('skips a notice of a %s generation (GENERATION_READ_ONLY)', async (_name, data) => {
      await startWorker();
      await seed();
      await linkChat();
      const n = await notice('TERM_RELEASED');
      await prisma.generation.update({ where: { id: generationId }, data });
      await enqueue(n.id);
      const done = await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED']);
      expect(done).toMatchObject({ status: 'SKIPPED', reason: 'GENERATION_READ_ONLY' });
      expect(tg.sent).toHaveLength(0);
    });

    it('a job whose notice row is gone (generation deleted) is done, not retried', async () => {
      const { processor } = await startWorker();
      await seed();
      const job = { data: { notificationId: '00000000-0000-7000-8000-000000000000' } };
      await expect(processor.process(job as Parameters<typeof processor.process>[0])).resolves.toBe(
        'NOT_PENDING',
      );
      expect(tg.sent).toHaveLength(0);
    });

    it('a test message verifies the group, even when it is off', async () => {
      await startWorker();
      await seed();
      await linkChat({ verified: false, enabled: false });
      const n = await notice('TEST');
      await enqueue(n.id);

      expect((await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED'])).status).toBe('SENT');
      expect(tg.sent[0]!.text).toBe(
        '<b>Generation 2026</b>\nTest message. Results notices for this generation will be posted here.',
      );
      expect(tg.sent[0]!.parseMode).toBe('HTML');
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat.verifiedAt).toBeInstanceOf(Date);
    });

    it.each([
      ['hidden term', 'TERM_NOT_RELEASED'],
      ['partly released term', 'TERM_NOT_RELEASED'],
      ['group turned off', 'GROUP_DISABLED'],
      ['group not verified', 'GROUP_NOT_VERIFIED'],
      ['broken group', 'GROUP_BROKEN'],
      ['no group', 'GROUP_NOT_LINKED'],
    ])('re-checks before sending: %s → SKIPPED %s', async (situation, reason) => {
      await startWorker();
      await seed();
      if (situation === 'hidden term') {
        await prisma.courseOffering.updateMany({
          where: { termId },
          data: { visibility: 'HIDDEN' },
        });
      }
      if (situation === 'partly released term') {
        const first = await prisma.courseOffering.findFirstOrThrow({ where: { termId } });
        await prisma.courseOffering.update({
          where: { id: first.id },
          data: { visibility: 'HIDDEN' },
        });
      }
      if (situation !== 'no group') {
        await linkChat({
          enabled: situation !== 'group turned off',
          verified: situation !== 'group not verified',
          broken: situation === 'broken group',
        });
      }
      const n = await notice('TERM_UPDATED');
      await enqueue(n.id);

      const done = await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED']);
      expect(done).toMatchObject({ status: 'SKIPPED', reason });
      expect(tg.sent).toHaveLength(0);
      expect(await auditActions()).toEqual(['notification.skipped']);
    });

    it('sends a hide notice while the term is not fully released', async () => {
      await startWorker();
      await seed();
      await linkChat();
      const first = await prisma.courseOffering.findFirstOrThrow({ where: { termId } });
      await prisma.courseOffering.update({
        where: { id: first.id },
        data: { visibility: 'HIDDEN' },
      });
      const n = await notice('TERM_HIDDEN');
      await enqueue(n.id);

      const done = await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED']);
      expect(done.status).toBe('SENT');
      expect(tg.sent).toHaveLength(1);
      expect(tg.sent[0]!.parseMode).toBe('HTML');
      expect(tg.sent[0]!.text).toBe(
        [
          '<b>Generation 2026</b>',
          '<b>Term 1 results are temporarily unavailable.</b>',
          '<i>We are reviewing them and will let you know when they are back.</i>',
        ].join('\n'),
      );
      expect(done.text).toBe(tg.sent[0]!.text);
      expect(await auditActions()).toEqual(['notification.sent']);
    });

    it('skips a hide notice when the term was released again: TERM_RELEASED_AGAIN', async () => {
      await startWorker();
      await seed();
      await linkChat();
      const n = await notice('TERM_HIDDEN');
      await enqueue(n.id);

      const done = await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED']);
      expect(done).toMatchObject({ status: 'SKIPPED', reason: 'TERM_RELEASED_AGAIN' });
      expect(tg.sent).toHaveLength(0);
      expect(await auditActions()).toEqual(['notification.skipped']);
    });

    it('marks notices SKIPPED NOT_CONFIGURED without a bot token, and does not poll', async () => {
      await startWorker(loadWorkerEnv(baseEnv()));
      await seed();
      await linkChat();
      const n = await notice('TERM_RELEASED');
      await enqueue(n.id);

      expect(await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED'])).toMatchObject({
        status: 'SKIPPED',
        reason: 'NOT_CONFIGURED',
      });
      expect(tg.calls).toHaveLength(0);
    });

    it('429 waits retry_after and sends without using an attempt', async () => {
      await startWorker();
      await seed();
      await linkChat();
      tg.failNext('sendMessage', { status: 429, retryAfter: 1 });
      const n = await notice('TERM_RELEASED');
      // One attempt only: if the 429 used it, the job would fail instead of sending.
      await enqueue(n.id, { attempts: 1 });

      const done = await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED']);
      expect(done.status).toBe('SENT');
      expect(tg.sent).toHaveLength(1);
      expect(tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(2);
      const job = await queue.getJob(n.id);
      // BullMQ counts the successful run itself; the delayed 429 run is not counted.
      expect(job?.attemptsMade).toBe(1);
    });

    it('retries server errors with backoff, then sends once', async () => {
      await startWorker();
      await seed();
      await linkChat();
      tg.failNext('sendMessage', { status: 502 });
      const n = await notice('TERM_RELEASED');
      await enqueue(n.id, { backoff: { type: 'fixed', delay: 50 } });

      const done = await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED']);
      expect(done).toMatchObject({ status: 'SENT', attempts: 2 });
      expect(tg.sent).toHaveLength(1);
    });

    it('a lost reply on send (Telegram may have posted): FAILED DELIVERY_UNKNOWN, no retry', async () => {
      await startWorker();
      await seed();
      await linkChat();
      tg.failNext('sendMessage', { status: 0, drop: true });
      const n = await notice('TERM_RELEASED');
      await enqueue(n.id, { backoff: { type: 'fixed', delay: 50 } });

      expect(await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED'])).toMatchObject({
        status: 'FAILED',
        reason: 'DELIVERY_UNKNOWN',
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
      expect(tg.sent).toHaveLength(1);
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat).toMatchObject({ status: 'LINKED', lastErrorCode: 'DELIVERY_UNKNOWN' });
    });

    it('fails after the last attempt', async () => {
      await startWorker();
      await seed();
      await linkChat();
      tg.failNext('sendMessage', { status: 500 }, 2);
      const n = await notice('TERM_RELEASED');
      await enqueue(n.id, { attempts: 2, backoff: { type: 'fixed', delay: 50 } });

      expect(await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED'])).toMatchObject({
        status: 'FAILED',
        reason: 'SERVER',
      });
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat).toMatchObject({ status: 'LINKED', lastErrorCode: 'SERVER' });
    });

    it('403 fails the notice and breaks the link', async () => {
      await startWorker();
      await seed();
      await linkChat();
      tg.failNext('sendMessage', { status: 403 });
      const n = await notice('TERM_RELEASED');
      await enqueue(n.id);

      expect(await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED'])).toMatchObject({
        status: 'FAILED',
        reason: 'BOT_REMOVED',
      });
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat).toMatchObject({ status: 'BROKEN', brokenReason: 'BOT_REMOVED' });
      expect(chat.lastErrorAt).toBeInstanceOf(Date);
      expect(await auditActions()).toEqual(['group_chat.broken', 'notification.failed']);
      expect(tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
    });

    it('a supergroup upgrade on send moves the chat id and sends to the new one', async () => {
      await startWorker();
      await seed();
      await linkChat({ chatId: -5001 });
      tg.failNext('sendMessage', {
        status: 400,
        description: 'Bad Request: group chat was upgraded to a supergroup chat',
        migrateToChatId: -1005001,
      });
      const n = await notice('TERM_RELEASED');
      await enqueue(n.id);

      const done = await waitForNotice(n.id, ['SENT', 'FAILED', 'SKIPPED']);
      expect(done).toMatchObject({ status: 'SENT', chatId: '-1005001' });
      expect(tg.sent.map((s) => s.chatId)).toEqual(['-1005001']);
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat.chatId).toBe('-1005001');
      const migrated = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'group_chat.migrated' },
      });
      expect(migrated.metadata).toMatchObject({ fromChatId: '-5001', toChatId: '-1005001' });
    });

    it('a notice left SENDING by a crash is marked INTERRUPTED and never resent', async () => {
      const { processor } = await startWorker();
      await seed();
      await linkChat();
      const old = new Date(Date.now() - 10 * 60_000);
      const stuck = await notice('TERM_RELEASED', { status: 'SENDING', createdAt: old });
      // A redelivered job for it does not send either.
      await enqueue(stuck.id);
      await new Promise((r) => setTimeout(r, 500));
      expect(tg.sent).toHaveLength(0);

      expect(await processor.sweep()).toMatchObject({ interrupted: 1 });
      const row = await prisma.chatNotification.findUniqueOrThrow({ where: { id: stuck.id } });
      expect(row).toMatchObject({ status: 'FAILED', reason: 'INTERRUPTED' });
      await processor.sweep();
      expect(tg.sent).toHaveLength(0);
    });

    it('the sweep leaves an old SENDING notice alone while its job is active', async () => {
      await startWorker();
      await seed();
      await linkChat();
      const old = new Date(Date.now() - 10 * 60_000);
      const row = await notice('TERM_RELEASED', { status: 'SENDING', createdAt: old });
      // No notify worker may pick the job up: hold it active with a manual BullMQ worker.
      await modules.pop()!.close();
      await enqueue(row.id);
      const holder = new Worker(NOTIFY_QUEUE, null, {
        connection: redis.duplicate(),
        prefix: QUEUE_PREFIX,
        autorun: false,
        lockDuration: 120_000,
      });
      try {
        const job = await holder.getNextJob('held-by-test');
        expect(job?.id).toBe(row.id);
        const { processor } = await startWorker();
        expect(await (await queue.getJob(row.id))?.getState()).toBe('active');

        expect(await processor.sweep()).toMatchObject({ interrupted: 0 });
        const still = await prisma.chatNotification.findUniqueOrThrow({ where: { id: row.id } });
        expect(still.status).toBe('SENDING');
        expect(tg.sent).toHaveLength(0);
      } finally {
        await holder.close(true);
      }
    });

    it('the sweep re-enqueues a PENDING notice that has no job', async () => {
      const { processor } = await startWorker();
      await seed();
      await linkChat();
      const orphan = await notice('TERM_RELEASED', {
        createdAt: new Date(Date.now() - 5 * 60_000),
      });
      const fresh = await notice('TERM_UPDATED');

      expect(await processor.sweep()).toMatchObject({ requeued: 1 });
      expect((await waitForNotice(orphan.id, ['SENT', 'FAILED', 'SKIPPED'])).status).toBe('SENT');
      expect(
        (await prisma.chatNotification.findUniqueOrThrow({ where: { id: fresh.id } })).status,
      ).toBe('PENDING');
    });
  });

  // --- Linking ---------------------------------------------------------------------------------

  describe('linking', () => {
    it('links a group with a valid code and replies with the generation name', async () => {
      await startWorker();
      await seed();
      const { code, id } = await createCode();
      const update = tg.pushUpdate(
        FakeTelegram.command({ chatId: CHAT, text: `/link@${BOT} ${code}`, messageId: 77 }),
      );
      await waitHandled(update);

      expect(tg.sent).toEqual([
        expect.objectContaining({
          chatId: String(CHAT),
          text: 'Linked to Generation 2026.',
          replyToMessageId: 77,
        }),
      ]);
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat).toMatchObject({
        chatId: String(CHAT),
        status: 'LINKED',
        enabled: false,
        verifiedAt: null,
        linkedByCodeId: id,
      });
      expect(
        (await prisma.chatLinkCode.findUniqueOrThrow({ where: { id } })).usedAt,
      ).toBeInstanceOf(Date);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'group_chat.linked' },
      });
      expect(audit).toMatchObject({ actorType: 'SYSTEM', entityId: generationId });
      expect(audit.metadata).toMatchObject({ chatId: String(CHAT), codeId: id });
      expect(JSON.stringify(audit.metadata)).not.toContain(code);
    });

    it('accepts /link CODE without the bot name, any case, with spaces and dashes', async () => {
      await startWorker();
      await seed();
      const { code } = await createCode();
      const typed = `${code.slice(0, 5).toLowerCase()}-${code.slice(5)}`;
      await waitHandled(
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/LINK ${typed}` })),
      );
      expect(tg.sent.map((s) => s.text)).toEqual(['Linked to Generation 2026.']);
      // Replies to commands stay plain text.
      expect(tg.sent.map((s) => s.parseMode)).toEqual([null]);
    });

    it('re-linking the same broken chat repairs it', async () => {
      await startWorker();
      await seed();
      await linkChat({ broken: true });
      const { code } = await createCode();
      await waitHandled(
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${code}` })),
      );
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      // N5: every re-link starts off and unverified, the same chat included.
      expect(chat).toMatchObject({
        status: 'LINKED',
        brokenReason: null,
        enabled: false,
        verifiedAt: null,
      });
    });

    it('an archived generation: generic reply, code not consumed', async () => {
      await startWorker();
      await seed();
      await prisma.generation.update({ where: { id: generationId }, data: { status: 'ARCHIVED' } });
      const { code, id } = await createCode();
      await waitHandled(
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${code}` })),
      );
      expect(tg.sent.map((s) => s.text)).toEqual([REPLY_INVALID]);
      expect((await prisma.chatLinkCode.findUniqueOrThrow({ where: { id } })).usedAt).toBeNull();
      expect(await prisma.generationChat.count()).toBe(0);
    });

    it('a graduated generation: generic reply, code not consumed', async () => {
      await startWorker();
      await seed();
      // End date before today in Phnom Penh: graduated, read-only.
      await prisma.generation.update({
        where: { id: generationId },
        data: { endDate: new Date('2026-01-05') },
      });
      const { code, id } = await createCode();
      await waitHandled(
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${code}` })),
      );
      expect(tg.sent.map((s) => s.text)).toEqual([REPLY_INVALID]);
      expect((await prisma.chatLinkCode.findUniqueOrThrow({ where: { id } })).usedAt).toBeNull();
      expect(await prisma.generationChat.count()).toBe(0);
    });

    it('a forwarded link command is ignored', async () => {
      await startWorker();
      await seed();
      const { code, id } = await createCode();
      await waitHandled(
        tg.pushUpdate(FakeTelegram.forwarded({ chatId: CHAT, text: `/link@${BOT} ${code}` })),
      );
      expect(tg.sent).toHaveLength(0);
      expect((await prisma.chatLinkCode.findUniqueOrThrow({ where: { id } })).usedAt).toBeNull();
      expect(await redis.exists(`${LINK_ATTEMPTS_KEY_PREFIX}${CHAT}`)).toBe(0);
    });

    it('the attempt counter always has an expiry', async () => {
      await startWorker();
      await seed();
      await waitHandled(
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${generateLinkCode()}` })),
      );
      const key = `${LINK_ATTEMPTS_KEY_PREFIX}${CHAT}`;
      expect(await redis.get(key)).toBe('1');
      const ttl = await redis.pttl(key);
      expect(ttl).toBeGreaterThan(9 * 60_000);
      expect(ttl).toBeLessThanOrEqual(10 * 60_000);
    });

    it.each([
      [
        'expired',
        () => ({
          createdAt: new Date(Date.now() - 20 * 60_000),
          expiresAt: new Date(Date.now() - 60_000),
        }),
      ],
      ['already used', () => ({ usedAt: new Date() })],
      ['revoked', () => ({ revokedAt: new Date() })],
    ])('refuses an %s code with the generic reply', async (_label, overrides) => {
      await startWorker();
      await seed();
      const { code } = await createCode(overrides());
      await waitHandled(
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${code}` })),
      );
      expect(tg.sent.map((s) => s.text)).toEqual([REPLY_INVALID]);
      expect(await prisma.generationChat.count()).toBe(0);
    });

    it('refuses a wrong code, and a malformed one, replying at most once a minute', async () => {
      await startWorker();
      await seed();
      await createCode();
      tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${generateLinkCode()}` }));
      await waitHandled(tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: '/link nope' })));
      expect(tg.sent.map((s) => s.text)).toEqual([REPLY_INVALID]);
      expect(await prisma.generationChat.count()).toBe(0);
    });

    it('after 5 attempts in a chat, even a valid code is ignored', async () => {
      await startWorker();
      await seed();
      for (let i = 0; i < 5; i++) {
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${generateLinkCode()}` }));
      }
      const { code, id } = await createCode();
      await waitHandled(
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${code}` })),
      );
      expect(tg.sent.map((s) => s.text)).toEqual([REPLY_INVALID]);
      expect((await prisma.chatLinkCode.findUniqueOrThrow({ where: { id } })).usedAt).toBeNull();
      expect(await prisma.generationChat.count()).toBe(0);
    });

    it('in a private chat: the private reply, code not consumed', async () => {
      await startWorker();
      await seed();
      const { code, id } = await createCode();
      await waitHandled(
        tg.pushUpdate(
          FakeTelegram.command({ chatId: 4242, type: 'private', text: `/link ${code}` }),
        ),
      );
      expect(tg.sent.map((s) => s.text)).toEqual([REPLY_PRIVATE]);
      expect((await prisma.chatLinkCode.findUniqueOrThrow({ where: { id } })).usedAt).toBeNull();
    });

    it("ignores another bot's command and ordinary messages", async () => {
      await startWorker();
      await seed();
      const { code, id } = await createCode();
      tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link@other_bot ${code}` }));
      tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `hello ${code}` }));
      await waitHandled(tg.pushUpdate({ edited_message: { text: `/link ${code}` } }));
      expect(tg.sent).toHaveLength(0);
      expect((await prisma.chatLinkCode.findUniqueOrThrow({ where: { id } })).usedAt).toBeNull();
    });

    it('a chat linked to another generation: generic reply, code not consumed', async () => {
      await startWorker();
      await seed();
      const other = await prisma.generation.create({
        data: { code: 'GEN2025', name: 'Generation 2025', startDate: new Date('2025-01-06') },
      });
      await prisma.generationChat.create({
        data: { generationId: other.id, chatId: String(CHAT), linkedAt: new Date() },
      });
      const { code, id } = await createCode();
      await waitHandled(
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${code}` })),
      );
      expect(tg.sent.map((s) => s.text)).toEqual([REPLY_CHAT_TAKEN]);
      expect((await prisma.chatLinkCode.findUniqueOrThrow({ where: { id } })).usedAt).toBeNull();
      expect(await prisma.generationChat.findUnique({ where: { generationId } })).toBeNull();
    });

    it('a new group for a generation replaces the old one, off and unverified', async () => {
      await startWorker();
      await seed();
      await linkChat({ chatId: OTHER_CHAT });
      const { code } = await createCode();
      await waitHandled(
        tg.pushUpdate(FakeTelegram.command({ chatId: CHAT, text: `/link ${code}` })),
      );
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat).toMatchObject({ chatId: String(CHAT), enabled: false, verifiedAt: null });
    });

    it('the supergroup migration message moves the chat id', async () => {
      await startWorker();
      await seed();
      await linkChat({ chatId: -7001 });
      await waitHandled(
        tg.pushUpdate(FakeTelegram.migrated({ fromChatId: -7001, toChatId: -1007001 })),
      );
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat.chatId).toBe('-1007001');
      expect(await auditActions()).toEqual(['group_chat.migrated']);
      expect(tg.sent).toHaveLength(0);
    });

    it('bot removed from the group: the link becomes BROKEN', async () => {
      await startWorker();
      await seed();
      await linkChat();
      await waitHandled(tg.pushUpdate(FakeTelegram.botRemoved({ chatId: CHAT, status: 'left' })));
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat).toMatchObject({ status: 'BROKEN', brokenReason: 'BOT_REMOVED' });
      expect(await auditActions()).toEqual(['group_chat.broken']);
    });
  });

  // --- Poller lock and errors ------------------------------------------------------------------

  describe('poller', () => {
    it('does not poll while another poller holds the lock, and takes over when it is free', async () => {
      await redis.set(POLLER_LOCK_KEY, 'someone-else', 'PX', 60_000);
      const { poller } = await startWorker();
      await seed();
      await new Promise((r) => setTimeout(r, 800));
      expect(poller.polling).toBe(false);
      expect(tg.calls.filter((c) => c.method === 'getUpdates')).toHaveLength(0);

      await redis.del(POLLER_LOCK_KEY);
      await tg.waitFor(() => tg.calls.some((c) => c.method === 'getUpdates'));
      expect(poller.polling).toBe(true);
    });

    it('two workers: only one polls; the lock is released on shutdown', async () => {
      const first = await startWorker();
      await tg.waitFor(() => first.poller.polling);
      const second = await startWorker();
      await new Promise((r) => setTimeout(r, 800));
      expect(second.poller.polling).toBe(false);

      await modules.shift()!.close();
      await tg.waitFor(() => second.poller.polling, 5_000);
    });

    it('does not poll when the username is not the bot of the token', async () => {
      const { poller } = await startWorker(
        telegramEnv({ TELEGRAM_BOT_USERNAME: 'someone_else_bot' }),
      );
      await new Promise((r) => setTimeout(r, 500));
      expect(poller.polling).toBe(false);
      expect(tg.calls.map((c) => c.method)).toEqual(['getMe']);
    });

    it('a Redis error in the loop does not stop polling', async () => {
      const { poller } = await startWorker();
      await seed();
      await linkChat();
      await tg.waitFor(() => poller.polling);
      // The next offset write fails once.
      const client = (poller as unknown as { redisClient: Redis }).redisClient;
      const realSet = client.set.bind(client) as (...a: unknown[]) => Promise<unknown>;
      let failed = false;
      (client as unknown as { set: unknown }).set = (...args: unknown[]) => {
        if (!failed && args[0] === POLLER_OFFSET_KEY) {
          failed = true;
          return Promise.reject(new Error('simulated Redis outage'));
        }
        return realSet(...args);
      };
      const first = tg.pushUpdate(FakeTelegram.botRemoved({ chatId: CHAT }));
      await tg.waitFor(() => failed);
      await waitHandled(first);
      // Still polling afterwards: a later update is handled too.
      await waitHandled(
        tg.pushUpdate(FakeTelegram.migrated({ fromChatId: CHAT, toChatId: -1009 })),
      );
      const chat = await prisma.generationChat.findUniqueOrThrow({ where: { generationId } });
      expect(chat).toMatchObject({ status: 'BROKEN', chatId: '-1009' });
      expect(logLines.join('\n')).toContain('simulated Redis outage');
    });

    it('backs off on 409 Conflict and keeps polling', async () => {
      tg.failNext('getUpdates', { status: 409 });
      tg.failNext('getUpdates', { status: 500 });
      await startWorker();
      await seed();
      await linkChat();
      const update = tg.pushUpdate(FakeTelegram.botRemoved({ chatId: CHAT }));
      await waitHandled(update);
      expect(tg.calls.filter((c) => c.method === 'getUpdates').length).toBeGreaterThanOrEqual(3);
    });
  });

  // --- Logs ------------------------------------------------------------------------------------

  it('the token never appears in logs, even on network errors', async () => {
    // A server that refuses connections: every call fails with a network error.
    // (A free port that was just closed; fetch blocks well-known "bad ports" such as 9.)
    const port = await new Promise<number>((resolve) => {
      const probe = createNetServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address() as AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    const dead = telegramEnv({ TELEGRAM_API_BASE: `http://127.0.0.1:${port}` });
    await startWorker(dead);
    await seed();
    await linkChat();
    const n = await notice('TERM_RELEASED');
    await enqueue(n.id, { attempts: 1 });
    // A refused connection never reached Telegram: an ordinary (retryable) NETWORK error.
    expect(await waitForNotice(n.id, ['FAILED'])).toMatchObject({ reason: 'NETWORK' });
    await new Promise((r) => setTimeout(r, 300));

    expect(logLines.length).toBeGreaterThan(5);
    const all = logLines.join('\n');
    expect(all).toContain('NETWORK');
    expect(all).not.toContain(TOKEN_SECRET);
    expect(all).not.toContain('/bot');
    // Never message text, chat titles, user names or chat ids.
    expect(all).not.toContain('results are now available');
    expect(all).not.toContain('Linked to');
    expect(all).not.toContain('Test group');
    expect(all).not.toContain('Tester');
    expect(all).not.toContain(String(CHAT));
  });
});
