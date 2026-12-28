/**
 * Generation lifecycle (decisions GL): `ARCHIVED` is stored; `GRADUATED` is computed, never
 * stored: an ACTIVE generation whose end date is before today in the school's time zone.
 * Graduated generations are read-only (except a few corrections) and never sync.
 */

/** The school's time zone. Dates such as "today" and transcript issue dates use it. */
export const SCHOOL_TIME_ZONE = 'Asia/Phnom_Penh';

export type GenerationLifecycle = 'ACTIVE' | 'GRADUATED' | 'ARCHIVED';

const DAY_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: SCHOOL_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Today's date in the school's time zone, `YYYY-MM-DD`. */
export function schoolToday(now: Date): string {
  const parts = DAY_FORMAT.formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * A date-only value as `YYYY-MM-DD`. Prisma returns `@db.Date` columns as a Date at UTC
 * midnight, so the UTC calendar day is the stored day.
 */
export function dateOnly(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

export function generationStatus(
  g: { status: 'ACTIVE' | 'ARCHIVED'; endDate: Date | string | null },
  now: Date,
): GenerationLifecycle {
  if (g.status === 'ARCHIVED') return 'ARCHIVED';
  if (g.endDate !== null && dateOnly(g.endDate) < schoolToday(now)) return 'GRADUATED';
  return 'ACTIVE';
}

/** Rows each generation deletion removes (GET deletion-preview, DELETE /admin/generations/:id). */
export interface GenerationDeletionCounts {
  terms: number;
  offerings: number;
  criteria: number;
  schemes: number;
  schemeItems: number;
  students: number;
  users: number;
  sessions: number;
  studentTerms: number;
  studentIssues: number;
  /** Teacher comments are stored on enrollments (teacher_comment) and go with them. */
  enrollments: number;
  scores: number;
  scoreRevisions: number;
  sources: number;
  tabMappings: number;
  columnMappings: number;
  previews: number;
  syncJobs: number;
  syncErrors: number;
  termClasses: number;
  termPrograms: number;
  gradeScales: number;
  gradeBands: number;
  chatLinks: number;
  chatLinkCodes: number;
  notifications: number;
  transcriptExports: number;
  followupCards: number;
  followupComments: number;
  followupFiles: number;
}

// GET /admin/generations/:id/deletion-preview
export interface GenerationDeletionPreview {
  generationId: string;
  code: string;
  archived: boolean;
  /** A sync job of the generation is unfinished or a transcript export is queued or running. */
  busy: boolean;
  counts: GenerationDeletionCounts;
}

// DELETE /admin/generations/:id  body { confirmCode, password }
export interface GenerationDeletionResult {
  deleted: true;
  counts: GenerationDeletionCounts;
}

// GET /admin/generations/:id/code-change?code=NEW
export interface CodeChangeCheck {
  code: string;
  /** The code matches the create rule (2–32 letters, digits, "_" or "-"). */
  valid: boolean;
  /** Another generation already uses the code (case-insensitive). */
  taken: boolean;
  sheets: {
    /** ACTIVE and PENDING sheets of the generation. */
    total: number;
    /** `_meta` generation_code is the old code: these sheets stop syncing until updated. */
    willMismatch: number;
    /** `_meta` generation_code already is the new code. */
    alreadyNew: number;
    /** `_meta` names a third code (neither the old nor the new one). */
    other: number;
    /** `_meta` could not be read, is missing, or has no generation_code. */
    unreadable: number;
  };
}

/** Rows a student deletion removes. Teacher comments go with the enrollments. */
export interface StudentDeletionCounts {
  enrollments: number;
  scores: number;
  scoreRevisions: number;
  studentTerms: number;
  studentIssues: number;
  sessions: number;
}

export type StudentDeletionReason =
  | 'NAME_EDITED'
  | 'SIGNED_IN'
  | 'PASSWORD_CHANGED'
  /** The student has a follow-up card (decisions.md SF9). */
  | 'HAS_FOLLOWUP_CARD'
  /** Data (marks, a comment, a term enrollment) in a term whose synced sheet was removed (`termNumber`). */
  | 'TERM_SHEET_REMOVED'
  /** Data in a term that has no connected sheet: never connected, or only PENDING (`termNumber`). */
  | 'TERM_NO_SHEET'
  | 'LISTED_IN_ROSTER'
  | 'SYNC_RUNNING';

// GET /admin/students/:id/deletion-check
export interface StudentDeletionCheck {
  allowed: boolean;
  reason: StudentDeletionReason | null;
  /** The (lowest) term of TERM_SHEET_REMOVED / TERM_NO_SHEET; null for every other reason. */
  termNumber: number | null;
  counts: StudentDeletionCounts;
}

// DELETE /admin/students/:id  body { confirmStudentId }
export interface StudentDeletionResult {
  deleted: true;
  counts: StudentDeletionCounts;
}
