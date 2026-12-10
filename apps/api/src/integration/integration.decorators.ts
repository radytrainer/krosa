import {
  createParamDecorator,
  SetMetadata,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import type { BotPrincipal } from '../auth/auth.types.js';

export const INTEGRATION = 'ssrs:integration';
export const SKIP_ORIGIN_CHECK = 'ssrs:skipOriginCheck';

/**
 * A Follow-up integration route (docs/integration/follow-up-api.md, decisions.md FU1–FU20). The
 * request authenticates ONLY with `Authorization: Bearer <bot token>`; cookies are never read, a
 * website session is refused, and only a bot principal passes the roles guard.
 */
export const Integration = () => SetMetadata(INTEGRATION, true);

/**
 * Exempts a public route from the Origin check. Used in exactly one place: the bot sign-in,
 * which a server (never a browser) calls and which sets no cookie. The route-policy spec fails
 * if it appears anywhere else.
 */
export const SkipOriginCheck = () => SetMetadata(SKIP_ORIGIN_CHECK, true);

/** Injects the authenticated bot principal of an @Integration() route. */
export const CurrentBot = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): BotPrincipal => {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (!req.bot)
      throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'Not authenticated' });
    return req.bot;
  },
);
