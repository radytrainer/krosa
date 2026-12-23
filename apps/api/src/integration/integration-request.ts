import {
  HttpException,
  Injectable,
  Logger,
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { catchError, tap, throwError, type Observable } from 'rxjs';
import { RateLimiter } from '../auth/login-rate-limiter.js';
import { RateLimitedException } from '../common/rate-limited.exception.js';
import { requestMeta } from '../common/request-meta.js';
import { IntegrationAuth, routeName } from './integration-auth.js';

/** Every integration route, per API key (fail open when Redis is down). */
export const KEY_REQUEST_LIMIT = { limit: 120, windowSeconds: 60 };

/**
 * 120 calls a minute per key id (bucket `integration:key`). A refusal answers 429 with
 * Retry-After and is audited at most once a minute per key.
 */
@Injectable()
export class KeyThrottleGuard implements CanActivate {
  constructor(
    private readonly limiter: RateLimiter,
    private readonly auth: IntegrationAuth,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    // The global guards already refused a request without the key.
    if (!req.integration) return false;
    const keyId = req.integration.keyId;
    const d = await this.limiter.hit('integration:key', keyId, KEY_REQUEST_LIMIT);
    if (!d.allowed) {
      await this.auth.auditRateLimited(req, `key:${keyId}`, { reason: 'KEY_LIMIT', keyId });
      throw new RateLimitedException(d.retryAfterSeconds);
    }
    return true;
  }
}

function resultCount(body: unknown): number {
  if (body && typeof body === 'object' && 'students' in body && Array.isArray(body.students)) {
    return body.students.length;
  }
  return body ? 1 : 0;
}

/**
 * One structured log line per call: route template, status, result count, key id and request
 * id. Never the search text, a path value, a name or the key. No database row (storage).
 */
@Injectable()
export class IntegrationLogInterceptor implements NestInterceptor {
  private readonly logger = new Logger('Integration');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const log = (status: number, count: number) =>
      this.logger.log({
        msg: 'integration request',
        route: routeName(req),
        status,
        resultCount: count,
        keyId: req.integration?.keyId ?? null,
        requestId: requestMeta(req).requestId,
      });
    return next.handle().pipe(
      tap((body: unknown) => log(res.statusCode, resultCount(body))),
      catchError((err: unknown) => {
        log(err instanceof HttpException ? err.getStatus() : 500, 0);
        return throwError(() => err);
      }),
    );
  }
}
