import type { MeRole, Permission } from '@ssrs/shared';

/** What an access token states: who and which session. Never what the account may do. */
export interface TokenPrincipal {
  userId: string;
  sessionId: string;
  mustChangePassword: boolean;
}

/** The authenticated principal: the verified token plus the access read from the database. */
export interface AuthUser extends TokenPrincipal {
  /** Null when a staff account has no role yet: it may do nothing. */
  role: MeRole | null;
  permissions: ReadonlySet<Permission>;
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
