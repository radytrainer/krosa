import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { isLinkCodeShape } from '@ssrs/shared';
import { Redis } from 'ioredis';
import { WORKER_ENV, type WorkerEnv } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { consumeLinkCode, markChatBroken, migrateChat } from './chat-link.js';
import { parseLinkCommand } from './link-command.js';
import {
  TELEGRAM_CLIENT,
  TelegramError,
  type TelegramClient,
  type TelegramMessage,
  type TelegramUpdate,
} from './telegram.client.js';

export const POLLER_LOCK_KEY = 'ssrs:v1:telegram:poller';
export const POLLER_OFFSET_KEY = 'ssrs:v1:telegram:offset';
export const LINK_ATTEMPTS_KEY_PREFIX = 'ssrs:v1:telegram:link-attempts:';
export const LINK_REPLY_KEY_PREFIX = 'ssrs:v1:telegram:link-reply:';

/** At most this many link attempts per chat per LINK_ATTEMPT_WINDOW_MS; after that, silence. */
export const LINK_MAX_ATTEMPTS = 5;
export const LINK_ATTEMPT_WINDOW_MS = 10 * 60_000;
/** At most one generic reply per chat in this window. */
export const LINK_REPLY_WINDOW_MS = 60_000;

/** Replies (plan §3.4). Only a successful link names a generation. */
export const REPLY_INVALID = 'This link code is not valid. Create a new one in Krosa.';
export const REPLY_CHAT_TAKEN = 'This group is already linked in Krosa.';
export const REPLY_PRIVATE = 'Use this command in the group you want to link.';
export const replyLinked = (generationName: string) =>
  `Linked to ${generationName.replace(/\s+/g, ' ').trim()}.`;

const ALLOWED_UPDATES = ['message', 'my_chat_member'];

