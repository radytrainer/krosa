import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { User } from '@ssrs/database';
import { AuditService } from '../audit/audit.service.js';
import { API_ENV, type ApiEnv } from '../config/env.js';
import { RateLimitedException } from '../common/rate-limited.exception.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { AuthUser } from './auth.types.js';
import type { ChangePasswordDto, LoginDto, MeResponse } from './dto.js';
import { lockedUntilAfterFailure } from './lockout.js';
import { LoginLockout } from './login-lockout.js';
import { LOGIN_LIMITS, RateLimiter } from './login-rate-limiter.js';
import { checkPasswordPolicy, PASSWORD_POLICY_MESSAGES } from './password-policy.js';
import { PasswordService } from './password.service.js';
import { SessionService, sessionRejection, type IssuedSession } from './session.service.js';
import { TokenService } from './token.service.js';

const INVALID_CREDENTIALS = {
  code: 'INVALID_CREDENTIALS',
  message: 'Invalid username/student ID or password',
} as const;

const PASSWORD_CHANGE_LIMIT = { limit: 5, windowSeconds: 60 };

const tooManyAttempts = (retryAfterSeconds: number) =>
  new RateLimitedException(
    retryAfterSeconds,
    'RATE_LIMITED',
    'Too many sign-in attempts. Try again later.',
  );

