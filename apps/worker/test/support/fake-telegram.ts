/**
 * Fake Telegram Bot API server for tests (worker integration tests and e2e). Depends on node:http
 * only. Never use a real token: use a fake such as `123456:TEST-not-a-real-token`.
 *
 * API
 * ---
 *   const tg = await FakeTelegram.start({ token, botUsername });   // listens on 127.0.0.1:<random>
 *   tg.apiBase                     // set as TELEGRAM_API_BASE, e.g. "http://127.0.0.1:53121"
 *   tg.pushUpdate(update)          // queue an update for getUpdates; returns its update_id
 *   tg.sent                        // captured sendMessage calls: { chatId, text, replyToMessageId, messageId, body }
 *   tg.calls                       // every request: { method, tokenOk }
 *   tg.failNext(method, error, times = 1)
 *                                  // script the next `times` calls of `method` to fail with
 *                                  // { status, description?, retryAfter?, migrateToChatId?, drop? }
 *                                  // (drop: close the socket unanswered; a dropped sendMessage
 *                                  // is still captured in `sent`, as if Telegram had posted it)
 *   await tg.waitForSends(n, timeoutMs?)        // resolves with `sent` once it has n entries
 *   await tg.waitFor(() => boolean, timeoutMs?) // polls a condition every 25 ms
 *   tg.reset()                     // clears updates, sends, calls and scripted errors
 *   await tg.close()
 *
 * Update builders (static, no update_id; pass to pushUpdate):
 *   FakeTelegram.command({ chatId, text, type? = 'supergroup', messageId? })
 *   FakeTelegram.botRemoved({ chatId, status? = 'kicked' })
 *   FakeTelegram.migrated({ fromChatId, toChatId })
 *   FakeTelegram.forwarded({ chatId, text })    // a forwarded copy of a command
 *
 * Endpoints: POST /bot<token>/getMe | getUpdates | sendMessage (JSON bodies). A wrong token gets
 * 401 like Telegram. getUpdates follows Telegram: updates with update_id < offset are confirmed
 * and dropped; with none pending it waits up to `timeout` seconds (capped at 5) for a push.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeTelegramOptions {
  token: string;
  botUsername: string;
  botId?: number;
  /** 0 (default): a random free port. */
  port?: number;
}

export interface ScriptedError {
  status: number;
  description?: string;
  /** 429: seconds to wait (parameters.retry_after). */
  retryAfter?: number;
  /** 400 after a supergroup upgrade (parameters.migrate_to_chat_id). */
  migrateToChatId?: number;
  /**
   * Close the connection without answering (status ignored). For sendMessage the message still
   * counts as posted (captured in `sent`), like a reply lost after Telegram accepted it.
   */
  drop?: boolean;
}

export interface CapturedSend {
  chatId: string;
  text: string;
  replyToMessageId: number | null;
  messageId: number;
  /** `parse_mode` as sent ('HTML' for notices), or null for plain text. */
  parseMode: string | null;
  body: Record<string, unknown>;
}

export type FakeChatType = 'private' | 'group' | 'supergroup' | 'channel';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Update = Record<string, any> & { update_id: number };

export class FakeTelegram {
  readonly sent: CapturedSend[] = [];
  readonly calls: { method: string; tokenOk: boolean }[] = [];
  private updates: Update[] = [];
  private nextUpdateId = 1000;
  private nextMessageId = 1;
  private readonly errors = new Map<string, ScriptedError[]>();
  private waiters = new Set<() => void>();

  private constructor(
    private readonly server: Server,
    private readonly options: FakeTelegramOptions,
  ) {}

