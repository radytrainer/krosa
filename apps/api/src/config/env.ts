import {
  envFields,
  followupConfigStatus,
  followupFilesConfig,
  followupFilesEnvFields,
  parseEnv,
  requireNodeEnvForLocalFiles,
} from '@ssrs/shared';
import { z } from 'zod';

/** Blank means "not set" (env files and Compose pass empty strings). */
function blankAsUnset<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    schema.optional(),
  );
}

export const apiEnvSchema = z
  .object({
    NODE_ENV: envFields.nodeEnv,
    API_PORT: envFields.port(4000),
    LOG_LEVEL: envFields.logLevel,
    DATABASE_URL: envFields.postgresUrl,
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    REDIS_URL: envFields.redisUrl,
    /** LibreOffice for transcript PDFs (docs/deployment.md). Missing binary: PDF export is 503. */
    SOFFICE_BIN: z.string().trim().min(1).default('soffice'),
    WEB_ORIGIN: envFields.origin,
    /** Number of reverse-proxy hops to trust for client IPs (0 = none). */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    SWAGGER_ENABLED: envFields.booleanFlag(false),
    /** Global per-IP request budget per minute (docs/security.md §7). Raise only for load tests. */
    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(10).max(1_000_000).default(300),
    /**
     * Comma-separated origins allowed for cross-origin requests with credentials. Empty (default):
     * CORS stays disabled because the web app is served from the same origin.
     */
    CORS_ORIGINS: z
      .string()
      .optional()
      .transform((v, ctx) => {
        const list = (v ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        for (const origin of list) {
          if (origin === '*' || !/^https?:\/\/[^/\s]+$/.test(origin)) {
            ctx.addIssue({
              code: 'custom',
              message: `invalid origin "${origin}" (no "*", no path)`,
            });
          }
        }
        return list;
      }),
    /** Error reporting. Unset: Sentry is disabled. */
    SENTRY_DSN: envFields.optionalUrl,
    SENTRY_ENVIRONMENT: z.string().min(1).max(64).optional(),

    /** HS256 key for access tokens; also derives CSRF tokens. ≥ 32 characters of randomness. */
    JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    /** Inactivity logout: no heartbeat for this long ends the session (decisions.md SR2). */
    SESSION_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
    /** How often a visible tab sends POST /auth/heartbeat. At most a third of the idle limit. */
    SESSION_HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(28_800).default(300),
    /** Open GET /auth/live connections allowed per session and per user (decisions.md SR5). */
    LIVE_MAX_PER_SESSION: z.coerce.number().int().min(1).max(50).default(3),
    LIVE_MAX_PER_USER: z.coerce.number().int().min(1).max(100).default(5),
    /** Absolute session lifetime; refreshing never extends it. */
    SESSION_TTL_HOURS: z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 30)
      .default(24 * 7),
    /** Lifetime of admin-issued temporary passwords. */
    TEMP_PASSWORD_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    /** Defaults to true when WEB_ORIGIN is https. */
    COOKIE_SECURE: z.enum(['true', 'false']).optional(),

    // Google service account (docs/security.md §5). Optional: without it, source registration
    // and sync report GOOGLE_NOT_CONFIGURED. Use EITHER a mounted key file OR email + key.
    GOOGLE_APPLICATION_CREDENTIALS: z.string().min(1).optional(),
    GOOGLE_SERVICE_ACCOUNT_EMAIL: z.string().email().optional(),
    /** PEM private key; literal "\n" sequences are converted to newlines. */
    GOOGLE_PRIVATE_KEY: z.string().min(1).optional(),
    /** End-to-end test mode: serve the fixture workbook instead of Google. Never in production. */
    SHEETS_TEST_MODE: z.literal('fixtures').optional(),
    /**
     * Telegram bot username for group notices (docs/plan-group-chat-notifications.md). Not a
     * secret; the API never holds the token. Unset (or empty): group notices are off.
     */
    TELEGRAM_BOT_USERNAME: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z
        .string()
        .regex(/^[A-Za-z0-9_]{5,32}$/, 'must be 5-32 letters, digits or _ (no @)')
        .optional(),
    ),
    /**
     * Follow-up integration, Part B (decisions.md FU14). Off unless FOLLOWUP_POSTS_ENABLED
     * is true (FU15). The API only checks the switch and that the three are set (and the URL is
     * https outside development and test) to decide whether a release queues posts; the worker
     * sends them. The password is dropped right after the check below.
     */
    FOLLOWUP_POSTS_ENABLED: envFields.optInFlag,
    FOLLOWUP_BASE_URL: blankAsUnset(z.string().trim()),
    FOLLOWUP_USERNAME: blankAsUnset(z.string().trim()),
    FOLLOWUP_PASSWORD: blankAsUnset(z.string()),
    /**
     * Follow-up integration, Part A: lowercase hex SHA-256 of the shared API key(s), comma
     * separated, at most 2 (current + next, for rotation). Blank: the integration routes answer
     * 404. Never logged; a bad value is reported by name only.
     */
    INTEGRATION_API_KEY_HASHES: z
      .string()
      .optional()
      .transform((v, ctx) => {
        const hashes = (v ?? '')
          .split(',')
          .map((h) => h.trim())
          .filter((h) => h.length > 0);
        const valid =
          hashes.length <= 2 &&
          hashes.every((h) => /^[0-9a-f]{64}$/.test(h)) &&
          new Set(hashes).size === hashes.length;
        if (!valid) {
          ctx.addIssue({
            code: 'custom',
            message: 'must be at most 2 distinct lowercase hex SHA-256 hashes, comma separated',
          });
          return z.NEVER;
        }
        return hashes;
      }),
    /** GET /integration/students/:studentId (marks). Off by default: it answers 404 (FU15). */
    INTEGRATION_STUDENT_RESULTS_ENABLED: envFields.optInFlag,
    ...followupFilesEnvFields,
  })
  .superRefine((env, ctx) => {
    if (env.SESSION_HEARTBEAT_INTERVAL_SECONDS * 3 > env.SESSION_IDLE_TIMEOUT_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_HEARTBEAT_INTERVAL_SECONDS'],
        message: 'must be at most a third of SESSION_IDLE_TIMEOUT_SECONDS',
      });
    }
    if (env.ACCESS_TOKEN_TTL_SECONDS > env.SESSION_IDLE_TIMEOUT_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['ACCESS_TOKEN_TTL_SECONDS'],
        message: 'must not exceed SESSION_IDLE_TIMEOUT_SECONDS',
      });
    }
    const inline =
      env.GOOGLE_SERVICE_ACCOUNT_EMAIL !== undefined || env.GOOGLE_PRIVATE_KEY !== undefined;
    if (inline && (!env.GOOGLE_SERVICE_ACCOUNT_EMAIL || !env.GOOGLE_PRIVATE_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_PRIVATE_KEY'],
        message: 'GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY must be set together',
      });
    }
    if (inline && env.GOOGLE_APPLICATION_CREDENTIALS) {
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_APPLICATION_CREDENTIALS'],
        message:
          'configure either GOOGLE_APPLICATION_CREDENTIALS or the inline email/key, not both',
      });
    }
  })
  .transform(({ COOKIE_SECURE, FOLLOWUP_PASSWORD, ...env }, ctx) => ({
    ...env,
    /** Null: follow-up photos and files are off. */
    followupFiles: followupFilesConfig(env, ctx),
    // Only whether Follow-up is on (and why not) is kept; never the password.
    followup: followupConfigStatus({ ...env, FOLLOWUP_PASSWORD }),
    COOKIE_SECURE:
      COOKIE_SECURE === undefined
        ? env.WEB_ORIGIN.startsWith('https://')
        : COOKIE_SECURE === 'true',
  }))
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;
    if (!env.WEB_ORIGIN.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEB_ORIGIN'],
        message: 'must be https in production',
      });
    }
    if (!env.COOKIE_SECURE) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SECURE'],
        message: 'must be true in production',
      });
    }
    if (env.SHEETS_TEST_MODE) {
      ctx.addIssue({
        code: 'custom',
        path: ['SHEETS_TEST_MODE'],
        message: 'test mode cannot be enabled in production',
      });
    }
  });

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export function loadApiEnv(source: Record<string, string | undefined> = process.env): ApiEnv {
  const env = parseEnv(apiEnvSchema, source);
  requireNodeEnvForLocalFiles(env.followupFiles, source);
  return env;
}

export const API_ENV = Symbol('API_ENV');