@Injectable()
export class AuthService {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly limiter: RateLimiter,
    private readonly lockout: LoginLockout,
    private readonly audit: AuditService,
    private readonly tokenService: TokenService,
  ) {}

  async login(
    dto: LoginDto,
    meta: RequestMeta,
  ): Promise<{ session: IssuedSession; me: MeResponse }> {
    const identifier = dto.identifier.trim();
    if (identifier.length === 0) throw new UnauthorizedException(INVALID_CREDENTIALS);

    const ip = meta.ip ?? 'unknown';
    const byIp = await this.limiter.hit('login:ip', ip, LOGIN_LIMITS.perIp);
    if (!byIp.allowed) throw tooManyAttempts(byIp.retryAfterSeconds);
    // Before the identifier budget: a locked address must not use up the student's own attempts.
    const lock = await this.lockout.check(identifier, ip);
    if (lock.state === 'locked') throw tooManyAttempts(lock.retryAfterSeconds);
    const byId = await this.limiter.hit(
      'login:id',
      identifier.toLowerCase(),
      LOGIN_LIMITS.perIdentifier,
    );
    if (!byId.allowed) throw tooManyAttempts(byId.retryAfterSeconds);

    // `username` is citext: the lookup is case-insensitive.
    const user = await this.prisma.client.user.findUnique({ where: { username: identifier } });
    if (!user) {
      await this.passwords.verifyDummy(dto.password);
      await this.lockout.recordFailure(identifier, ip, new Date());
      await this.audit.record({
        action: 'auth.login.failure',
        metadata: { reason: 'UNKNOWN_ACCOUNT' },
        context: meta,
      });
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    const now = new Date();
    // Only while Redis is down, so accounts stay protected when the lockout above cannot answer.
    if (lock.state === 'unavailable' && user.lockedUntil && user.lockedUntil > now) {
      throw tooManyAttempts(Math.ceil((user.lockedUntil.getTime() - now.getTime()) / 1000));
    }

    const valid = await this.passwords.verify(user.passwordHash, dto.password);
    if (!valid) {
      await this.lockout.recordFailure(identifier, ip, now);
      await this.recordFailedLogin(user, now, meta);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    // The password is correct: status-specific errors no longer help an attacker.
    await this.assertCanSignIn(user, now, meta);

    const rehash = this.passwords.needsRehash(user.passwordHash)
      ? await this.passwords.hash(dto.password)
      : null;

    // One session per user (decisions.md SR1): the user row lock serializes logins of the same
    // account, so concurrent sign-ins leave exactly one active session.
    const { session, replaced } = await this.prisma.client.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
      // Re-read under the lock: a disable, reset or lockout that committed after the checks
      // above must still stop this sign-in (nothing below runs, the transaction rolls back).
      const locked = await tx.user.findUnique({ where: { id: user.id } });
      // The account was deleted meanwhile (a student deleted as created by mistake): the
      // generic sign-in failure, never a 500.
      if (!locked) throw new UnauthorizedException(INVALID_CREDENTIALS);
      // A changed hash is a reset or password change (or a concurrent rehash of the same password).
      if (
        locked.passwordHash !== user.passwordHash &&
        !(await this.passwords.verify(locked.passwordHash, dto.password))
      ) {
        throw new UnauthorizedException(INVALID_CREDENTIALS);
      }
      await this.assertCanSignIn(locked, now, meta);
      if (
        locked.lockedUntil &&
        locked.lockedUntil > now &&
        locked.lockedUntil.getTime() !== user.lockedUntil?.getTime()
      ) {
        throw tooManyAttempts(Math.ceil((locked.lockedUntil.getTime() - now.getTime()) / 1000));
      }
      await tx.user.update({
        where: { id: user.id },
        data: {
          failedLoginCount: 0,
          lockedUntil: null,
          lastLoginAt: now,
          ...(rehash ? { passwordHash: rehash } : {}),
        },
      });
      const ended = await this.sessions.revokeAllForUser(user.id, 'SIGNED_IN_ELSEWHERE', { tx });
      const issued = await this.sessions.createSession(user, meta, tx);
      await this.audit.record(
        {
          action: 'auth.login.success',
          actorUserId: user.id,
          entityType: 'session',
          entityId: issued.principal.sessionId,
          metadata: { role: user.role },
          context: meta,
        },
        tx,
      );
      if (ended.sessionIds.length > 0) {
        await this.audit.record(
          {
            action: 'auth.sessions.replaced',
            actorUserId: user.id,
            entityType: 'user',
            entityId: user.id,
            metadata: { revokedCount: ended.sessionIds.length },
            context: meta,
          },
          tx,
        );
      }
      return { session: issued, replaced: ended };
    });
    // Before the response: the old sessions' tokens and live connections stop now.
    await this.sessions.announce(replaced);
    await this.lockout.clear(identifier, ip);

    return { session, me: await this.me(user.id) };
  }

  /** Account state that blocks a sign-in once the password is known to be correct. */
  private async assertCanSignIn(
    user: Pick<User, 'id' | 'role' | 'status' | 'passwordExpiresAt'>,
    now: Date,
    meta: RequestMeta,
  ): Promise<void> {
    // The Follow-up bot signs in only at /integration/auth/login (FU1): the website answers as
    // for a wrong password, so it reveals nothing about the account.
    if (user.role === 'BOT') {
      await this.audit.record({
        action: 'auth.login.failure',
        actorUserId: user.id,
        metadata: { reason: 'BOT_ACCOUNT' },
        context: meta,
      });
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    if (user.status === 'DISABLED') {
      await this.audit.record({
        action: 'auth.login.failure',
        actorUserId: user.id,
        metadata: { reason: 'ACCOUNT_DISABLED' },
        context: meta,
      });
      throw new ForbiddenException({
        code: 'ACCOUNT_DISABLED',
        message: 'This account is disabled',
      });
    }
    if (user.status === 'PENDING') {
      throw new ForbiddenException({
        code: 'ACCOUNT_PENDING',
        message: 'This account has not been activated yet. Contact the administrator.',
      });
    }
    if (user.passwordExpiresAt && user.passwordExpiresAt <= now) {
      await this.audit.record({
        action: 'auth.login.failure',
        actorUserId: user.id,
        metadata: { reason: 'TEMPORARY_PASSWORD_EXPIRED' },
        context: meta,
      });
      throw new ForbiddenException({
        code: 'TEMPORARY_PASSWORD_EXPIRED',
        message: 'Your temporary password has expired. Ask the administrator for a new one.',
      });
    }
  }

  /**
   * Re-authentication for a destructive admin action (delete a generation). Same budgets as
   * sign-in: the per-address and per-account rate limits, the Redis lockout and the account's
   * failure counter, so wrong passwords here count toward the login lockout. A wrong password is
   * 400 INVALID_PASSWORD, never 401 (the web would sign out). The password is never logged or
   * audited.
   */
  async verifyAdminPassword(
    principal: AuthUser,
    password: string,
    meta: RequestMeta,
  ): Promise<void> {
    const user = await this.prisma.client.user.findUnique({ where: { id: principal.userId } });
    if (!user || user.role !== 'ADMIN') {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Admins only' });
    }
    const identifier = user.username;
    const ip = meta.ip ?? 'unknown';
    const byIp = await this.limiter.hit('login:ip', ip, LOGIN_LIMITS.perIp);
    if (!byIp.allowed) throw tooManyAttempts(byIp.retryAfterSeconds);
    const lock = await this.lockout.check(identifier, ip);
    if (lock.state === 'locked') throw tooManyAttempts(lock.retryAfterSeconds);
    const byId = await this.limiter.hit(
      'login:id',
      identifier.toLowerCase(),
      LOGIN_LIMITS.perIdentifier,
    );
    if (!byId.allowed) throw tooManyAttempts(byId.retryAfterSeconds);
    const now = new Date();
    if (lock.state === 'unavailable' && user.lockedUntil && user.lockedUntil > now) {
      throw tooManyAttempts(Math.ceil((user.lockedUntil.getTime() - now.getTime()) / 1000));
    }
    const valid =
      typeof password === 'string' && password.length > 0
        ? await this.passwords.verify(user.passwordHash, password)
        : false;
    if (!valid) {
      await this.lockout.recordFailure(identifier, ip, now);
      await this.recordFailedLogin(user, now, meta, 'auth.reauth.failure');
      throw new BadRequestException({
        code: 'INVALID_PASSWORD',
        message: 'The password is not correct.',
      });
    }
    // A correct password resets the failure budget, as a sign-in does.
    if (user.failedLoginCount !== 0 || user.lockedUntil !== null) {
      await this.prisma.client.user.update({
        where: { id: user.id },
        data: { failedLoginCount: 0, lockedUntil: null },
      });
    }
    await this.lockout.clear(identifier, ip);
  }

  private async recordFailedLogin(
    user: User,
    now: Date,
    meta: RequestMeta,
    failureAction = 'auth.login.failure',
  ): Promise<void> {
    // Atomic increment so concurrent failures are all counted.
    const updated = await this.prisma.client.user.update({
      where: { id: user.id },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    });
    const lockedUntil = lockedUntilAfterFailure(updated.failedLoginCount, now);
    if (lockedUntil) {
      await this.prisma.client.user.update({ where: { id: user.id }, data: { lockedUntil } });
    }
    await this.audit.record({
      action: lockedUntil ? 'auth.account.locked' : failureAction,
      actorUserId: user.id,
      metadata: {
        reason: 'INVALID_PASSWORD',
        failedLoginCount: updated.failedLoginCount,
        ...(lockedUntil ? { lockedUntil } : {}),
      },
      context: meta,
    });
  }

  async refresh(
    rawToken: string | undefined,
    csrf: string | undefined,
    meta: RequestMeta,
  ): Promise<IssuedSession> {
    if (!rawToken) {
      throw new UnauthorizedException({
        code: 'INVALID_REFRESH_TOKEN',
        message: 'Session expired',
      });
    }
    const result = await this.sessions.rotate(rawToken, csrf);
    if (result.ok) return result.session;

    if (result.code === 'CSRF_INVALID') {
      throw new ForbiddenException({
        code: 'CSRF_INVALID',
        message: 'Missing or invalid CSRF token',
      });
    }
    if (result.code === 'REFRESH_TOKEN_REUSED') {
      await this.audit.record({
        action: 'auth.refresh.reuse_detected',
        actorUserId: result.userId ?? null,
        entityType: 'session',
        entityId: result.sessionId,
        context: meta,
      });
    }
    throw new UnauthorizedException({ code: result.code, message: 'Session expired' });
  }

  /**
   * Revokes the session identified by the access token or, when that has expired, by the
   * refresh token. Works without a valid access token so users can always sign out; the
   * CSRF token must match the session being ended.
   */
  async logout(
    tokens: { access?: string; refresh?: string; csrf?: string },
    meta: RequestMeta,
  ): Promise<void> {
    let sessionId: string | null = null;
    let userId: string | null = null;
    if (tokens.access) {
      const verified = await this.tokenService.verifyAccessToken(tokens.access);
      // Only a session of the token's own subject (sid ↔ sub); otherwise fall back to the refresh
      // cookie, as for an expired access token.
      if (
        verified.ok &&
        (await this.sessions.isOwnedBy(verified.user.sessionId, verified.user.userId))
      ) {
        sessionId = verified.user.sessionId;
        userId = verified.user.userId;
      }
    }
    if (!sessionId && tokens.refresh) {
      sessionId = await this.sessions.sessionIdForRefreshToken(tokens.refresh);
    }
    if (!sessionId) return;
    if (!this.tokenService.verifyCsrfToken(sessionId, tokens.csrf)) {
      throw new ForbiddenException({
        code: 'CSRF_INVALID',
        message: 'Missing or invalid CSRF token',
      });
    }

    await this.sessions.revokeSession(sessionId, 'LOGOUT');
    await this.audit.record({
      action: 'auth.logout',
      actorUserId: userId,
      entityType: 'session',
      entityId: sessionId,
      context: meta,
    });
  }

  async changePassword(
    principal: AuthUser,
    dto: ChangePasswordDto,
    meta: RequestMeta,
  ): Promise<User> {
    // The guard checked this already; kept here because the session id decides which session
    // survives the change (sid must belong to sub).
    if (!(await this.sessions.isOwnedBy(principal.sessionId, principal.userId))) {
      throw sessionRejection('MISSING');
    }
    const limit = await this.limiter.hit('pwchange', principal.userId, PASSWORD_CHANGE_LIMIT);
    if (!limit.allowed) throw new RateLimitedException(limit.retryAfterSeconds);

    const user = await this.prisma.client.user.findUnique({ where: { id: principal.userId } });
    if (!user) throw new NotFoundException({ code: 'NOT_FOUND', message: 'User not found' });

    if (!(await this.passwords.verify(user.passwordHash, dto.currentPassword))) {
      await this.audit.record({
        action: 'auth.password.change_failed',
        actorUserId: user.id,
        metadata: { reason: 'INVALID_CURRENT_PASSWORD' },
        context: meta,
      });
      throw new BadRequestException({
        code: 'INVALID_CURRENT_PASSWORD',
        message: 'Current password is incorrect',
      });
    }

    if (user.mustChangePassword && user.passwordExpiresAt && user.passwordExpiresAt <= new Date()) {
      throw new ForbiddenException({
        code: 'TEMPORARY_PASSWORD_EXPIRED',
        message: 'Your temporary password has expired. Ask the administrator for a new one.',
      });
    }

    const problems = checkPasswordPolicy(dto.newPassword, user.username).map(
      (v) => PASSWORD_POLICY_MESSAGES[v],
    );
    if (dto.newPassword === dto.currentPassword) {
      problems.push('New password must differ from the current password.');
    }
    if (problems.length > 0) {
      throw new UnprocessableEntityException({
        code: 'WEAK_PASSWORD',
        message: 'The new password does not meet the password policy',
        details: problems.map((message) => ({ field: 'newPassword', message })),
      });
    }

    const passwordHash = await this.passwords.hash(dto.newPassword);
    await this.lockout.clearAll(user.username);
    const { updated, revoked } = await this.prisma.client.$transaction(async (tx) => {
      const saved = await tx.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          mustChangePassword: false,
          passwordExpiresAt: null,
          passwordChangedAt: new Date(),
          failedLoginCount: 0,
          lockedUntil: null,
        },
      });
      const others = await this.sessions.revokeAllForUser(user.id, 'PASSWORD_CHANGED', {
        exceptSessionId: principal.sessionId,
        tx,
      });
      await this.audit.record(
        {
          action: 'auth.password.changed',
          actorUserId: user.id,
          entityType: 'user',
          entityId: user.id,
          metadata: {
            wasForced: user.mustChangePassword,
            otherSessionsRevoked: others.sessionIds.length,
          },
          context: meta,
        },
        tx,
      );
      return { updated: saved, revoked: others };
    });
    await this.sessions.announce(revoked);
    return updated;
  }

  /** POST /auth/heartbeat: the only request that counts as activity (decisions.md SR2). */
  heartbeat(principal: AuthUser): Promise<void> {
    return this.sessions.heartbeat(principal.sessionId, principal.userId);
  }

  async me(userId: string): Promise<MeResponse> {
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        username: true,
        displayName: true,
        mustChangePassword: true,
        student: { select: { id: true, studentCode: true, fullName: true } },
      },
    });
    // A bot account never has a website session (login refuses it, FU1): treat one as signed out.
    if (!user || user.role === 'BOT')
      throw new UnauthorizedException({
        code: 'UNAUTHENTICATED',
        message: 'Authentication required',
      });
    return {
      ...user,
      role: user.role,
      student: user.student ?? null,
      session: {
        idleTimeoutSeconds: this.env.SESSION_IDLE_TIMEOUT_SECONDS,
        heartbeatIntervalSeconds: this.env.SESSION_HEARTBEAT_INTERVAL_SECONDS,
      },
    };
  }
}
