import {
  HttpException,
  Injectable,
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { catchError, from, mergeMap, throwError, type Observable } from 'rxjs';
import { normalizeStudentId } from '@ssrs/shared';
import { AuditService, type AuditEvent } from '../audit/audit.service.js';
import { RateLimiter } from '../auth/login-rate-limiter.js';
import { RateLimitedException } from '../common/rate-limited.exception.js';
import { requestMeta } from '../common/request-meta.js';

/** Contract A8: every integration route except the sign-in, per bot. */
export const BOT_REQUEST_LIMIT = { limit: 120, windowSeconds: 60 };

const MAX_AUDIT_VALUE = 64;
const GENERATION_CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * Path values as audited (review L2): a well-formed generation code or student ID as is (the
 * student ID normalised), anything else cut to 64 characters.
 */
export function auditPathValues(params: Record<string, string | undefined>): {
  generationCode?: string;
  studentId?: string;
} {
  const out: { generationCode?: string; studentId?: string } = {};
  const code = params['generationCode'];
  if (code) out.generationCode = GENERATION_CODE.test(code) ? code : code.slice(0, MAX_AUDIT_VALUE);
  const id = params['studentId'];
  if (id) {
    const normalised = normalizeStudentId(id);
    out.studentId = normalised.ok ? normalised.value : id.slice(0, MAX_AUDIT_VALUE);
  }
  return out;
}

/** The `integration.request` audit entry of one call. Never the search text, a name or the token. */
export function integrationRequestEvent(req: Request, status: number, count: number): AuditEvent {
  return {
    action: 'integration.request',
    actorUserId: req.bot?.userId ?? null,
    entityType: 'integration_token',
    entityId: req.bot?.tokenId,
    metadata: {
      route: `${req.method} ${(req.route as { path?: string } | undefined)?.path ?? ''}`,
      ...auditPathValues(req.params as Record<string, string | undefined>),
      resultCount: count,
      status,
    },
    context: requestMeta(req),
  };
}

/**
 * 120 calls a minute per bot (bucket `integration:bot`, subject = the bot's user id). A refusal
 * is audited (status 429) like any other call of the bot (review S4).
 */
@Injectable()
export class BotThrottleGuard implements CanActivate {
  constructor(
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    // The global guards already refused a request without a bot principal.
    if (!req.bot) return false;
    const d = await this.limiter.hit('integration:bot', req.bot.userId, BOT_REQUEST_LIMIT);
    if (!d.allowed) {
      await this.audit.record(integrationRequestEvent(req, 429, 0));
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
 * One `integration.request` audit entry per call (decisions.md FU5): the bot, the route
 * template, the generation code or student ID from the path, the result count and the status.
 * Never the search text, never a name, never the token.
 */
@Injectable()
export class IntegrationAuditInterceptor implements NestInterceptor {
  constructor(private readonly audit: AuditService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    // Awaited before the answer leaves; AuditService swallows its own failures.
    const record = (status: number, count: number): Promise<void> =>
      this.audit.record(integrationRequestEvent(req, status, count));
    return next.handle().pipe(
      mergeMap(async (body: unknown) => {
        await record(res.statusCode, resultCount(body));
        return body;
      }),
      catchError((err: unknown) =>
        from(record(err instanceof HttpException ? err.getStatus() : 500, 0)).pipe(
          mergeMap(() => throwError(() => err)),
        ),
      ),
    );
  }
}
