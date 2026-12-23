/**
 * Follow-up integration, Part B (docs/integration/follow-up-api.md B1–B5): constants shared by
 * the API and the worker. Nothing is stored in the database: after a release commits, the
 * producer adds one `followup.release` job; the worker computes the failing students and fans
 * out one `followup.send` job per student. Jobs expire from Redis (see the job options).
 * Browser-safe: no node imports.
 */
export const FOLLOWUP_QUEUE = 'followup';
export const FOLLOWUP_RELEASE_JOB = 'followup.release';
export const FOLLOWUP_SEND_JOB = 'followup.send';
/** Attempts of a release job (compute + fan-out), short exponential backoff. */
export const FOLLOWUP_RELEASE_ATTEMPTS = 3;
export const FOLLOWUP_RELEASE_BACKOFF_MS = 10_000;
/** Attempts per post (B4). After the last one the post fails for good (audited). */
export const FOLLOWUP_MAX_ATTEMPTS = 8;
/** Wait after attempt n (1-based) before attempt n + 1: about 1, 2, 5, 15, 30 min, 1 h, 2 h. */
export const FOLLOWUP_BACKOFF_MS: readonly number[] = [
  60_000,
  2 * 60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
  2 * 60 * 60_000,
];
/** The custom BullMQ backoff type of send jobs (the worker registers the strategy). */
export const FOLLOWUP_BACKOFF_TYPE = 'followup';
/** One request (sign-in or post) is abandoned after this long and counted as retryable. */
export const FOLLOWUP_TIMEOUT_MS = 10_000;
/** Their token is kept until this long before its `expiresAt` (FU13). */
export const FOLLOWUP_TOKEN_SKEW_MS = 60_000;
/** Their token is never cached longer than this, whatever its `expiresAt`. */
export const FOLLOWUP_TOKEN_MAX_TTL_MS = 24 * 60 * 60_000;
/** Their token is kept this long when the sign-in answer has no `expiresAt`. */
export const FOLLOWUP_FALLBACK_TOKEN_TTL_MS = 10 * 60_000;
/** A `Retry-After` longer than this is capped (B3). */
export const FOLLOWUP_RETRY_AFTER_MAX_MS = 60 * 60_000;
/** The B2 event name. */
export const FOLLOWUP_EVENT = 'term.released.failures';
export const FOLLOWUP_LOGIN_PATH = '/api/ssrs/auth/login';
export const FOLLOWUP_POST_PATH = '/api/ssrs/failing-students';
/** Upper bound of the idempotency key (B2). */
export const FOLLOWUP_KEY_MAX_LENGTH = 128;

/** The after-commit enqueue of a release job gives up after this long (counted as not queued). */
export const FOLLOWUP_ENQUEUE_TIMEOUT_MS = 3_000;

