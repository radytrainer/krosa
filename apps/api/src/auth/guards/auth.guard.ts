import {
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ACCESS_COOKIE, readCookie } from '../cookies.js';
import { IS_PUBLIC } from '../decorators.js';
import { INTEGRATION } from '../../integration/integration.decorators.js';
import { IntegrationTokenService } from '../../integration/integration-token.service.js';
import { SessionService, sessionRejection } from '../session.service.js';
import { TokenService } from '../token.service.js';

const BEARER = /^Bearer ([A-Za-z0-9_-]{1,200})$/;

/**
 * Global guard #1: authenticates the request from the access-token cookie, or, on @Integration()
 * routes only, from a Follow-up bot bearer token (cookies are never read there).
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly sessions: SessionService,
    private readonly botTokens: IntegrationTokenService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<Request>();
    const integration = this.reflector.getAllAndOverride<boolean>(INTEGRATION, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (integration) return this.authenticateBot(req);

    const token = readCookie(req.cookies, ACCESS_COOKIE);
    if (!token) {
      throw new UnauthorizedException({
        code: 'UNAUTHENTICATED',
        message: 'Authentication required',
      });
    }

    const result = await this.tokens.verifyAccessToken(token);
    if (!result.ok) {
      throw new UnauthorizedException(
        result.reason === 'EXPIRED'
          ? { code: 'ACCESS_TOKEN_EXPIRED', message: 'Access token expired' }
          : { code: 'UNAUTHENTICATED', message: 'Authentication required' },
      );
    }
    // Every request reads the session by primary key; nothing caches a positive answer.
    // The session must exist, be valid and belong to the token's subject (sid ↔ sub).
    const check = await this.sessions.checkSession(result.user.sessionId, result.user.userId);
    if (!check.ok) throw sessionRejection(check.reason);

    req.user = result.user;
    return true;
  }

  /** Bearer only; `req.user` is never set on these routes, whatever cookies came along. */
  private async authenticateBot(req: Request): Promise<boolean> {
    const header = req.headers.authorization;
    const token = typeof header === 'string' ? BEARER.exec(header)?.[1] : undefined;
    if (!token) {
      throw new UnauthorizedException({
        code: 'UNAUTHENTICATED',
        message: 'Authentication required',
      });
    }
    const result = await this.botTokens.verify(token);
    if (!result.ok) {
      throw new UnauthorizedException(
        result.reason === 'EXPIRED'
          ? { code: 'TOKEN_EXPIRED', message: 'Token expired' }
          : { code: 'UNAUTHENTICATED', message: 'Authentication required' },
      );
    }
    req.bot = result.principal;
    return true;
  }
}
