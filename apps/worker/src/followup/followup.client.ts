import {
  FOLLOWUP_LOGIN_PATH,
  FOLLOWUP_POST_PATH,
  FOLLOWUP_RETRY_AFTER_MAX_MS,
  FOLLOWUP_TIMEOUT_MS,
  followupBaseUrl,
} from '@ssrs/shared';

/**
 * HTTP client for the Follow-up system (docs/integration/follow-up-api.md B1–B3). Never follows a
 * redirect, abandons a request after 10 s, reads no response body except the sign-in answer, and
 * never puts the password, their token, a body or a header in an error message.
 */

/** How SSRS treats one answer (B3). */
export type FollowupOutcome =
  | { kind: 'SENT'; status: number }
  | { kind: 'UNAUTHORIZED'; status: 401 }
  | { kind: 'RETRY'; status: number | null; code: string; retryAfterMs: number | null }
  | { kind: 'PERMANENT'; status: number | null; code: string };

/** Classifies a status code (and Retry-After) per B3. */
export function classifyStatus(
  status: number,
  retryAfter: string | null,
  now = Date.now(),
): FollowupOutcome {
  if ((status >= 200 && status < 300) || status === 409) return { kind: 'SENT', status };
  if (status === 401) return { kind: 'UNAUTHORIZED', status: 401 };
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return {
      kind: 'RETRY',
      status,
      code: `HTTP_${status}`,
      retryAfterMs: parseRetryAfter(retryAfter, now),
    };
  }
  if (status >= 300 && status < 400) return { kind: 'PERMANENT', status, code: 'REDIRECT' };
  return { kind: 'PERMANENT', status, code: `HTTP_${status}` };
}

/** Retry-After as seconds or an HTTP date, capped at 1 hour; null when absent or unreadable. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  let ms: number;
  if (/^\d+$/.test(trimmed)) ms = Number(trimmed) * 1000;
  else {
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), FOLLOWUP_RETRY_AFTER_MAX_MS);
}

export interface FollowupToken {
  token: string;
  /** Epoch ms; null when the answer had no usable `expiresAt`. */
  expiresAt: number | null;
}

export type SignInResult =
  { kind: 'OK'; token: FollowupToken } | Exclude<FollowupOutcome, { kind: 'SENT' }>;

export interface FollowupClientOptions {
  baseUrl: string;
  username: string;
  password: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class FollowupClient {
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: FollowupClientOptions) {
    this.base = followupBaseUrl(opts.baseUrl);
    this.timeoutMs = opts.timeoutMs ?? FOLLOWUP_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** B1. Any non-2xx answer is classified like a post (401: wrong credentials). */
  async signIn(): Promise<SignInResult> {
    const res = await this.request(
      FOLLOWUP_LOGIN_PATH,
      {
        'Content-Type': 'application/json',
      },
      JSON.stringify({ username: this.opts.username, password: this.opts.password }),
    );
    if (res.kind !== 'RESPONSE') return res.outcome;
    const outcome = classifyStatus(res.response.status, res.response.headers.get('retry-after'));
    if (outcome.kind !== 'SENT' || res.response.status === 409) {
      await discard(res.response);
      if (outcome.kind === 'SENT')
        return { kind: 'RETRY', status: 409, code: 'LOGIN_BAD_RESPONSE', retryAfterMs: null };
      return outcome;
    }
    let body: unknown;
    try {
      const text = await readCapped(res.response, FOLLOWUP_LOGIN_BODY_MAX_BYTES);
      if (text === null) throw new Error('too large');
      body = JSON.parse(text);
    } catch {
      return {
        kind: 'RETRY',
        status: res.response.status,
        code: 'LOGIN_BAD_RESPONSE',
        retryAfterMs: null,
      };
    }
    const token = (body as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || token.length === 0 || token.length > 4096) {
      return {
        kind: 'RETRY',
        status: res.response.status,
        code: 'LOGIN_BAD_RESPONSE',
        retryAfterMs: null,
      };
    }
    const rawExpiry = (body as { expiresAt?: unknown }).expiresAt;
    const expiresAt = typeof rawExpiry === 'string' ? Date.parse(rawExpiry) : Number.NaN;
    return { kind: 'OK', token: { token, expiresAt: Number.isNaN(expiresAt) ? null : expiresAt } };
  }

  /** B2. The body is never read. */
  async post(token: string, idempotencyKey: string, payload: unknown): Promise<FollowupOutcome> {
    const res = await this.request(
      FOLLOWUP_POST_PATH,
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': idempotencyKey,
      },
      JSON.stringify(payload),
    );
    if (res.kind !== 'RESPONSE') return res.outcome;
    await discard(res.response);
    return classifyStatus(res.response.status, res.response.headers.get('retry-after'));
  }

  private async request(
    path: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<
    | { kind: 'RESPONSE'; response: Response }
    | { kind: 'ERROR'; outcome: FollowupOutcome & { kind: 'RETRY' } }
  > {
    try {
      const response = await this.fetchImpl(`${this.base}${path}`, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return { kind: 'RESPONSE', response };
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      const code = name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
      return { kind: 'ERROR', outcome: { kind: 'RETRY', status: null, code, retryAfterMs: null } };
    }
  }
}

/** Their sign-in answer is a token and a time: anything larger is refused unread. */
export const FOLLOWUP_LOGIN_BODY_MAX_BYTES = 16 * 1024;

/** The body as text, reading at most `max` bytes; null (and the rest cancelled) when larger. */
async function readCapped(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await discard(response);
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Frees the connection without reading the body into memory (post answers are never read). */
async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // already closed
  }
}
