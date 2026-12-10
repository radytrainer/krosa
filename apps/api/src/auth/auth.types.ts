import type { UserRole } from '@ssrs/database';

/** The authenticated principal, derived only from a verified access token. */
export interface AuthUser {
  userId: string;
  role: UserRole;
  sessionId: string;
  mustChangePassword: boolean;
}

/** The Follow-up bot, derived only from a verified integration bearer token (FU1). */
export interface BotPrincipal {
  userId: string;
  tokenId: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      /** Set only on @Integration() routes; never together with `user`. */
      bot?: BotPrincipal;
    }
  }
}
