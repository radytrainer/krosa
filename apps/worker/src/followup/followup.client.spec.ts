import { describe, expect, it } from 'vitest';
import { tokenTtlMs } from './followup-token.js';
import { classifyStatus, FollowupClient, parseRetryAfter } from './followup.client.js';

describe('classifyStatus (B3)', () => {
  it('2xx and 409 are sent', () => {
    for (const s of [200, 201, 202, 204, 409]) expect(classifyStatus(s, null).kind).toBe('SENT');
  });
  it('401 means the token is not valid', () => {
    expect(classifyStatus(401, null).kind).toBe('UNAUTHORIZED');
  });
  it('408, 425, 429 and 5xx are retried', () => {
    for (const s of [408, 425, 429, 500, 502, 503, 504]) {
      expect(classifyStatus(s, null)).toMatchObject({ kind: 'RETRY', code: `HTTP_${s}` });
    }
  });
  it('any other 4xx, and a redirect, is permanent', () => {
    for (const s of [400, 403, 404, 413, 422]) {
      expect(classifyStatus(s, null)).toMatchObject({ kind: 'PERMANENT', code: `HTTP_${s}` });
    }
    expect(classifyStatus(302, null)).toMatchObject({ kind: 'PERMANENT', code: 'REDIRECT' });
  });
});

describe('parseRetryAfter', () => {
  const now = Date.parse('2027-03-05T02:30:00Z');
  it('reads seconds and dates, capped at one hour', () => {
    expect(parseRetryAfter('30', now)).toBe(30_000);
    expect(parseRetryAfter('7200', now)).toBe(3_600_000);
    expect(parseRetryAfter('Fri, 05 Mar 2027 02:31:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter('Fri, 05 Mar 2027 02:00:00 GMT', now)).toBe(0);
  });
  it('ignores missing or unreadable values', () => {
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter('', now)).toBeNull();
  });
});

describe('tokenTtlMs (FU13)', () => {
  const now = 1_000_000;
  it('keeps a token until 60 s before expiry, 10 minutes without one', () => {
    expect(tokenTtlMs(now + 3_600_000, now)).toBe(3_540_000);
    expect(tokenTtlMs(null, now)).toBe(600_000);
    expect(tokenTtlMs(now + 30_000, now)).toBeNull();
  });

  it('never caches longer than 24 hours, whatever expiresAt says', () => {
    expect(tokenTtlMs(now + 30 * 86_400_000, now)).toBe(86_400_000);
    expect(tokenTtlMs(now + 86_400_000 + 60_000, now)).toBe(86_400_000);
    expect(tokenTtlMs(now + 86_400_000, now)).toBe(86_400_000 - 60_000);
  });
});

const fetchWith = (answer: (url: string, init: RequestInit) => Response | Promise<Response>) =>
  ((url: string, init: RequestInit) =>
    Promise.resolve(answer(url, init))) as unknown as typeof fetch;

describe('FollowupClient', () => {
  const opts = { baseUrl: 'https://fu.example.org/', username: 'ssrs', password: 'pw-secret-1' };

  it('posts with the bearer token and key, never following redirects', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const client = new FollowupClient({
      ...opts,
      fetchImpl: fetchWith((url, init) => {
        seen.push({ url, init });
        return new Response('{}', { status: 200 });
      }),
    });
    expect(await client.post('tok', 'rel.ID-1', { a: 1 })).toEqual({ kind: 'SENT', status: 200 });
    expect(seen[0]!.url).toBe('https://fu.example.org/api/ssrs/failing-students');
    expect(seen[0]!.init.redirect).toBe('manual');
    expect(seen[0]!.init.headers).toMatchObject({
      Authorization: 'Bearer tok',
      'Idempotency-Key': 'rel.ID-1',
    });
  });

  it('signs in and reads token and expiry', async () => {
    const client = new FollowupClient({
      ...opts,
      fetchImpl: fetchWith(
        () =>
          new Response(JSON.stringify({ token: 't1', expiresAt: '2027-03-01T09:15:30.000Z' }), {
            status: 200,
          }),
      ),
    });
    expect(await client.signIn()).toEqual({
      kind: 'OK',
      token: { token: 't1', expiresAt: Date.parse('2027-03-01T09:15:30.000Z') },
    });
  });

  it('a sign-in answer over 16 KB is refused unread', async () => {
    const big = JSON.stringify({ token: 'x'.repeat(20_000) });
    const variants: Record<string, string>[] = [{}, { 'content-length': String(big.length) }];
    for (const headers of variants) {
      const client = new FollowupClient({
        ...opts,
        fetchImpl: fetchWith(() => new Response(big, { status: 200, headers })),
      });
      expect(await client.signIn()).toMatchObject({ kind: 'RETRY', code: 'LOGIN_BAD_RESPONSE' });
    }
  });

  it('a post answer is never read: its body is cancelled', async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel: () => {
        cancelled = true;
      },
    });
    const client = new FollowupClient({
      ...opts,
      fetchImpl: fetchWith(() => new Response(body, { status: 200 })),
    });
    expect(await client.post('tok', 'k', {})).toEqual({ kind: 'SENT', status: 200 });
    expect(cancelled).toBe(true);
  });

  it('a sign-in answer without a token is retried later', async () => {
    const client = new FollowupClient({
      ...opts,
      fetchImpl: fetchWith(() => new Response('{}', { status: 200 })),
    });
    expect(await client.signIn()).toMatchObject({ kind: 'RETRY', code: 'LOGIN_BAD_RESPONSE' });
  });

  it('a timeout or a connection error is retried, with no secret in the outcome', async () => {
    const timeout = new FollowupClient({
      ...opts,
      timeoutMs: 20,
      fetchImpl: ((_url: string, init: RequestInit) =>
        new Promise((_, reject) =>
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason)),
        )) as unknown as typeof fetch,
    });
    expect(await timeout.post('tok', 'k', {})).toMatchObject({ kind: 'RETRY', code: 'TIMEOUT' });
    const refused = new FollowupClient({
      ...opts,
      fetchImpl: (() => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch,
    });
    const out = await refused.signIn();
    expect(out).toMatchObject({ kind: 'RETRY', code: 'NETWORK' });
    expect(JSON.stringify(out)).not.toContain(opts.password);
  });
});
