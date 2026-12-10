/**
 * Follow-up integration, Part B (docs/integration/follow-up-api.md B1–B5, decisions.md
 * FU15–FU20): constants shared by the API (producer, in the release transaction) and the worker
 * (sender). The database rows (`followup_releases`, `followup_posts`) are the authority; a queue
 * job only carries a post id. Browser-safe: no node imports.
 */
export const FOLLOWUP_QUEUE = 'followup';
export const FOLLOWUP_SEND_JOB = 'followup.send';
/** Attempts per post (B4), counted in `followup_posts.attempts`. After the last: DEAD. */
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
/** One request (sign-in or post) is abandoned after this long and counted as retryable. */
export const FOLLOWUP_TIMEOUT_MS = 10_000;
/** Their token is kept until this long before its `expiresAt` (FU19). */
export const FOLLOWUP_TOKEN_SKEW_MS = 60_000;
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

/** Which release action queued the posts (`followup_releases.trigger`). */
export type FollowupTrigger = 'TERM' | 'SOURCE' | 'AFTER_SYNC';

export interface FollowupSendJobData {
  postId: string;
}

/** One failed subject, as snapshotted at release and sent in B2 `failedSubjects`. */
export interface FollowupFailedSubject {
  subjectCode: string;
  subjectName: string;
  /** 2 decimals, as students see it. */
  finalScore: string;
  grade: string;
}

/** `<releaseId>.<studentCode>`: unique per release action and student, reused on every retry. */
export function followupIdempotencyKey(releaseId: string, studentCode: string): string {
  return `${releaseId}.${studentCode}`;
}

/**
 * Queue options for a post (shape of BullMQ JobsOptions, kept dependency-free). The job id is the
 * post id, so a post is never queued twice while it is pending. One BullMQ attempt: retries are
 * scheduled by the worker (delayed job) so `Retry-After` and the B4 schedule are honoured, and
 * counted in the database row.
 */
export function followupJobOptions(postId: string, delayMs = 0) {
  return {
    jobId: postId,
    attempts: 1,
    ...(delayMs > 0 ? { delay: delayMs } : {}),
    removeOnComplete: { age: 7 * 24 * 3600, count: 5_000 },
    removeOnFail: { age: 30 * 24 * 3600 },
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
 * The feature is on only when all three variables are set and the URL is https (http is allowed
 * in development and test only). Reasons never contain a value.
 */
export function followupConfigStatus(env: FollowupConfigInput): FollowupConfigStatus {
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
