/**
 * Minimal Telegram Bot API client (fetch-based): getMe, getUpdates, sendMessage.
 *
 * The bot token is part of every Bot API URL, so this client never logs, throws or returns a
 * URL, a raw fetch error or a raw response body. Failures become a `TelegramError` whose message
 * names only the method, the error kind and the HTTP status; Telegram's description is kept,
 * with the token removed, on `description` for decisions, and is never put in the message.
 */

export type TelegramErrorKind =
  | 'RATE_LIMITED'
  | 'FORBIDDEN'
  | 'CHAT_NOT_FOUND'
  | 'MIGRATED'
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'SERVER'
  | 'NETWORK'
  | 'CONFLICT';

export class TelegramError extends Error {
  override readonly name = 'TelegramError';

  constructor(
    readonly kind: TelegramErrorKind,
    readonly method: string,
    readonly status: number | null,
    readonly extra: {
      retryAfterS?: number;
      migrateToChatId?: string;
      description?: string;
      aborted?: boolean;
      /**
       * NETWORK only: true when no connection was made (refused, DNS), so the request surely
       * did not reach Telegram. False when it may have been delivered (timeout, reset, abort).
       */
      notSent?: boolean;
    } = {},
  ) {
    super(`Telegram ${method} failed: ${kind}${status ? ` (HTTP ${status})` : ''}`);
  }

  get retryAfterS(): number | undefined {
    return this.extra.retryAfterS;
  }

  get migrateToChatId(): string | undefined {
    return this.extra.migrateToChatId;
  }
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
}

export interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  text?: string;
  /** Forwarded messages: never treated as commands. */
  forward_origin?: unknown;
  forward_from?: unknown;
  forward_from_chat?: unknown;
  forward_date?: number;
  migrate_to_chat_id?: number;
  migrate_from_chat_id?: number;
}

export interface TelegramChatMemberUpdated {
  chat: TelegramChat;
  new_chat_member: { status: string; user?: { id: number } };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  my_chat_member?: TelegramChatMemberUpdated;
}

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  username?: string;
}

export interface TelegramClientOptions {
  token: string;
  apiBase: string;
  /** Request timeout for calls other than getUpdates (ms). */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface ApiResponse<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

export class TelegramClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: TelegramClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  getMe(signal?: AbortSignal): Promise<TelegramUser> {
    return this.call<TelegramUser>('getMe', {}, { signal });
  }

  getUpdates(
    params: { offset?: number; timeoutS: number; allowedUpdates: string[] },
    signal?: AbortSignal,
  ): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>(
      'getUpdates',
      {
        ...(params.offset !== undefined ? { offset: params.offset } : {}),
        timeout: params.timeoutS,
        allowed_updates: params.allowedUpdates,
      },
      { signal, timeoutMs: params.timeoutS * 1000 + 10_000 },
    );
  }

  /**
   * Plain text unless `parseMode` is given. Only notices use it (`'HTML'`, rendered and escaped
   * by `renderNotice`); replies to commands stay plain text, so nothing in them is markup.
   */
  sendMessage(
    params: { chatId: string; text: string; replyToMessageId?: number; parseMode?: 'HTML' },
    signal?: AbortSignal,
  ): Promise<{ message_id: number; chat: TelegramChat }> {
    return this.call(
      'sendMessage',
      {
        chat_id: params.chatId,
        text: params.text,
        ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
        link_preview_options: { is_disabled: true },
        ...(params.replyToMessageId !== undefined
          ? {
              reply_parameters: {
                message_id: params.replyToMessageId,
                allow_sending_without_reply: true,
              },
            }
          : {}),
      },
      { signal },
    );
  }

  private async call<T>(
    method: string,
    body: Record<string, unknown>,
    opts: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.options.apiBase}/bot${this.options.token}/${method}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        },
      );
    } catch (err) {
      // Raw fetch errors may carry the URL (and so the token): never pass them on. Only the
      // connection error code is read, to tell "never connected" from "maybe delivered".
      throw new TelegramError('NETWORK', method, null, {
        aborted: opts.signal?.aborted === true,
        notSent: neverConnected(err),
      });
    }

    let payload: ApiResponse<T> | undefined;
    try {
      payload = (await response.json()) as ApiResponse<T>;
    } catch {
      payload = undefined;
    }
    if (response.ok && payload?.ok) return payload.result as T;
    throw mapTelegramError(method, response.status, payload, this.options.token);
  }
}

