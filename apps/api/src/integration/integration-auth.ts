import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuditService, type AuditEvent } from '../audit/audit.service.js';
import { RateLimiter } from '../auth/login-rate-limiter.js';
import { API_ENV, type ApiEnv } from '../config/env.js';
import { RateLimitedException } from '../common/rate-limited.exception.js';
import { requestMeta } from '../common/request-meta.js';
import { bearerKey, matchApiKey } from './integration-key.js';

/** Failed key checks per IP before 429 (fail open when Redis is down). */
export const INTEGRATION_AUTH_FAILURE_LIMIT = { limit: 10, windowSeconds: 60 };
/** At most one `integration.rate_limited` audit entry per IP or key per minute. */
const RATE_LIMITED_AUDIT = { limit: 1, windowSeconds: 60 };
/**
 * Refusal audit rows (`integration.auth.failed`, `integration.rate_limited`) per API process: at
 * most this many a minute, whatever Redis says (the limiter fails open). Over it: log only.
 */
export const REFUSAL_AUDIT_PER_MINUTE = 30;

/** A token bucket: `capacity` takes per `windowMs`, refilled continuously. In memory only. */
export class AuditBudget {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity = REFUSAL_AUDIT_PER_MINUTE,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  take(): boolean {
    const t = this.now();
    this.tokens = Math.min(
      this.capacity,
      this.tokens + ((t - this.last) * this.capacity) / this.windowMs,
    );
    this.last = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/**
 * Authenticates an @Integration() route with the shared API key (`Authorization: Bearer`). Called
 * by the global AuthGuard on those routes only; cookies are never read there.
 *
 * - No hash configured: 404 NOT_FOUND (the feature is off and reveals nothing).
 * - Missing or wrong key: 401 UNAUTHENTICATED and an `integration.auth.failed` audit entry; the
 *   11th failure from one IP within a minute answers 429 instead (audited once a minute).
 * - Right key: `req.integration = { client: 'followup', keyId }`.
 */
@Injectable()
export class IntegrationAuth {
  private readonly hashes: readonly string[];
  private readonly logger = new Logger('Integration');
  /** Replaceable in tests (a fake clock). */
  budget = new AuditBudget();
  private dropped = 0;

  constructor(
    @Inject(API_ENV) env: ApiEnv,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
  ) {
    this.hashes = env.INTEGRATION_API_KEY_HASHES;
  }

  get enabled(): boolean {
    return this.hashes.length > 0;
  }

  async authenticate(req: Request): Promise<void> {
    if (!this.enabled) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Not found' });
    const keyId = matchApiKey(bearerKey(req.headers.authorization), this.hashes);
    if (keyId) {
      req.integration = { client: 'followup', keyId };
      return;
    }
    const meta = requestMeta(req);
    const ip = meta.ip ?? 'unknown';
    const d = await this.limiter.hit('integration:auth-fail', ip, INTEGRATION_AUTH_FAILURE_LIMIT);
    if (!d.allowed) {
      await this.auditRateLimited(req, `ip:${ip}`, { reason: 'AUTH_FAILURES' });
      throw new RateLimitedException(d.retryAfterSeconds);
    }
    await this.recordRefusal({
      action: 'integration.auth.failed',
      actorType: 'SYSTEM',
      metadata: { status: 401, route: routeName(req) },
      context: meta,
    });
    throw new UnauthorizedException({
      code: 'UNAUTHENTICATED',
      message: 'Authentication required',
    });
  }

  /**
   * A refusal audit row within the process budget; over it the row is dropped and counted in a
   * log line (counts only: never the key, the search text or a path value).
   */
  private async recordRefusal(event: AuditEvent): Promise<void> {
    if (this.budget.take()) {
      await this.audit.record(event);
      return;
    }
    this.dropped++;
    if (this.dropped % 100 === 1) {
      this.logger.warn({
        msg: 'integration refusal audit capped',
        action: event.action,
        droppedTotal: this.dropped,
        perMinute: REFUSAL_AUDIT_PER_MINUTE,
      });
    }
  }

  /** One `integration.rate_limited` entry per subject a minute (the rest only answer 429). */
  async auditRateLimited(
    req: Request,
    subject: string,
    metadata: Record<string, string | number>,
  ): Promise<void> {
    const d = await this.limiter.hit('integration:rl-audit', subject, RATE_LIMITED_AUDIT);
    if (!d.allowed) return;
    await this.recordRefusal({
      action: 'integration.rate_limited',
      actorType: 'SYSTEM',
      metadata: { status: 429, route: routeName(req), ...metadata },
      context: requestMeta(req),
    });
  }
}

/** `GET /api/v1/integration/students/:studentId`: the route template, never the values. */
export function routeName(req: Request): string {
  const route = (req.route as { path?: string } | undefined)?.path;
  return `${req.method} ${route ?? '(unmatched)'}`;
}
