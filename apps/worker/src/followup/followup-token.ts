import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  FOLLOWUP_FALLBACK_TOKEN_TTL_MS,
  FOLLOWUP_TOKEN_MAX_TTL_MS,
  FOLLOWUP_TOKEN_SKEW_MS,
} from '@ssrs/shared';
import type { Redis } from 'ioredis';
import type { FollowupClient, SignInResult } from './followup.client.js';

/**
 * Their token in Redis (decisions.md FU13): kept until 60 s before `expiresAt` (10 min without
 * one, never more than 24 h), deleted on a 401. A short lock makes concurrent jobs (and workers) sign in once: the
 * others wait for the token the winner stores. The token is never logged.
 */
export const FOLLOWUP_TOKEN_KEY = 'ssrs:v1:followup:token';
export const FOLLOWUP_TOKEN_LOCK_KEY = 'ssrs:v1:followup:token:lock';
const LOCK_TTL_MS = 15_000;
const WAIT_STEP_MS = 100;

type TokenRedis = Pick<Redis, 'get' | 'set' | 'del' | 'eval'>;

export type TokenResult = { kind: 'OK'; token: string } | Exclude<SignInResult, { kind: 'OK' }>;

/**
 * TTL for a token: until `skew` before expiry (at most 24 h), or the fallback; null when already
 * too late.
 */
export function tokenTtlMs(expiresAt: number | null, now = Date.now()): number | null {
  if (expiresAt === null) return FOLLOWUP_FALLBACK_TOKEN_TTL_MS;
  const ttl = expiresAt - FOLLOWUP_TOKEN_SKEW_MS - now;
  return ttl > 0 ? Math.min(ttl, FOLLOWUP_TOKEN_MAX_TTL_MS) : null;
}

const RELEASE_LOCK = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const DELETE_IF_SAME = RELEASE_LOCK;

export class FollowupTokenStore {
  constructor(
    private readonly redis: TokenRedis,
    private readonly client: Pick<FollowupClient, 'signIn'>,
  ) {}

  /** A cached token, or a fresh one from B1. */
  async get(): Promise<TokenResult> {
    const cached = await this.redis.get(FOLLOWUP_TOKEN_KEY);
    if (cached) return { kind: 'OK', token: cached };
    return this.signIn();
  }

  /** After a 401: forgets `token` (only if still the cached one) and signs in again. */
  async refresh(token: string): Promise<TokenResult> {
    await this.redis.eval(DELETE_IF_SAME, 1, FOLLOWUP_TOKEN_KEY, token);
    return this.signIn();
  }

  /** Forgets `token` (only if still the cached one). */
  async forget(token: string): Promise<void> {
    await this.redis.eval(DELETE_IF_SAME, 1, FOLLOWUP_TOKEN_KEY, token);
  }

  private async signIn(): Promise<TokenResult> {
    const lockId = randomUUID();
    const deadline = Date.now() + LOCK_TTL_MS;
    for (;;) {
      const locked = await this.redis.set(FOLLOWUP_TOKEN_LOCK_KEY, lockId, 'PX', LOCK_TTL_MS, 'NX');
      if (locked === 'OK') break;
      // Another job is signing in: wait for its token.
      await sleep(WAIT_STEP_MS);
      const cached = await this.redis.get(FOLLOWUP_TOKEN_KEY);
      if (cached) return { kind: 'OK', token: cached };
      if (Date.now() > deadline) break; // the holder died; its lock expires on its own
    }
    try {
      // Someone may have stored one between our miss and the lock.
      const cached = await this.redis.get(FOLLOWUP_TOKEN_KEY);
      if (cached) return { kind: 'OK', token: cached };
      const result = await this.client.signIn();
      if (result.kind !== 'OK') return result;
      const ttl = tokenTtlMs(result.token.expiresAt);
      if (ttl !== null) {
        await this.redis.set(FOLLOWUP_TOKEN_KEY, result.token.token, 'PX', Math.ceil(ttl));
      }
      return { kind: 'OK', token: result.token.token };
    } finally {
      await this.redis
        .eval(RELEASE_LOCK, 1, FOLLOWUP_TOKEN_LOCK_KEY, lockId)
        .catch(() => undefined);
    }
  }
}