/** Errors that happen before any byte of the request can reach the server. */
const NEVER_CONNECTED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/**
 * True only when every connection attempt failed before connecting. Reads `cause.code` (undici)
 * and, for several addresses, `cause.errors[].code`. Anything else counts as "maybe delivered".
 * Exported for unit tests.
 */
export function neverConnected(err: unknown): boolean {
  const cause = (err as { cause?: unknown } | null)?.cause as
    { code?: unknown; errors?: unknown } | undefined;
  if (!cause || typeof cause !== 'object') return false;
  if (typeof cause.code === 'string') return NEVER_CONNECTED_CODES.has(cause.code);
  if (Array.isArray(cause.errors) && cause.errors.length > 0) {
    return cause.errors.every(
      (e) =>
        typeof (e as { code?: unknown })?.code === 'string' &&
        NEVER_CONNECTED_CODES.has((e as { code: string }).code),
    );
  }
  return false;
}

/** Telegram's error response → a typed error. Exported for unit tests. */
export function mapTelegramError(
  method: string,
  status: number,
  payload: ApiResponse<unknown> | undefined,
  token: string,
): TelegramError {
  const code = payload?.error_code ?? status;
  const description = sanitize(payload?.description ?? '', token);
  const params = payload?.parameters ?? {};
  const extra = { description };

  if (params.migrate_to_chat_id !== undefined) {
    return new TelegramError('MIGRATED', method, code, {
      ...extra,
      migrateToChatId: String(params.migrate_to_chat_id),
    });
  }
  if (code === 429) {
    const retry = Number(params.retry_after);
    return new TelegramError('RATE_LIMITED', method, code, {
      ...extra,
      retryAfterS: Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) : 5,
    });
  }
  if (code === 401 || code === 404) return new TelegramError('UNAUTHORIZED', method, code, extra);
  if (code === 403) return new TelegramError('FORBIDDEN', method, code, extra);
  if (code === 409) return new TelegramError('CONFLICT', method, code, extra);
  if (code === 400 && /chat not found/i.test(description)) {
    return new TelegramError('CHAT_NOT_FOUND', method, code, extra);
  }
  if (code >= 400 && code < 500) return new TelegramError('BAD_REQUEST', method, code, extra);
  return new TelegramError('SERVER', method, code || null, extra);
}

function sanitize(text: string, token: string): string {
  let out = text.slice(0, 300);
  if (token) out = out.split(token).join('[REDACTED]');
  // A token-shaped value of any bot (defence in depth).
  return out.replace(/\d{5,20}:[A-Za-z0-9_-]{20,}/g, '[REDACTED]');
}

/** Nest provider token: a `TelegramClient`, or null when no bot token is configured. */
export const TELEGRAM_CLIENT = Symbol('TELEGRAM_CLIENT');

/**
 * The client, or null when the feature is off: no bot token, or (outside development and test)
 * a WEB_ORIGIN that is not https, since notices link to it. That case logs one error naming the
 * variable (never the token); notices are then SKIPPED NOT_CONFIGURED and the poller stays off.
 */
export function createTelegramClient(
  env: {
    NODE_ENV: string;
    TELEGRAM_BOT_TOKEN?: string | undefined;
    TELEGRAM_API_BASE: string;
    WEB_ORIGIN?: string | undefined;
  },
  logError: (message: string) => void,
): TelegramClient | null {
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  const relaxed = env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  if (!relaxed && !/^https:\/\//i.test(env.WEB_ORIGIN ?? '')) {
    logError(
      'Telegram notices are off: WEB_ORIGIN must be an https:// URL outside development and test (notices link to it).',
    );
    return null;
  }
  return new TelegramClient({ token: env.TELEGRAM_BOT_TOKEN, apiBase: env.TELEGRAM_API_BASE });
}
