import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import type { AuditEvent, AuditService } from '../audit/audit.service.js';
import type { RateLimiter } from '../auth/login-rate-limiter.js';
import type { ApiEnv } from '../config/env.js';
import { AuditBudget, IntegrationAuth, REFUSAL_AUDIT_PER_MINUTE } from './integration-auth.js';
import { generateApiKey, hashApiKey } from './integration-key.js';

const KEY = generateApiKey();

/** Redis down: the limiter lets everything through (fail open). */
const failOpen = { hit: () => Promise.resolve({ allowed: true }) } as unknown as RateLimiter;
/** Failures limited, but the once-a-minute audit bucket answers "allowed" (fails open). */
const failuresLimited = {
  hit: (bucket: string) =>
    Promise.resolve(
      bucket === 'integration:auth-fail'
        ? { allowed: false, retryAfterSeconds: 30 }
        : { allowed: true },
    ),
} as unknown as RateLimiter;

function setup(limiter: RateLimiter, clock: { t: number }) {
  const rows: AuditEvent[] = [];
  const audit = { record: (e: AuditEvent) => void rows.push(e) } as unknown as AuditService;
  const env = { INTEGRATION_API_KEY_HASHES: [hashApiKey(KEY)] } as unknown as ApiEnv;
  const auth = new IntegrationAuth(env, limiter, audit);
  auth.budget = new AuditBudget(REFUSAL_AUDIT_PER_MINUTE, 60_000, () => clock.t);
  return { auth, rows };
}

const req = (authorization?: string) =>
  ({
    headers: authorization ? { authorization } : {},
    ip: '203.0.113.9',
    method: 'GET',
    route: { path: '/api/v1/integration/students/:studentId' },
  }) as unknown as Request;

describe('IntegrationAuth refusal audit cap', () => {
  it('writes at most 30 auth.failed rows a minute when the limiter fails open', async () => {
    const clock = { t: 0 };
    const { auth, rows } = setup(failOpen, clock);
    for (let i = 0; i < 200; i++) {
      await expect(auth.authenticate(req(`Bearer ${generateApiKey()}`))).rejects.toMatchObject({
        status: 401,
      });
    }
    expect(rows).toHaveLength(30);
    expect(rows.every((r) => r.action === 'integration.auth.failed')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('ssrsk_');
    // A minute later the budget is full again, never more.
    clock.t += 60_000;
    for (let i = 0; i < 200; i++) await auth.authenticate(req()).catch(() => undefined);
    expect(rows).toHaveLength(60);
  });

  it('shares the cap with rate_limited rows', async () => {
    const { auth, rows } = setup(failuresLimited, { t: 0 });
    for (let i = 0; i < 100; i++) {
      await expect(auth.authenticate(req())).rejects.toMatchObject({ status: 429 });
    }
    // Only the process cap holds the rate_limited rows here.
    expect(rows).toHaveLength(30);
    expect(rows.every((r) => r.action === 'integration.rate_limited')).toBe(true);
  });

  it('the right key passes and writes nothing', async () => {
    const { auth, rows } = setup(failOpen, { t: 0 });
    const r = req(`Bearer ${KEY}`);
    await auth.authenticate(r);
    expect(r.integration).toEqual({ client: 'followup', keyId: hashApiKey(KEY).slice(0, 8) });
    expect(rows).toEqual([]);
  });
});

describe('AuditBudget', () => {
  it('refills continuously up to its capacity', () => {
    const clock = { t: 0 };
    const b = new AuditBudget(2, 60_000, () => clock.t);
    expect([b.take(), b.take(), b.take()]).toEqual([true, true, false]);
    clock.t = 30_000;
    expect([b.take(), b.take()]).toEqual([true, false]);
    clock.t = 10 * 60_000;
    expect([b.take(), b.take(), b.take()]).toEqual([true, true, false]);
  });
});