  static async start(options: FakeTelegramOptions): Promise<FakeTelegram> {
    let fake: FakeTelegram | undefined;
    const server = createServer((req, res) => void fake!.handle(req, res));
    fake = new FakeTelegram(server, options);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
    });
    return fake;
  }

  get apiBase(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  pushUpdate(update: Record<string, unknown>): number {
    const id = this.nextUpdateId++;
    this.updates.push({ ...update, update_id: id });
    this.wake();
    return id;
  }

  failNext(method: string, error: ScriptedError, times = 1): void {
    const list = this.errors.get(method) ?? [];
    for (let i = 0; i < times; i++) list.push(error);
    this.errors.set(method, list);
  }

  reset(): void {
    this.updates = [];
    this.sent.length = 0;
    this.calls.length = 0;
    this.errors.clear();
  }

  async waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
    const started = Date.now();
    while (!condition()) {
      if (Date.now() - started > timeoutMs) throw new Error('FakeTelegram.waitFor timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async waitForSends(count: number, timeoutMs = 10_000): Promise<CapturedSend[]> {
    await this.waitFor(() => this.sent.length >= count, timeoutMs);
    return this.sent;
  }

  async close(): Promise<void> {
    this.wake();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  // --- Update builders -------------------------------------------------------------------------

  static command(input: {
    chatId: number;
    text: string;
    type?: FakeChatType;
    messageId?: number;
  }): Record<string, unknown> {
    return {
      message: {
        message_id: input.messageId ?? Math.floor(Math.random() * 1e6),
        date: Math.floor(Date.now() / 1000),
        chat: { id: input.chatId, type: input.type ?? 'supergroup', title: 'Test group' },
        from: { id: 42, is_bot: false, first_name: 'Tester' },
        text: input.text,
        entities: [
          { type: 'bot_command', offset: 0, length: input.text.split(/\s/, 1)[0]!.length },
        ],
      },
    };
  }

  static forwarded(input: { chatId: number; text: string }): Record<string, unknown> {
    const update = FakeTelegram.command({ chatId: input.chatId, text: input.text }) as {
      message: Record<string, unknown>;
    };
    update.message['forward_origin'] = {
      type: 'hidden_user',
      sender_user_name: 'Someone',
      date: 1,
    };
    update.message['forward_date'] = 1;
    return update;
  }

  static botRemoved(input: { chatId: number; status?: 'left' | 'kicked' }) {
    return {
      my_chat_member: {
        chat: { id: input.chatId, type: 'supergroup', title: 'Test group' },
        from: { id: 42, is_bot: false, first_name: 'Tester' },
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: 'member', user: { id: 1, is_bot: true } },
        new_chat_member: { status: input.status ?? 'kicked', user: { id: 1, is_bot: true } },
      },
    };
  }

  static migrated(input: { fromChatId: number; toChatId: number }) {
    return {
      message: {
        message_id: Math.floor(Math.random() * 1e6),
        date: Math.floor(Date.now() / 1000),
        chat: { id: input.fromChatId, type: 'group', title: 'Test group' },
        migrate_to_chat_id: input.toChatId,
      },
    };
  }

  // --- Server ----------------------------------------------------------------------------------

  private wake(): void {
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(req.url ?? '');
    const body = await readBody(req);
    if (!match) return send(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
    const [, token, method] = match as unknown as [string, string, string];
    const tokenOk = token === this.options.token;
    this.calls.push({ method, tokenOk });
    if (!tokenOk)
      return send(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });

    const scripted = this.errors.get(method)?.shift();
    if (scripted?.drop) {
      if (method === 'sendMessage') this.capture(body);
      res.socket?.destroy();
      return;
    }
    if (scripted) {
      const parameters: Record<string, number> = {};
      if (scripted.retryAfter !== undefined) parameters['retry_after'] = scripted.retryAfter;
      if (scripted.migrateToChatId !== undefined) {
        parameters['migrate_to_chat_id'] = scripted.migrateToChatId;
      }
      return send(res, scripted.status, {
        ok: false,
        error_code: scripted.status,
        description: scripted.description ?? defaultDescription(scripted.status),
        ...(Object.keys(parameters).length ? { parameters } : {}),
      });
    }

    switch (method) {
      case 'getMe':
        return send(res, 200, {
          ok: true,
          result: {
            id: this.options.botId ?? 123456,
            is_bot: true,
            first_name: 'Krosa Test',
            username: this.options.botUsername,
          },
        });
      case 'getUpdates':
        return this.getUpdates(res, body);
      case 'sendMessage': {
        const messageId = this.capture(body);
        return send(res, 200, {
          ok: true,
          result: {
            message_id: messageId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: Number(body['chat_id']), type: 'supergroup' },
            text: body['text'],
          },
        });
      }
      default:
        return send(res, 404, { ok: false, error_code: 404, description: 'Not Found: method' });
    }
  }

  private capture(body: Record<string, unknown>): number {
    const messageId = this.nextMessageId++;
    const reply = body['reply_parameters'] as { message_id?: number } | undefined;
    this.sent.push({
      chatId: String(body['chat_id']),
      text: String(body['text'] ?? ''),
      replyToMessageId:
        reply?.message_id ?? (body['reply_to_message_id'] as number | undefined) ?? null,
      messageId,
      parseMode: typeof body['parse_mode'] === 'string' ? body['parse_mode'] : null,
      body,
    });
    return messageId;
  }

  private async getUpdates(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
    const offset = typeof body['offset'] === 'number' ? body['offset'] : undefined;
    if (offset !== undefined) this.updates = this.updates.filter((u) => u.update_id >= offset);
    const timeoutS = Math.min(Number(body['timeout'] ?? 0) || 0, 5);
    if (this.updates.length === 0 && timeoutS > 0) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, timeoutS * 1000);
        this.waiters.add(done);
      });
    }
    if (res.destroyed) return;
    send(res, 200, { ok: true, result: this.updates.slice(0, 100) });
  }
}

function defaultDescription(status: number): string {
  switch (status) {
    case 400:
      return 'Bad Request: chat not found';
    case 403:
      return 'Forbidden: bot was kicked from the supergroup chat';
    case 409:
      return 'Conflict: terminated by other getUpdates request';
    case 429:
      return 'Too Many Requests: retry later';
    default:
      return 'Internal Server Error';
  }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return Object.fromEntries(new URLSearchParams(raw));
  }
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}
