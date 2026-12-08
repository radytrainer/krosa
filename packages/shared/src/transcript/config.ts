import { SCHOOL_TIME_ZONE } from '../generation-status.js';
import { TERMS_PER_GENERATION } from '../terms.js';
import type { TranscriptCategory } from './types.js';

/**
 * The transcript rules, in one place (docs/plan-transcript-export.md §3, decisions.md
 * "Transcripts (2026-12-01)"). To change a rule, change it here; the unit tests in
 * transcript.spec.ts name the edge cases each rule must keep.
 */

/**
 * Score on the transcript: a whole number, half up, rounded ONCE from the exact score
 * (`finalScoreExact`). Never round to 2 dp first: an exact 84.495 would become 84.50 and then 85.
 * To print decimals, raise TRANSCRIPT_SCORE_DP (the template's Score column fits 2 dp).
 */
export const TRANSCRIPT_SCORE_ROUNDING = 'HALF_UP' as const;
export const TRANSCRIPT_SCORE_DP = 0;

/**
 * The letter comes from the ROUNDED score (an exact 84.5 prints 85 and A), so the printed score
 * and letter always agree. Set to 'EXACT' to grade the exact score instead (84.5 → B+).
 */
export const TRANSCRIPT_GRADE_FROM: 'ROUNDED' | 'EXACT' = 'ROUNDED';

/**
 * Categories in page order. `NONE` is a deliberate empty category cell (an internship), not
 * "missing". Rows with no category yet come last, in a group with an empty cell, and warn.
 */
export const TRANSCRIPT_CATEGORIES: readonly { code: TranscriptCategory; label: string }[] = [
  { code: 'IT_TRAINING', label: 'IT Training' },
  { code: 'GENERAL_TRAINING', label: 'General Training' },
  { code: 'NONE', label: '' },
];

export const TRANSCRIPT_CATEGORY_CODES: readonly TranscriptCategory[] = TRANSCRIPT_CATEGORIES.map(
  (c) => c.code,
);

/** Issue date, English month names: `01 December 2026`. */
export const TRANSCRIPT_DATE_FORMAT = 'dd MMMM yyyy';
/** The issue date defaults to today in this zone. */
export const TRANSCRIPT_TIME_ZONE = SCHOOL_TIME_ZONE;
/** The template has a page break before this term's table. */
export const TRANSCRIPT_PAGE_BREAK_BEFORE_TERM = 4;
export const TRANSCRIPT_TERMS = TERMS_PER_GENERATION;

/** Official title and signer fields: trimmed, at most this many characters. */
export const TRANSCRIPT_TEXT_MAX = 200;
/** Study status reason: at most this many characters. */
export const STUDY_STATUS_REASON_MAX = 200;
/** Each name part in a file name: at most this many characters. */
export const TRANSCRIPT_FILE_NAME_PART_MAX = 60;

/** Signature upload: PNG or JPEG, at most 1 MB and 3000 × 3000 pixels. */
export const SIGNATURE_MAX_BYTES = 1024 * 1024;
export const SIGNATURE_MAX_SIDE = 3000;

/** A generation export's ZIP is kept this long, then the worker drops it (status EXPIRED). */
export const TRANSCRIPT_EXPORT_TTL_MS = 60 * 60 * 1000;
/** How often the worker expires old ZIPs. */
export const TRANSCRIPT_EXPIRY_SWEEP_MS = 10 * 60 * 1000;

/** BullMQ queue for generation exports (separate from sync and notify). */
export const TRANSCRIPT_QUEUE = 'transcripts';
export const TRANSCRIPT_EXPORT_JOB = 'transcript-export';
export const TRANSCRIPT_EXPIRE_JOB = 'transcript-expire';

export interface TranscriptExportJobData {
  exportId: string;
}

/** The job id equals the export row id, so one export can never be queued twice. */
export function transcriptJobOptions(exportId: string) {
  return {
    jobId: exportId,
    attempts: 1,
    removeOnComplete: { age: 7 * 24 * 3600, count: 1_000 },
    removeOnFail: { age: 30 * 24 * 3600 },
  };
}
