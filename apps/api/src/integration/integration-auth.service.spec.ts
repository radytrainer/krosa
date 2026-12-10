import { UnauthorizedException } from '@nestjs/common';
import type { AuditService } from '../audit/audit.service.js';
import type { BotLoginLockout } from '../auth/login-lockout.js';
import type { RateLimiter, RateLimitRule } from '../auth/login-rate-limiter.js';
import type { PasswordService } from '../auth/password.service.js';
import {
  RateLimitedException,
  TemporarilyUnavailableException,
} from '../common/rate-limited.exception.js';
import type { PrismaService } from '../infra/prisma.service.js';
import {
  BOT_LOGIN_UNAVAILABLE_RETRY_SECONDS,
  botLoginSubject,
  IntegrationAuthService,
} from './integration-auth.service.js';
import type { IntegrationTokenService } from './integration-token.service.js';

/** Fixed-window counters in memory, like RateLimiter in Redis. */
function memoryLimiter() {
  const counts = new Map<string, number>();
  return {
    counts,
    hit: (bucket: string, subject: string, rule: RateLimitRule) => {
      const key = `${bucket}:${subject}`;
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return Promise.resolve(
        n > rule.limit
          ? { allowed: false as const, retryAfterSeconds: rule.windowSeconds }
          : { allowed: true as const },
      );
    },
  };
}

const meta = (ip: string) => ({ ip, userAgent: null, requestId: null });

const BOT = {
  id: 'bot-1',
  username: 'followup',
  role: 'BOT',
  status: 'ACTIVE',
  passwordHash: 'hash',
};
const RIGHT = 'right-password-for-tests';

interface Faults {
  /** Buckets whose Redis call fails (the limiter lets the request through, flagged). */
  limiterDown?: string[];
  lockoutDown?: boolean;
}

function service(faults: Faults = {}) {
  const memory = memoryLimiter();
  const limiter = {
    counts: memory.counts,
    hit: (bucket: string, subject: string, rule: RateLimitRule) =>
      faults.limiterDown?.includes(bucket)
        ? Promise.resolve({ allowed: true as const, unavailable: true as const })
        : memory.hit(bucket, subject, rule),
  };
  const tx = {
    $queryRaw: () => Promise.resolve([]),
    user: {
      findUnique: () => Promise.resolve(BOT),
      update: () => Promise.resolve(BOT),
    },
  };
  const prisma = {
    client: {
      user: { findUnique: () => Promise.resolve(BOT) },
      $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  } as unknown as PrismaService;
  const passwords = {
    verify: vi.fn<(hash: string, password: string) => Promise<boolean>>((_hash, password) =>
      Promise.resolve(password === RIGHT),
    ),
    verifyDummy: vi.fn<() => Promise<boolean>>(() => Promise.resolve(false)),
  } as unknown as PasswordService;
  // No lockout here: this test is about the rate-limit buckets only.
  const lockout = {
    check: () => Promise.resolve({ state: faults.lockoutDown ? 'unavailable' : 'open' }),
    recordFailure: () => Promise.resolve(),
    clear: () => Promise.resolve(),
  } as unknown as BotLoginLockout;
  const tokens = {
    issue: vi.fn<() => Promise<unknown>>(() =>
      Promise.resolve({
        token: 'ssrsb_x',
        tokenId: 't1',
        expiresAt: new Date('2027-06-01T00:00:00.000Z'),
        supersededIds: [],
      }),
    ),
  } as unknown as IntegrationTokenService;
  const records: unknown[] = [];
  const audit = {
    record: (event: unknown) => {
      records.push(event);
      return Promise.resolve();
    },
  } as unknown as AuditService;
  const svc = new IntegrationAuthService(
    prisma,
    passwords,
    limiter as unknown as RateLimiter,
    lockout,
    tokens,
    audit,
  );
  return { svc, limiter, passwords, tokens, records };
}

describe('bot sign-in budgets (review M3)', () => {
  it('keys the per-username budget by username and address', () => {
    expect(botLoginSubject('FollowUp', '10.0.0.1')).toBe(botLoginSubject('followup', '10.0.0.1'));
    expect(botLoginSubject('followup', '10.0.0.1')).not.toBe(
      botLoginSubject('followup', '10.0.0.2'),
    );
  });

  it("other addresses' attempts never block a valid sign-in", async () => {
    const { svc } = service();
    // Attackers on two addresses exhaust their own budgets for this username.
    for (const ip of ['198.51.100.7', '198.51.100.8']) {
      for (let i = 0; i < 5; i++) {
        await expect(
          svc.login({ username: 'followup', password: `wrong-${i}` }, meta(ip)),
        ).rejects.toBeInstanceOf(UnauthorizedException);
      }
      await expect(
        svc.login({ username: 'followup', password: 'wrong-x' }, meta(ip)),
      ).rejects.toBeInstanceOf(RateLimitedException);
    }
    // The real bot, from its own address, still signs in.
    await expect(
      svc.login({ username: 'followup', password: RIGHT }, meta('203.0.113.5')),
    ).resolves.toMatchObject({ token: 'ssrsb_x', tokenType: 'Bearer' });
  });

  it('still limits one address to 5 sign-ins a minute for a username', async () => {
    const { svc } = service();
    for (let i = 0; i < 5; i++) {
      await svc.login({ username: 'followup', password: RIGHT }, meta('203.0.113.5'));
    }
    await expect(
      svc.login({ username: 'followup', password: RIGHT }, meta('203.0.113.5')),
    ).rejects.toBeInstanceOf(RateLimitedException);
  });
});

describe('bot sign-in fails closed without Redis', () => {
  it.each([
    ['the address limiter', { limiterDown: ['botlogin:ip'] }],
    ['the lockout', { lockoutDown: true }],
    ['the username limiter', { limiterDown: ['botlogin:id'] }],
  ] as [string, Faults][])(
    '503 + Retry-After when %s cannot answer, before any password check',
    async (_label, faults) => {
      const { svc, passwords, tokens, records } = service(faults);
      const err = await svc
        .login({ username: 'followup', password: RIGHT }, meta('203.0.113.5'))
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(TemporarilyUnavailableException);
      expect((err as TemporarilyUnavailableException).getStatus()).toBe(503);
      expect((err as TemporarilyUnavailableException).retryAfterSeconds).toBe(
        BOT_LOGIN_UNAVAILABLE_RETRY_SECONDS,
      );
      expect((err as TemporarilyUnavailableException).getResponse()).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(passwords.verify).not.toHaveBeenCalled();
      expect(passwords.verifyDummy).not.toHaveBeenCalled();
      expect(tokens.issue).not.toHaveBeenCalled();
      expect(records).toEqual([
        expect.objectContaining({
          action: 'bot.login.failure',
          metadata: { reason: 'RATE_LIMIT_UNAVAILABLE' },
        }),
      ]);
      expect(JSON.stringify(records)).not.toContain('followup');
      expect((records[0] as { actorUserId?: unknown }).actorUserId).toBeUndefined();
    },
  );
});
