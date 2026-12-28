import {
  envFields,
  followupConfigStatus,
  followupFilesConfig,
  followupFilesEnvFields,
  parseEnv,
  requireNodeEnvForLocalFiles,
} from '@ssrs/shared';
import { z } from 'zod';

export const TELEGRAM_DEFAULT_API_BASE = 'https://api.telegram.org';

/** Blank means "not set" (env files and Compose pass empty strings). */
function blankAsUnset<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    schema.optional(),
  );
}

export const workerEnvSchema = z
  .object({
    NODE_ENV: envFields.nodeEnv,
    LOG_LEVEL: envFields.logLevel,
    DATABASE_URL: envFields.postgresUrl,
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(5),
    REDIS_URL: envFields.redisUrl,
    /** LibreOffice for transcript PDFs (docs/deployment.md). */
    SOFFICE_BIN: z.string().trim().min(1).default('soffice'),
    /** Must match the API's: how long a denylisted session id is kept (a sheet replacement). */
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    /** Concurrent sync jobs processed by one worker process. */
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
    WORKER_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),
    /** Upper bound on sync jobs started per minute (each job makes ~3 Google API requests). */
    SYNC_JOBS_PER_MINUTE: z.coerce.number().int().min(1).max(600).default(50),
    /** How often a running worker re-checks for orphaned sync jobs (see SyncProcessor). */
    ORPHAN_SWEEP_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(10_000)
      .max(60 * 60_000)
      .default(5 * 60_000),
    /** Error reporting. Unset: Sentry is disabled. */
    SENTRY_DSN: envFields.optionalUrl,
    SENTRY_ENVIRONMENT: z.string().min(1).max(64).optional(),
    // Google service account — same settings as the API (see .env.example).
    GOOGLE_APPLICATION_CREDENTIALS: z.string().min(1).optional(),
    GOOGLE_SERVICE_ACCOUNT_EMAIL: z.string().email().optional(),
    GOOGLE_PRIVATE_KEY: z.string().min(1).optional(),
    /** End-to-end test mode: serve the fixture workbook instead of Google. Never in production. */
    SHEETS_TEST_MODE: z.literal('fixtures').optional(),

    // Telegram group notices (docs/plan-group-chat-notifications.md §2). Unset token: feature off
    // (no poller; queued notices are marked SKIPPED NOT_CONFIGURED). The token is a secret: it is
    // never logged, and validation messages never echo it.
    TELEGRAM_BOT_TOKEN: blankAsUnset(
      z.string().regex(/^\d{1,20}:[A-Za-z0-9_-]{1,100}$/, 'must look like <bot id>:<secret>'),
    ),
    /** Without "@". Required with a token; checked against getMe at start. */
    TELEGRAM_BOT_USERNAME: blankAsUnset(
      z.string().regex(/^[A-Za-z0-9_]{5,32}$/, 'must be 5-32 letters, digits or _ (no @)'),
    ),
    /** Tests point this at a fake server; any other value is refused in production. */
    TELEGRAM_API_BASE: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z
        .string()
        .url()
        .refine((v) => /^https?:\/\//.test(v), 'must be an http(s) URL')
        .transform((v) => v.replace(/\/+$/, ''))
        .default(TELEGRAM_DEFAULT_API_BASE),
    ),
    /** Public origin of the web app: notices link to `${WEB_ORIGIN}/student/results`. */
    WEB_ORIGIN: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      envFields.origin.optional(),
    ),
    /** Upper bound on notices sent per minute (Telegram allows ~20 per minute per group). */
    NOTIFY_PER_MINUTE: z.coerce.number().int().min(1).max(60).default(20),
    /** getUpdates long-poll timeout, seconds. 0 = short polling (tests). */
    TELEGRAM_POLL_TIMEOUT_S: z.coerce.number().int().min(0).max(50).default(30),

    // Follow-up integration, Part B (docs/integration/follow-up-api.md B1–B5, decisions.md FU14).
    // Off unless FOLLOWUP_POSTS_ENABLED is true (FU15). Any other unset, or a non-https URL outside development and test: the feature is off (one log
    // line at start, naming the reason, never a value). The password and their token are secrets:
    // never logged, and validation messages never echo them.
    FOLLOWUP_POSTS_ENABLED: envFields.optInFlag,
    FOLLOWUP_BASE_URL: blankAsUnset(z.string().trim()),
    FOLLOWUP_USERNAME: blankAsUnset(z.string().trim()),
    FOLLOWUP_PASSWORD: blankAsUnset(z.string()),
    ...followupFilesEnvFields,
  })
  .refine((env) => !(env.SHEETS_TEST_MODE && env.NODE_ENV === 'production'), {
    path: ['SHEETS_TEST_MODE'],
    message: 'test mode cannot be enabled in production',
  })
  .superRefine((env, ctx) => {
    if (env.TELEGRAM_API_BASE !== TELEGRAM_DEFAULT_API_BASE && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['TELEGRAM_API_BASE'],
        message: 'only the default Telegram API can be used in production',
      });
    }
    if (env.TELEGRAM_BOT_TOKEN) {
      if (!env.TELEGRAM_BOT_USERNAME) {
        ctx.addIssue({
          code: 'custom',
          path: ['TELEGRAM_BOT_USERNAME'],
          message: 'is required when TELEGRAM_BOT_TOKEN is set',
        });
      }
      if (!env.WEB_ORIGIN) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEB_ORIGIN'],
          message: 'is required when TELEGRAM_BOT_TOKEN is set (notice links)',
        });
      }
    }
  })
  .transform((env, ctx) => ({
    ...env,
    followup: followupConfigStatus(env),
    /** Null: follow-up photos and files are off. */
    followupFiles: followupFilesConfig(env, ctx),
  }));

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function loadWorkerEnv(source: Record<string, string | undefined> = process.env): WorkerEnv {
  const env = parseEnv(workerEnvSchema, source);
  requireNodeEnvForLocalFiles(env.followupFiles, source);
  return env;
}

export const WORKER_ENV = Symbol('WORKER_ENV');
