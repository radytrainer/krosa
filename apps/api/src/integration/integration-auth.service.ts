import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { BotLoginLockout } from '../auth/login-lockout.js';
import { RateLimiter, type RateLimitRule } from '../auth/login-rate-limiter.js';
import { PasswordService } from '../auth/password.service.js';
import {
  RateLimitedException,
  TemporarilyUnavailableException,
} from '../common/rate-limited.exception.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import { IntegrationTokenService } from './integration-token.service.js';
import type { BotLoginDto, BotLoginResponse } from './integration.dto.js';

/** Contract A8. */
export const BOT_LOGIN_LIMITS = {
  perIp: { limit: 10, windowSeconds: 60 },
  perUsername: { limit: 5, windowSeconds: 60 },
} satisfies Record<string, RateLimitRule>;

/** The per-username budget's subject: the username (case-insensitive) together with the address. */
export function botLoginSubject(username: string, ip: string): string {
  return `${username.toLowerCase()}\n${ip}`;
}

/** One answer for unknown, wrong password, not a bot and disabled (contract A2). */
const INVALID_CREDENTIALS = {
  code: 'INVALID_CREDENTIALS',
  message: 'Invalid username or password',
} as const;

const tooManyAttempts = (retryAfterSeconds: number) =>
  new RateLimitedException(
    retryAfterSeconds,
    'RATE_LIMITED',
    'Too many sign-in attempts. Try again later.',
  );

/** Retry-After of the fail-closed 503 when Redis cannot answer. */
export const BOT_LOGIN_UNAVAILABLE_RETRY_SECONDS = 30;

type FailureReason = 'UNKNOWN_ACCOUNT' | 'NOT_A_BOT' | 'WRONG_PASSWORD' | 'ACCOUNT_DISABLED';

/**
 * POST /integration/auth/login (decisions.md FU1–FU4). The bot's own budgets and lockout
 * (username + IP, in Redis); never `users.locked_until` or `failed_login_count`. The password and
 * the token are never logged or audited.
 */
@Injectable()
export class IntegrationAuthService {
  private readonly logger = new Logger(IntegrationAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly limiter: RateLimiter,
    private readonly lockout: BotLoginLockout,
    private readonly tokens: IntegrationTokenService,
    private readonly audit: AuditService,
  ) {}

  async login(dto: BotLoginDto, meta: RequestMeta): Promise<BotLoginResponse> {
    const username = dto.username.trim();
    if (username.length === 0) throw new UnauthorizedException(INVALID_CREDENTIALS);

    const ip = meta.ip ?? 'unknown';
    // Fail closed (unlike the website): without Redis there is no rate limit and no lockout, so
    // no password is checked and no token issued until it is back.
    const byIp = await this.limiter.hit('botlogin:ip', ip, BOT_LOGIN_LIMITS.perIp);
    if (byIp.allowed && byIp.unavailable) throw await this.unavailable(meta);
    if (!byIp.allowed) throw tooManyAttempts(byIp.retryAfterSeconds);
    // Before the username budget: a locked address must not use up the bot's own attempts.
    const lock = await this.lockout.check(username, ip);
    if (lock.state === 'unavailable') throw await this.unavailable(meta);
    if (lock.state === 'locked') throw tooManyAttempts(lock.retryAfterSeconds);
    // Per username AND address: requests from elsewhere can never use up the bot's own budget,
    // so a valid sign-in cannot be blocked by someone else (review M3).
    const byName = await this.limiter.hit(
      'botlogin:id',
      botLoginSubject(username, ip),
      BOT_LOGIN_LIMITS.perUsername,
    );
    if (byName.allowed && byName.unavailable) throw await this.unavailable(meta);
    if (!byName.allowed) throw tooManyAttempts(byName.retryAfterSeconds);

    // `username` is citext: the lookup is case-insensitive.
    const user = await this.prisma.client.user.findUnique({ where: { username } });
    if (!user || user.role !== 'BOT') {
      // Same work as a wrong password, so timing does not tell accounts apart.
      await this.passwords.verifyDummy(dto.password);
      throw await this.fail(username, ip, user ? 'NOT_A_BOT' : 'UNKNOWN_ACCOUNT', null, meta);
    }
    const now = new Date();
    if (!(await this.passwords.verify(user.passwordHash, dto.password))) {
      throw await this.fail(username, ip, 'WRONG_PASSWORD', user.id, meta);
    }
    // Only now: a status answer would otherwise help someone guessing.
    if (user.status !== 'ACTIVE') {
      throw await this.fail(username, ip, 'ACCOUNT_DISABLED', user.id, meta, false);
    }

    const issued = await this.prisma.client.$transaction(async (tx) => {
      // Serializes sign-ins of this bot: the 2-token rule holds under concurrency.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
      // Re-read under the lock: a disable or password reset that committed meanwhile wins.
      const locked = await tx.user.findUnique({ where: { id: user.id } });
      if (
        !locked ||
        locked.role !== 'BOT' ||
        locked.status !== 'ACTIVE' ||
        (locked.passwordHash !== user.passwordHash &&
          !(await this.passwords.verify(locked.passwordHash, dto.password)))
      ) {
        throw new UnauthorizedException(INVALID_CREDENTIALS);
      }
      const token = await this.tokens.issue(tx, user.id, now);
      await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: now } });
      await this.audit.record(
        {
          action: 'bot.login.success',
          actorUserId: user.id,
          entityType: 'integration_token',
          entityId: token.tokenId,
          metadata: { supersededCount: token.supersededIds.length },
          context: meta,
        },
        tx,
      );
      return token;
    });
    await this.lockout.clear(username, ip);
    return { token: issued.token, tokenType: 'Bearer', expiresAt: issued.expiresAt.toISOString() };
  }

  /** 503 + Retry-After; one warning and one audit entry, neither with the username. */
  private async unavailable(meta: RequestMeta): Promise<TemporarilyUnavailableException> {
    this.logger.warn('Bot sign-in refused: rate limiter or lockout unavailable (Redis)');
    await this.audit.record({
      action: 'bot.login.failure',
      metadata: { reason: 'RATE_LIMIT_UNAVAILABLE' },
      context: meta,
    });
    return new TemporarilyUnavailableException(BOT_LOGIN_UNAVAILABLE_RETRY_SECONDS);
  }

  private async fail(
    username: string,
    ip: string,
    reason: FailureReason,
    userId: string | null,
    meta: RequestMeta,
    countsTowardLockout = true,
  ): Promise<UnauthorizedException> {
    if (countsTowardLockout) await this.lockout.recordFailure(username, ip, new Date());
    await this.audit.record({
      action: 'bot.login.failure',
      // A non-bot account is not linked: the entry must not hint at which admin was tried.
      actorUserId: reason === 'NOT_A_BOT' ? null : userId,
      metadata: { reason },
      context: meta,
    });
    return new UnauthorizedException(INVALID_CREDENTIALS);
  }
}