/** Thrown by `withTimeout` when the promise did not settle in time. */
export class FollowupTimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${ms} ms`);
    this.name = 'FollowupTimeoutError';
  }
}

/** `promise`, or a FollowupTimeoutError after `ms`. The timer never keeps the process alive. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new FollowupTimeoutError(ms)), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Which action queued the release job. */
export type FollowupTrigger = 'TERM' | 'SOURCE' | 'AFTER_SYNC' | 'RESEND';

/** One failed subject, as computed when the release job runs and sent in B2 `failedSubjects`. */
export interface FollowupFailedSubject {
  subjectCode: string;
  subjectName: string;
  /** 2 decimals, as students see it. */
  finalScore: string;
  grade: string;
}

/** `followup.release`: one per release action of a term. `releaseKey` is also the job id. */
export interface FollowupReleaseJobData {
  releaseKey: string;
  termId: string;
  /** ISO time of the release action. */
  releasedAt: string;
  trigger: FollowupTrigger;
}

/** `followup.send`: one failing student of a release. Never a name; scores are recomputed at send. */
export interface FollowupSendJobData {
  releaseKey: string;
  termId: string;
  releasedAt: string;
  studentCode: string;
  failedSubjects: FollowupFailedSubject[];
}

/** What a release action hands to the producer after commit. */
export interface FollowupReleaseInput {
  termId: string;
  trigger: FollowupTrigger;
}

/** `<releaseKey>.<studentCode>`: unique per release action and student, stable across retries. */
export function followupIdempotencyKey(releaseKey: string, studentCode: string): string {
  return `${releaseKey}.${studentCode}`;
}

/** Completed jobs kept 1 day, failed ones 7 days (at most 1000 each), then Redis drops them. */
const RETENTION = {
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 7 * 86_400, count: 1_000 },
};

/** The release job's data (new key, now) and options (shape of BullMQ JobsOptions). */
export function followupReleaseJob(
  input: FollowupReleaseInput,
  releaseKey: string,
  releasedAt: Date = new Date(),
) {
  const data: FollowupReleaseJobData = {
    releaseKey,
    termId: input.termId,
    releasedAt: releasedAt.toISOString(),
    trigger: input.trigger,
  };
  const opts = {
    jobId: releaseKey,
    attempts: FOLLOWUP_RELEASE_ATTEMPTS,
    backoff: { type: 'exponential', delay: FOLLOWUP_RELEASE_BACKOFF_MS },
    ...RETENTION,
  };
  return { name: FOLLOWUP_RELEASE_JOB, data, opts };
}

/** Options of one send job: id = idempotency key, 8 attempts on the B4 schedule. */
export function followupSendJobOptions(releaseKey: string, studentCode: string) {
  return {
    jobId: followupIdempotencyKey(releaseKey, studentCode),
    attempts: FOLLOWUP_MAX_ATTEMPTS,
    backoff: { type: FOLLOWUP_BACKOFF_TYPE },
    ...RETENTION,
  };
}

/** Wait before the next attempt after `attempt` (1-based) failed; Retry-After wins, capped. */
export function followupBackoffMs(attempt: number, retryAfterMs?: number | null): number {
  const schedule =
    FOLLOWUP_BACKOFF_MS[Math.min(Math.max(attempt, 1), FOLLOWUP_BACKOFF_MS.length) - 1] ?? 0;
  if (retryAfterMs === null || retryAfterMs === undefined || !Number.isFinite(retryAfterMs)) {
    return schedule;
  }
  return Math.min(Math.max(retryAfterMs, 0), FOLLOWUP_RETRY_AFTER_MAX_MS);
}

export interface FollowupConfigInput {
  NODE_ENV?: string | undefined;
  /** The Part B switch (envFields.optInFlag). Off unless it is true. */
  FOLLOWUP_POSTS_ENABLED?: boolean | undefined;
  FOLLOWUP_BASE_URL?: string | undefined;
  FOLLOWUP_USERNAME?: string | undefined;
  FOLLOWUP_PASSWORD?: string | undefined;
}

export interface FollowupConfigStatus {
  enabled: boolean;
  /** Why the feature is off; names variables only, never values. Null when enabled. */
  reason: string | null;
}

const blank = (v: string | undefined) => v === undefined || v.trim() === '';

/**
 * The feature is on only when FOLLOWUP_POSTS_ENABLED is true, all three variables are set and the URL is https (http is allowed
 * in development and test only). Reasons never contain a value.
 */
export function followupConfigStatus(env: FollowupConfigInput): FollowupConfigStatus {
  if (env.FOLLOWUP_POSTS_ENABLED !== true) {
    return { enabled: false, reason: 'FOLLOWUP_POSTS_ENABLED is not true' };
  }
  const missing = (['FOLLOWUP_BASE_URL', 'FOLLOWUP_USERNAME', 'FOLLOWUP_PASSWORD'] as const).filter(
    (name) => blank(env[name]),
  );
  if (missing.length > 0) {
    return { enabled: false, reason: `${missing.join(', ')} not set` };
  }
  let url: URL;
  try {
    url = new URL((env.FOLLOWUP_BASE_URL ?? '').trim());
  } catch {
    return { enabled: false, reason: 'FOLLOWUP_BASE_URL is not a valid URL' };
  }
  if (url.username || url.password || url.search || url.hash) {
    return {
      enabled: false,
      reason: 'FOLLOWUP_BASE_URL must not carry credentials, a query or a fragment',
    };
  }
  const devOrTest = env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  if (url.protocol === 'https:') return { enabled: true, reason: null };
  if (url.protocol === 'http:' && devOrTest) return { enabled: true, reason: null };
  return {
    enabled: false,
    reason: devOrTest
      ? 'FOLLOWUP_BASE_URL must be an http(s) URL'
      : 'FOLLOWUP_BASE_URL must be https outside development and test',
  };
}

/** The base URL without trailing slashes, for joining the B1 / B2 paths. */
export function followupBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}
