import {
  TelegramClient,
  TelegramError,
  createTelegramClient,
  mapTelegramError,
  neverConnected,
} from './telegram.client.js';

const TOKEN = '123456:TEST-not-a-real-token';

function fakeFetch(status: number, payload: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

function client(f: typeof fetch) {
  return new TelegramClient({ token: TOKEN, apiBase: 'http://127.0.0.1:9', fetch: f });
}

async function errorOf(p: Promise<unknown>): Promise<TelegramError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof TelegramError) return err;
    throw err;
  }
  throw new Error('expected a TelegramError');
}

describe('mapTelegramError', () => {
  it.each([
    [429, { parameters: { retry_after: 7 } }, 'RATE_LIMITED'],
    [403, { description: 'Forbidden: bot was kicked' }, 'FORBIDDEN'],
    [400, { description: 'Bad Request: chat not found' }, 'CHAT_NOT_FOUND'],
    [
      400,
      { description: 'Bad Request: group upgraded', parameters: { migrate_to_chat_id: -1009 } },
      'MIGRATED',
    ],
    [400, { description: 'Bad Request: message is too long' }, 'BAD_REQUEST'],
    [401, { description: 'Unauthorized' }, 'UNAUTHORIZED'],
    [404, { description: 'Not Found' }, 'UNAUTHORIZED'],
    [409, { description: 'Conflict: terminated by other getUpdates request' }, 'CONFLICT'],
    [502, { description: 'Bad Gateway' }, 'SERVER'],
  ] as const)('HTTP %i → %s', (status, extra, kind) => {
    const err = mapTelegramError(
      'sendMessage',
      status,
      { ok: false, error_code: status, ...extra },
      TOKEN,
    );
    expect(err.kind).toBe(kind);
  });

  it('carries retry_after and the new chat id', () => {
    expect(
      mapTelegramError('sendMessage', 429, { ok: false, parameters: { retry_after: 7 } }, TOKEN)
        .retryAfterS,
    ).toBe(7);
    expect(
      mapTelegramError(
        'sendMessage',
        400,
        { ok: false, parameters: { migrate_to_chat_id: -1009 } },
        TOKEN,
      ).migrateToChatId,
    ).toBe('-1009');
  });

  it('removes the token from the description and never puts it in the message', () => {
    const err = mapTelegramError(
      'getMe',
      400,
      {
        ok: false,
        description: `Bad Request: token ${TOKEN} and 987654:AAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
      },
      TOKEN,
    );
    expect(err.message).toBe('Telegram getMe failed: BAD_REQUEST (HTTP 400)');
    expect(err.extra.description).not.toContain(TOKEN);
    expect(err.extra.description).not.toContain('AAAAAAAAAAAAAAAAAAAA');
  });
});

describe('TelegramClient', () => {
  it('returns the result on success', async () => {
    const me = await client(
      fakeFetch(200, { ok: true, result: { id: 1, is_bot: true, username: 'b' } }),
    ).getMe();
    expect(me.username).toBe('b');
  });

  it('maps an error response', async () => {
    const err = await errorOf(
      client(fakeFetch(403, { ok: false, error_code: 403, description: 'Forbidden' })).sendMessage({
        chatId: '-100',
        text: 'x',
      }),
    );
    expect(err.kind).toBe('FORBIDDEN');
  });

  it('hides network errors, whose text may contain the URL and token', async () => {
    const failing = (async (url: string) => {
      throw new TypeError(`fetch failed for ${url}`);
    }) as unknown as typeof fetch;
    const err = await errorOf(client(failing).getMe());
    expect(err.kind).toBe('NETWORK');
    expect(`${err.message} ${err.stack} ${JSON.stringify(err)}`).not.toContain(TOKEN);
    expect(err.cause).toBeUndefined();
  });

  it('sends plain text with no parse_mode', async () => {
    let sent: Record<string, unknown> = {};
    const capture = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 5, chat: { id: -1, type: 'group' } } }),
      );
    }) as unknown as typeof fetch;
    await client(capture).sendMessage({ chatId: '-1', text: '<b>x</b>', replyToMessageId: 3 });
    expect(sent['parse_mode']).toBeUndefined();
    expect(sent['text']).toBe('<b>x</b>');
    expect(sent['reply_parameters']).toEqual({ message_id: 3, allow_sending_without_reply: true });
  });

  it('sends parse_mode HTML only when asked, with link previews off', async () => {
    let sent: Record<string, unknown> = {};
    const capture = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 6, chat: { id: -1, type: 'group' } } }),
      );
    }) as unknown as typeof fetch;
    await client(capture).sendMessage({ chatId: '-1', text: '<b>x</b>', parseMode: 'HTML' });
    expect(sent['parse_mode']).toBe('HTML');
    expect(sent['link_preview_options']).toEqual({ is_disabled: true });
  });
});

describe('createTelegramClient', () => {
  const base = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: 'https://api.telegram.org' };

  it('is off without a token', () => {
    const log: string[] = [];
    const c = createTelegramClient(
      { ...base, NODE_ENV: 'production', TELEGRAM_BOT_TOKEN: undefined },
      (m) => log.push(m),
    );
    expect(c).toBeNull();
    expect(log).toEqual([]);
  });

  it('is off in production with an http WEB_ORIGIN, with one clear error and no token', () => {
    const log: string[] = [];
    const c = createTelegramClient(
      { ...base, NODE_ENV: 'production', WEB_ORIGIN: 'http://scores.example.edu' },
      (m) => log.push(m),
    );
    expect(c).toBeNull();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/WEB_ORIGIN/);
    expect(log[0]).toMatch(/https/);
    expect(log[0]).not.toContain(TOKEN);
  });

  it('is on in production with an https WEB_ORIGIN', () => {
    const log: string[] = [];
    const c = createTelegramClient(
      { ...base, NODE_ENV: 'production', WEB_ORIGIN: 'https://scores.example.edu' },
      (m) => log.push(m),
    );
    expect(c).toBeInstanceOf(TelegramClient);
    expect(log).toEqual([]);
  });

  it('allows http in test and development', () => {
    for (const NODE_ENV of ['test', 'development']) {
      const log: string[] = [];
      const c = createTelegramClient(
        { ...base, NODE_ENV, WEB_ORIGIN: 'http://localhost:3000' },
        (m) => log.push(m),
      );
      expect(c).toBeInstanceOf(TelegramClient);
      expect(log).toEqual([]);
    }
  });
});

const withCause = (cause: unknown) => Object.assign(new TypeError('fetch failed'), { cause });

describe('neverConnected', () => {
  it('is true only when no connection was made', () => {
    expect(neverConnected(withCause({ code: 'ECONNREFUSED' }))).toBe(true);
    expect(neverConnected(withCause({ code: 'ENOTFOUND' }))).toBe(true);
    expect(
      neverConnected(withCause({ errors: [{ code: 'ECONNREFUSED' }, { code: 'EHOSTUNREACH' }] })),
    ).toBe(true);
  });

  it('is false when the request may have been delivered', () => {
    expect(neverConnected(withCause({ code: 'ECONNRESET' }))).toBe(false);
    expect(neverConnected(withCause({ code: 'UND_ERR_SOCKET' }))).toBe(false);
    expect(
      neverConnected(withCause({ errors: [{ code: 'ECONNREFUSED' }, { code: 'ETIMEDOUT' }] })),
    ).toBe(false);
    expect(neverConnected(new DOMException('aborted', 'TimeoutError'))).toBe(false);
    expect(neverConnected(new Error('x'))).toBe(false);
  });

  it('a refused connection is a NETWORK error marked not sent', async () => {
    const refused = (async () => {
      throw withCause({ code: 'ECONNREFUSED' });
    }) as unknown as typeof fetch;
    const err = await errorOf(client(refused).sendMessage({ chatId: '-1', text: 'x' }));
    expect(err).toMatchObject({ kind: 'NETWORK' });
    expect(err.extra.notSent).toBe(true);
  });
});
