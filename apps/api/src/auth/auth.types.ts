import type { UserRole } from '@ssrs/database';

/** The authenticated principal, derived only from a verified access token. */
export interface AuthUser {
  userId: string;
  role: UserRole;
  sessionId: string;
  mustChangePassword: boolean;
}

/** The Follow-up integration, set only on @Integration() routes from the shared API key. */
export interface IntegrationPrincipal {
  client: 'followup';
  /** First 8 hex of the matching key hash: which key (current or next) was used. */
  keyId: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      /** Set only on @Integration() routes; never together with `user`. */
      integration?: IntegrationPrincipal;
    }
  }
}