const RENEW_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
/** INCR and, when the key has no expiry, PEXPIRE, atomically: a counter never lacks a TTL. */
const COUNT_SCRIPT = `local n = redis.call('incr', KEYS[1])
if redis.call('pttl', KEYS[1]) < 0 then redis.call('pexpire', KEYS[1], ARGV[1]) end
return n`;
const RELEASE_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1]) else return 0 end`;

/**
 * Long-polls `getUpdates` (no webhook, no public endpoint) while holding a Redis lock, so only one
 * poller runs across workers. Handles only: the link command, the `migrate_to_chat_id` service
 * message and `my_chat_member` (bot left/kicked). Every other update is ignored and never stored.
 * Logs carry ids and outcomes only: never message text, user names, chat titles or chat ids.
 */
@Injectable()
export class TelegramPoller implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(TelegramPoller.name);
  private readonly instanceId = randomUUID();
  private readonly shutdown = new AbortController();
  private loop: Promise<void> | undefined;
  private renewTimer: NodeJS.Timeout | undefined;
  private session: AbortController | undefined;
  private holdsLock = false;

  /** Overridable in tests. */
  timings = {
    lockTtlMs: 60_000,
    renewEveryMs: 20_000,
    lockRetryMs: 15_000,
    conflictBackoffMs: 30_000,
    errorBackoffMs: 5_000,
  };

  constructor(
    @Inject(WORKER_ENV) private readonly env: WorkerEnv,
    @Inject(TELEGRAM_CLIENT) private readonly client: TelegramClient | null,
    private readonly prisma: PrismaService,
  ) {}

  /** Own connection: closed only after the loop stopped (shared ones close earlier). */
  private redisClient: Redis | undefined;
  private get redis(): { client: Redis } {
    if (!this.redisClient) throw new Error('Poller Redis connection not open');
    return { client: this.redisClient };
  }

  /** True while this instance holds the poller lock (tests). */
  get polling(): boolean {
    return this.holdsLock;
  }

  onApplicationBootstrap(): void {
    if (!this.client || !this.env.TELEGRAM_BOT_USERNAME) {
      this.logger.log('Telegram bot not configured: not reading group commands');
      return;
    }
    this.redisClient = new Redis(this.env.REDIS_URL, {
      maxRetriesPerRequest: 2,
      connectionName: 'ssrs-worker-telegram',
    });
    this.redisClient.on('error', (err: Error) => this.logger.warn(`Redis error: ${err.message}`));
    this.loop = this.supervise(this.client, this.env.TELEGRAM_BOT_USERNAME);
  }

  async onApplicationShutdown(): Promise<void> {
    this.shutdown.abort();
    await this.loop;
    await this.redisClient?.quit().catch(() => this.redisClient?.disconnect());
  }

  private get stopped(): boolean {
    return this.shutdown.signal.aborted;
  }

  /** Runs the poller until shutdown; an unexpected error restarts it after a back-off. */
  private async supervise(client: TelegramClient, username: string): Promise<void> {
    while (!this.stopped) {
      try {
        await this.run(client, username);
        return;
      } catch (err) {
        if (this.stopped) return;
        this.logger.error(`Telegram poller error, restarting: ${errText(err)}`);
        await this.sleep(this.timings.errorBackoffMs);
      }
    }
  }

  private async run(client: TelegramClient, username: string): Promise<void> {
    // The configured username must be this token's bot, or link commands would never match.
    let me: { username?: string } | undefined;
    while (!this.stopped && !me) {
      try {
        me = await client.getMe(this.shutdown.signal);
      } catch (err) {
        if (this.stopped) return;
        this.logger.warn(`Telegram getMe failed: ${errText(err)}`);
        await this.sleep(this.timings.errorBackoffMs);
      }
    }
    if (!me) return;
    if (me.username?.toLowerCase() !== username.toLowerCase()) {
      this.logger.error('TELEGRAM_BOT_USERNAME is not the bot of TELEGRAM_BOT_TOKEN: not polling');
      return;
    }

    while (!this.stopped) {
      if (!(await this.acquire())) {
        await this.sleep(this.timings.lockRetryMs);
        continue;
      }
      this.logger.log('Telegram poller lock acquired');
      try {
        await this.pollWhileLocked(client, username);
      } catch (err) {
        // E.g. Redis unavailable for the offset: give the lock back, wait, then start again.
        if (!this.stopped) this.logger.warn(`Telegram polling interrupted: ${errText(err)}`);
      } finally {
        await this.release();
      }
      await this.sleep(this.timings.errorBackoffMs);
    }
  }

  private async acquire(): Promise<boolean> {
    try {
      const ok = await this.redis.client.set(
        POLLER_LOCK_KEY,
        this.instanceId,
        'PX',
        this.timings.lockTtlMs,
        'NX',
      );
      if (ok !== 'OK') return false;
    } catch (err) {
      this.logger.warn(`Poller lock unavailable: ${errText(err)}`);
      return false;
    }
    this.holdsLock = true;
    this.session = new AbortController();
    this.renewTimer = setInterval(() => void this.renew(), this.timings.renewEveryMs);
    this.renewTimer.unref();
    return true;
  }

  private async renew(): Promise<void> {
    try {
      const ok = await this.redis.client.eval(
        RENEW_SCRIPT,
        1,
        POLLER_LOCK_KEY,
        this.instanceId,
        String(this.timings.lockTtlMs),
      );
      if (ok === 1) return;
    } catch {
      // Treated as lost: better to stop than to poll twice.
    }
    this.logger.warn('Telegram poller lock lost: stopping polling');
    this.loseLock();
  }

  private loseLock(): void {
    this.holdsLock = false;
    clearInterval(this.renewTimer);
    this.session?.abort();
  }

  private async release(): Promise<void> {
    const held = this.holdsLock;
    this.loseLock();
    if (!held) return;
    await this.redis.client
      .eval(RELEASE_SCRIPT, 1, POLLER_LOCK_KEY, this.instanceId)
      .catch(() => undefined);
  }

  private async pollWhileLocked(client: TelegramClient, username: string): Promise<void> {
    const session = this.session;
    if (!session) return;
    while (!this.stopped && this.holdsLock) {
      const signal = AbortSignal.any([this.shutdown.signal, session.signal]);
      let updates: TelegramUpdate[];
      try {
        const stored = await this.redis.client.get(POLLER_OFFSET_KEY);
        const offset = stored ? Number(stored) : undefined;
        updates = await client.getUpdates(
          {
            offset: Number.isSafeInteger(offset) ? offset : undefined,
            timeoutS: this.env.TELEGRAM_POLL_TIMEOUT_S,
            allowedUpdates: ALLOWED_UPDATES,
          },
          signal,
        );
      } catch (err) {
        if (this.stopped || !this.holdsLock) return;
        if (err instanceof TelegramError && err.kind === 'CONFLICT') {
          // Another getUpdates or a webhook uses this bot.
          this.logger.warn(
            'Telegram getUpdates conflict (another poller or a webhook); backing off',
          );
          await this.sleep(this.timings.conflictBackoffMs);
        } else if (err instanceof TelegramError && err.kind === 'RATE_LIMITED') {
          await this.sleep((err.retryAfterS ?? 5) * 1000);
        } else {
          this.logger.warn(`Telegram getUpdates failed: ${errText(err)}`);
          await this.sleep(this.timings.errorBackoffMs);
        }
        continue;
      }

      for (const update of updates) {
        // Lost the lock: stop; the next holder starts again from the stored offset.
        if (this.stopped || !this.holdsLock) return;
        try {
          await this.handleUpdate(client, username, update);
        } catch (err) {
          this.logger.error({
            msg: 'Telegram update not handled',
            updateId: update.update_id,
            error: errText(err),
          });
        }
        await this.redis.client.set(POLLER_OFFSET_KEY, String(update.update_id + 1));
      }
      // Short polling (tests): do not spin.
      if (updates.length === 0 && this.env.TELEGRAM_POLL_TIMEOUT_S === 0) await this.sleep(200);
    }
  }

  /** Exposed for tests. */
  async handleUpdate(client: TelegramClient, username: string, update: TelegramUpdate) {
    const member = update.my_chat_member;
    if (member) {
      const status = member.new_chat_member.status;
      if (status === 'left' || status === 'kicked') {
        const linked = await markChatBroken(this.prisma.client, {
          chatId: String(member.chat.id),
          reason: 'BOT_REMOVED',
        });
        if (linked)
          this.logger.warn({ msg: 'Bot removed from a linked group', updateId: update.update_id });
      }
      return;
    }
    const message = update.message;
    if (!message || isForwarded(message)) return;
    if (message.migrate_to_chat_id !== undefined) {
      const moved = await migrateChat(this.prisma.client, {
        fromChatId: String(message.chat.id),
        toChatId: String(message.migrate_to_chat_id),
      });
      if (moved)
        this.logger.log({ msg: 'Linked group moved to a supergroup', updateId: update.update_id });
      return;
    }
    const command = parseLinkCommand(message.text, username);
    if (command.kind === 'none') return;
    await this.handleLink(client, message, command.code);
  }

  private async handleLink(client: TelegramClient, message: TelegramMessage, code: string) {
    const chatId = String(message.chat.id);
    const type = message.chat.type;
    if (type === 'private') {
      await this.replyThrottled(client, message, REPLY_PRIVATE);
      return;
    }
    if (type !== 'group' && type !== 'supergroup') return;

    const attemptsKey = `${LINK_ATTEMPTS_KEY_PREFIX}${chatId}`;
    const attempts = Number(
      await this.redis.client.eval(COUNT_SCRIPT, 1, attemptsKey, String(LINK_ATTEMPT_WINDOW_MS)),
    );
    if (attempts > LINK_MAX_ATTEMPTS) {
      this.logger.warn({ msg: 'Link attempts throttled for a group', attempts });
      return;
    }

    const result = isLinkCodeShape(code)
      ? await consumeLinkCode(this.prisma.client, { code, chatId })
      : ({ kind: 'invalid' } as const);
    if (result.kind === 'linked') {
      this.logger.log({ msg: 'Group linked', generationId: result.generationId });
      await this.reply(client, message, replyLinked(result.generationName));
      return;
    }
    this.logger.log({ msg: 'Link attempt refused', outcome: result.kind });
    await this.replyThrottled(
      client,
      message,
      result.kind === 'chat-taken' ? REPLY_CHAT_TAKEN : REPLY_INVALID,
    );
  }

  private async replyThrottled(client: TelegramClient, message: TelegramMessage, text: string) {
    const ok = await this.redis.client.set(
      `${LINK_REPLY_KEY_PREFIX}${message.chat.id}`,
      '1',
      'PX',
      LINK_REPLY_WINDOW_MS,
      'NX',
    );
    if (ok === 'OK') await this.reply(client, message, text);
  }

  private async reply(client: TelegramClient, message: TelegramMessage, text: string) {
    try {
      await client.sendMessage(
        { chatId: String(message.chat.id), text, replyToMessageId: message.message_id },
        this.shutdown.signal,
      );
    } catch (err) {
      this.logger.warn(`Link reply not sent: ${errText(err)}`);
    }
  }

  private sleep(ms: number): Promise<void> {
    const signal = this.shutdown.signal;
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

/** A forwarded message is never a command, whatever its text. */
export function isForwarded(message: TelegramMessage): boolean {
  return (
    message.forward_origin !== undefined ||
    message.forward_from !== undefined ||
    message.forward_from_chat !== undefined ||
    message.forward_date !== undefined
  );
}

function errText(err: unknown): string {
  if (err instanceof TelegramError) return err.message;
  return err instanceof Error ? err.message : String(err);
}
