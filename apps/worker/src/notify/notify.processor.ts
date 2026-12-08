import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import {
  generationStatus,
  NOTIFY_JOB_ATTEMPTS,
  NOTIFY_QUEUE,
  NOTIFY_SEND_JOB,
  QUEUE_PREFIX,
  notifyJobOptions,
  renderNotice,
  type NotifySendJobData,
} from '@ssrs/shared';
import { termReleaseFacts } from '@ssrs/sync';
import { DelayedError, Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { WORKER_ENV, type WorkerEnv } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { markChatBroken, migrateChat } from './chat-link.js';
import { TELEGRAM_CLIENT, TelegramError, type TelegramClient } from './telegram.client.js';

/** A row still SENDING this long after it was created, with no active job, was interrupted. */
export const SENDING_STUCK_MS = 5 * 60_000;
/** A PENDING row this old with no live job lost its job (e.g. the API's enqueue failed). */
export const PENDING_ORPHAN_MS = 2 * 60_000;
export const NOTIFY_SWEEP_INTERVAL_MS = 60_000;

const LIVE_STATES = new Set(['waiting', 'delayed', 'active', 'prioritized', 'waiting-children']);
const RATE_LIMIT_MARGIN_MS = 1_000;

type Outcome = 'SENT' | 'SKIPPED' | 'FAILED' | 'NOT_PENDING';

type NoticeRow = Prisma.ChatNotificationGetPayload<{
  include: {
    generation: { select: { name: true; chat: true; status: true; endDate: true } };
    term: true;
  };
}>;

/**
 * Consumes `notify.send` jobs (docs/plan-group-chat-notifications.md §4). The row in
 * `chat_notifications` is the authority; the job only carries its id.
 *
 * - Claim PENDING → SENDING with a conditional update, so a notice is sent at most once.
 * - Re-check before sending: bot configured, group linked (and for TERM_*: verified, enabled;
 *   a release or update needs the term fully released, a hide notice needs it still not fully
 *   released). Otherwise SKIPPED with a reason.
 * - Sent as Telegram HTML (`renderNotice` escapes every stored value).
 * - 429: back to PENDING and delayed by `retry_after`, without using an attempt.
 * - 403 / chat not found: FAILED and the link BROKEN. Supergroup upgrade: the chat id moves,
 *   then one more send. Server errors (and connections never made): retried with backoff,
 *   FAILED on the last. A timeout or reset on send: FAILED DELIVERY_UNKNOWN, never retried.
 * - A row left SENDING (crash mid-send) is never resent: the sweep marks it FAILED INTERRUPTED.
 *
 * Logs carry ids, kinds and reasons only: never the text, the token, chat titles or names.
 */
@Injectable()
export class NotifyProcessor implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(NotifyProcessor.name);
  private worker: Worker<NotifySendJobData> | undefined;
  private queue: Queue<NotifySendJobData> | undefined;
  private connection: Redis | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(WORKER_ENV) private readonly env: WorkerEnv,
    @Inject(TELEGRAM_CLIENT) private readonly client: TelegramClient | null,
    private readonly prisma: PrismaService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const connection = new Redis(this.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      connectionName: 'ssrs-worker-notify',
    });
    this.connection = connection;
    this.queue = new Queue<NotifySendJobData>(NOTIFY_QUEUE, { connection, prefix: QUEUE_PREFIX });
    await this.sweep().catch((err: unknown) =>
      this.logger.warn(`Notice sweep failed: ${errText(err)}`),
    );
    this.worker = new Worker<NotifySendJobData>(
      NOTIFY_QUEUE,
      (job, token) => this.process(job, token),
      {
        connection,
        prefix: QUEUE_PREFIX,
        concurrency: 1,
        limiter: { max: this.env.NOTIFY_PER_MINUTE, duration: 60_000 },
      },
    );
    this.worker.on('error', (err) => this.logger.error(`Notify queue error: ${errText(err)}`));
    this.worker.on('failed', (job) => void this.onFailed(job));
    this.logger.log(
      `Consuming queue "${NOTIFY_QUEUE}" (${this.client ? 'bot configured' : 'bot not configured: notices are skipped'})`,
    );
    this.sweepTimer = setInterval(() => {
      this.sweep().catch((err: unknown) =>
        this.logger.warn(`Notice sweep failed: ${errText(err)}`),
      );
    }, NOTIFY_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.sweepTimer);
    await this.worker?.close();
    await this.queue?.close();
    await this.connection?.quit().catch(() => this.connection?.disconnect());
  }

  async process(job: Job<NotifySendJobData>, token?: string): Promise<Outcome> {
    const id = job.data.notificationId;
    const claimed = await this.prisma.client.chatNotification.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'SENDING' },
    });
    // Sent, skipped, failed, or SENDING from an interrupted run (left to the sweep, never resent).
    if (claimed.count === 0) return 'NOT_PENDING';

    const state = { sendStarted: false };
    try {
      return await this.deliver(job, token, id, state);
    } catch (err) {
      if (err instanceof DelayedError || err instanceof RetryError) throw err;
      // Unexpected (e.g. database) error. Before any send it is safe to try again; after a send
      // started the row stays SENDING, so the sweep fails it instead of sending twice.
      if (!state.sendStarted) {
        await this.prisma.client.chatNotification
          .updateMany({ where: { id, status: 'SENDING' }, data: { status: 'PENDING' } })
          .catch(() => undefined);
      }
      this.logger.error({
        msg: 'Notice failed unexpectedly',
        notificationId: id,
        error: errText(err),
      });
      throw new RetryError('WORKER_ERROR');
    }
  }

  /** After the last attempt, a row still PENDING or SENDING is closed as FAILED (never resent). */
  private async onFailed(job: Job<NotifySendJobData> | undefined): Promise<void> {
    if (!job || job.attemptsMade < (job.opts.attempts ?? NOTIFY_JOB_ATTEMPTS)) return;
    const id = job.data.notificationId;
    try {
      await this.prisma.client.$transaction(async (tx) => {
        const row = await tx.chatNotification.findUnique({
          where: { id },
          select: { id: true, generationId: true, termId: true, kind: true, status: true },
        });
        if (!row || (row.status !== 'PENDING' && row.status !== 'SENDING')) return;
        await tx.chatNotification.update({
          where: { id },
          data: { status: 'FAILED', reason: 'WORKER_ERROR' },
        });
        await tx.auditLog.create({ data: this.audit('notification.failed', row, 'WORKER_ERROR') });
      });
    } catch (err) {
      this.logger.error({
        msg: 'Could not close a failed notice',
        notificationId: id,
        error: errText(err),
      });
    }
  }

  private async deliver(
    job: Job<NotifySendJobData>,
    token: string | undefined,
    id: string,
    state: { sendStarted: boolean },
  ): Promise<Outcome> {
    const row = await this.prisma.client.chatNotification.findUnique({
      where: { id },
      include: {
        generation: { select: { name: true, chat: true, status: true, endDate: true } },
        term: true,
      },
    });
    // The notice is gone (its generation was deleted): nothing to send, nothing to retry.
    if (!row) return 'NOT_PENDING';
    // Graduated and archived generations are read-only: no notices (decisions GL).
    if (generationStatus(row.generation, new Date()) !== 'ACTIVE')
      return this.skip(row, 'GENERATION_READ_ONLY');
    const chat = row.generation.chat;
    if (!this.client) return this.skip(row, 'NOT_CONFIGURED');
    if (!chat) return this.skip(row, 'GROUP_NOT_LINKED');
    if (chat.status === 'BROKEN') return this.skip(row, 'GROUP_BROKEN');
    if (row.kind !== 'TEST') {
      if (!chat.verifiedAt) return this.skip(row, 'GROUP_NOT_VERIFIED');
      if (!chat.enabled) return this.skip(row, 'GROUP_DISABLED');
      if (!row.termId) return this.skip(row, 'TERM_MISSING');
      const facts = await termReleaseFacts(this.prisma.client, row.termId);
      if (row.kind === 'TERM_HIDDEN') {
        // Released again before the hide notice went out: "temporarily unavailable" is wrong now.
        if (facts.state === 'RELEASED') return this.skip(row, 'TERM_RELEASED_AGAIN');
      } else if (facts.state !== 'RELEASED') {
        return this.skip(row, 'TERM_NOT_RELEASED');
      }
    }

    const text = await this.render(row);
    let chatId = chat.chatId;
    let migrated = false;
    for (;;) {
      state.sendStarted = true;
      try {
        const sent = await this.client.sendMessage({ chatId, text, parseMode: 'HTML' });
        await this.markSent(row, chatId, text, String(sent.message_id));
        return 'SENT';
      } catch (err) {
        if (!(err instanceof TelegramError)) throw err;
        await this.prisma.client.chatNotification.update({
          where: { id },
          data: { attempts: { increment: 1 } },
        });
        if (err.kind === 'MIGRATED' && err.migrateToChatId && !migrated) {
          migrated = true;
          const moved = await migrateChat(this.prisma.client, {
            fromChatId: chatId,
            toChatId: err.migrateToChatId,
          });
          if (!moved) return this.fail(row, 'MIGRATE_CONFLICT', chatId);
          this.logger.log({
            msg: 'Group moved to a supergroup; sending again',
            notificationId: id,
          });
          chatId = err.migrateToChatId;
          continue;
        }
        return this.onSendError(job, token, row, chatId, err);
      }
    }
  }

  private async onSendError(
    job: Job<NotifySendJobData>,
    token: string | undefined,
    row: NoticeRow,
    chatId: string,
    err: TelegramError,
  ): Promise<Outcome> {
    switch (err.kind) {
      case 'RATE_LIMITED': {
        // Back to PENDING, then wait as Telegram asks. Costs no attempt.
        await this.prisma.client.chatNotification.updateMany({
          where: { id: row.id, status: 'SENDING' },
          data: { status: 'PENDING', reason: 'RATE_LIMITED' },
        });
        const waitMs = (err.retryAfterS ?? 5) * 1000 + RATE_LIMIT_MARGIN_MS;
        this.logger.warn({
          msg: 'Telegram rate limit; notice delayed',
          notificationId: row.id,
          waitMs,
        });
        if (!token) throw new RetryError('RATE_LIMITED');
        await job.moveToDelayed(Date.now() + waitMs, token);
        throw new DelayedError();
      }
      case 'FORBIDDEN':
      case 'CHAT_NOT_FOUND': {
        const reason = err.kind === 'FORBIDDEN' ? 'BOT_REMOVED' : 'CHAT_NOT_FOUND';
        await markChatBroken(this.prisma.client, { chatId, reason, errorCode: err.kind });
        return this.fail(row, reason, chatId);
      }
      case 'UNAUTHORIZED':
      case 'BAD_REQUEST':
      case 'MIGRATED':
        return this.fail(row, err.kind, chatId);
      case 'NETWORK':
        // Timeout, reset or abort: Telegram may already have posted it. Never risk a second
        // message (lead decision). Only a connection that was never made is retried.
        if (!err.extra.notSent) return this.fail(row, 'DELIVERY_UNKNOWN', chatId);
        return this.retryLater(job, row, chatId, err);
      default:
        // SERVER, CONFLICT: try again with backoff; FAILED on the last attempt.
        return this.retryLater(job, row, chatId, err);
    }
  }

  private async retryLater(
    job: Job<NotifySendJobData>,
    row: NoticeRow,
    chatId: string,
    err: TelegramError,
  ): Promise<Outcome> {
    const attempt = job.attemptsMade + 1;
    const max = job.opts.attempts ?? NOTIFY_JOB_ATTEMPTS;
    if (attempt >= max) return this.fail(row, err.kind, chatId);
    await this.prisma.client.$transaction([
      this.prisma.client.chatNotification.updateMany({
        where: { id: row.id, status: 'SENDING' },
        data: { status: 'PENDING', reason: err.kind },
      }),
      this.prisma.client.generationChat.updateMany({
        where: { generationId: row.generationId, chatId },
        data: { lastErrorCode: err.kind, lastErrorAt: new Date() },
      }),
    ]);
    this.logger.warn({
      msg: 'Notice send failed; will retry',
      notificationId: row.id,
      kind: err.kind,
      attempt,
    });
    throw new RetryError(err.kind);
  }

  private async render(row: NoticeRow): Promise<string> {
    const resultsUrl = `${(this.env.WEB_ORIGIN ?? '').replace(/\/+$/, '')}/student/results`;
    if (row.kind === 'TEST' || !row.term) {
      return renderNotice({ kind: 'TEST', generationName: row.generation.name, resultsUrl });
    }
    if (row.kind === 'TERM_HIDDEN') {
      // No programs and no link in a hide notice: nothing more to read.
      return renderNotice({
        kind: 'TERM_HIDDEN',
        generationName: row.generation.name,
        term: { number: row.term.number, name: row.term.name, programs: [] },
        resultsUrl,
      });
    }
    const programs = await this.prisma.client.termProgram.findMany({
      where: { termId: row.term.id },
      select: {
        program: { select: { code: true, name: true } },
        classes: { select: { name: true } },
      },
    });
    return renderNotice({
      kind: row.kind,
      generationName: row.generation.name,
      term: {
        number: row.term.number,
        name: row.term.name,
        programs: programs.map((p) => ({
          code: p.program.code,
          name: p.program.name,
          classes: p.classes.map((c) => c.name),
        })),
      },
      resultsUrl,
    });
  }

  private async markSent(
    row: NoticeRow,
    chatId: string,
    text: string,
    messageId: string,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.client.$transaction(async (tx) => {
      await tx.chatNotification.updateMany({
        where: { id: row.id, status: 'SENDING' },
        data: {
          status: 'SENT',
          sentAt: now,
          chatId,
          text,
          externalMessageId: messageId,
          reason: null,
          attempts: { increment: 1 },
        },
      });
      await tx.generationChat.updateMany({
        where: { generationId: row.generationId, chatId },
        data: {
          lastSentAt: now,
          lastErrorCode: null,
          lastErrorAt: null,
          ...(row.kind === 'TEST' ? { verifiedAt: now } : {}),
        },
      });
      await tx.auditLog.create({ data: this.audit('notification.sent', row) });
    });
    this.logger.log({ msg: 'Notice sent', notificationId: row.id, kind: row.kind });
  }

  private async skip(row: NoticeRow, reason: string): Promise<Outcome> {
    await this.prisma.client.$transaction(async (tx) => {
      await tx.chatNotification.updateMany({
        where: { id: row.id, status: 'SENDING' },
        data: { status: 'SKIPPED', reason },
      });
      await tx.auditLog.create({ data: this.audit('notification.skipped', row, reason) });
    });
    this.logger.log({ msg: 'Notice skipped', notificationId: row.id, kind: row.kind, reason });
    return 'SKIPPED';
  }

  private async fail(row: NoticeRow, reason: string, chatId: string): Promise<Outcome> {
    const now = new Date();
    await this.prisma.client.$transaction(async (tx) => {
      await tx.chatNotification.updateMany({
        where: { id: row.id, status: { in: ['SENDING', 'PENDING'] } },
        data: { status: 'FAILED', reason },
      });
      await tx.generationChat.updateMany({
        where: { generationId: row.generationId, chatId },
        data: { lastErrorCode: reason, lastErrorAt: now },
      });
      await tx.auditLog.create({ data: this.audit('notification.failed', row, reason) });
    });
    this.logger.warn({ msg: 'Notice failed', notificationId: row.id, kind: row.kind, reason });
    return 'FAILED';
  }

  private audit(
    action: string,
    row: Pick<NoticeRow, 'id' | 'generationId' | 'termId' | 'kind'>,
    reason?: string,
  ): Prisma.AuditLogCreateInput {
    return {
      actorType: 'SYSTEM',
      action,
      // Same entity as group_chat.* entries: the generation. The notice id is in the metadata.
      entityType: 'generation',
      entityId: row.generationId,
      metadata: {
        notificationId: row.id,
        generationId: row.generationId,
        termId: row.termId,
        kind: row.kind,
        ...(reason ? { reason } : {}),
      },
    };
  }

  /**
   * Reconciles rows with the queue:
   *  - SENDING older than SENDING_STUCK_MS whose job is not active → FAILED INTERRUPTED (the send
   *    may or may not have reached Telegram; never risk a second message);
   *  - PENDING older than PENDING_ORPHAN_MS with no live job → re-enqueued.
   *
   * Why `createdAt` plus "job not active" is enough for SENDING, with no claimed-at column: a row
   * is SENDING only while `process()` runs for its job, and BullMQ keeps that job `active` (lock
   * renewed) for the whole run. A row SENDING whose job is not active (missing, completed,
   * failed, waiting after a stall) therefore has no sender, whatever its age; a run that started
   * a moment ago is still active and is skipped. The age check is only a grace period for the
   * moment between the claim and BullMQ's own state, and keeps the sweep off fresh rows.
   */
  async sweep(now = Date.now()): Promise<{ interrupted: number; requeued: number }> {
    const queue = this.queue;
    if (!queue) return { interrupted: 0, requeued: 0 };
    const db = this.prisma.client;
    let interrupted = 0;
    let requeued = 0;

    const stuck = await db.chatNotification.findMany({
      where: { status: 'SENDING', createdAt: { lt: new Date(now - SENDING_STUCK_MS) } },
      select: { id: true, generationId: true, termId: true, kind: true },
      take: 100,
    });
    for (const row of stuck) {
      const job = await queue.getJob(row.id);
      if (job && (await job.getState()) === 'active') continue;
      const done = await db.$transaction(async (tx) => {
        const updated = await tx.chatNotification.updateMany({
          where: { id: row.id, status: 'SENDING' },
          data: { status: 'FAILED', reason: 'INTERRUPTED' },
        });
        if (updated.count === 0) return false;
        await tx.auditLog.create({ data: this.audit('notification.failed', row, 'INTERRUPTED') });
        return true;
      });
      if (done) interrupted++;
    }

    const pending = await db.chatNotification.findMany({
      where: { status: 'PENDING', createdAt: { lt: new Date(now - PENDING_ORPHAN_MS) } },
      select: { id: true },
      take: 100,
    });
    for (const row of pending) {
      const job = await queue.getJob(row.id);
      const state = job ? await job.getState() : 'missing';
      if (LIVE_STATES.has(state)) continue;
      if (job) await job.remove();
      await queue.add(NOTIFY_SEND_JOB, { notificationId: row.id }, notifyJobOptions(row.id));
      requeued++;
    }

    if (interrupted || requeued) {
      this.logger.warn(`Notice sweep: ${interrupted} interrupted, ${requeued} re-queued`);
    }
    return { interrupted, requeued };
  }
}

/** Hands the job back to BullMQ for a retry with backoff. Carries an error kind only. */
class RetryError extends Error {
  constructor(kind: string) {
    super(`Notice not sent yet: ${kind}`);
  }
}

function errText(err: unknown): string {
  if (err instanceof TelegramError) return err.message;
  return err instanceof Error ? err.message : String(err);
}
