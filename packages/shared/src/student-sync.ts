/**
 * "Sync this student" (docs/decisions.md SS1–SS9): one student's marks and comments of one term,
 * from the term's ACTIVE sheet, through the same apply code as the full sync. The preview runs it
 * in a transaction that is rolled back; the job applies it only when the sheet still gives the
 * same changes (`changeHash`).
 */

export type StudentChangeKind =
  | 'MARK'
  | 'COMMENT'
  | 'ENROLLMENT_NEW'
  | 'ENROLLMENT_MISSING'
  /** Flagged missing before, listed in the tab again (old/new null). */
  | 'ENROLLMENT_RELISTED';

/** A mark as stored: `mark` is the decimal as text, null when the status carries none. */
export interface StudentMarkValue {
  status: string;
  mark: string | null;
}

export interface StudentChange {
  kind: StudentChangeKind;
  courseKey: string;
  subject: string;
  sheetTab: string;
  criterionKey?: string;
  criterionLabel?: string;
  /** MARK: StudentMarkValue (null: no mark yet). COMMENT: plain text (null: none). */
  old: StudentMarkValue | string | null;
  new: StudentMarkValue | string | null;
}

export interface StudentSyncCounts {
  marksNew: number;
  marksChanged: number;
  marksCleared: number;
  commentsChanged: number;
  commentsCleared: number;
  enrollmentsNew: number;
  enrollmentsMissing: number;
  enrollmentsRelisted: number;
  /** Marks already equal to the sheet. */
  unchanged: number;
}

export interface StudentSyncSkippedTab {
  sheetTab: string;
  subject: string;
  code: 'SUBJECT_NEEDS_FULL_SYNC' | string;
  message: string;
}

export interface StudentSyncWarning {
  code: string;
  message: string;
  sheetTab?: string;
}

export interface StudentSyncPreview {
  studentId: string;
  studentCode: string;
  termId: string;
  termNumber: number;
  changeHash: string;
  /** Ordered by subject, then criterion. */
  changes: StudentChange[];
  counts: StudentSyncCounts;
  skippedTabs: StudentSyncSkippedTab[];
  /** Includes STUDENT_PROFILE_DIFFERS ("run a full term sync"). */
  warnings: StudentSyncWarning[];
  /** False when there is nothing to change. */
  canConfirm: boolean;
}

/** Body of POST /admin/students/:id/terms/:termId/sync. */
export interface StudentSyncRequest {
  changeHash: string;
}

/** Why a student sync (or its preview) was refused; nothing was changed. */
export const STUDENT_SYNC_REFUSALS = [
  'NO_ACTIVE_SHEET',
  'SOURCE_NOT_ACTIVE',
  'GENERATION_ARCHIVED',
  'GENERATION_GRADUATED',
  'REPLACEMENT_PENDING',
  'SYNC_IN_PROGRESS',
  'STUDENT_NOT_FOUND',
  'STUDENT_NOT_IN_TERM_GENERATION',
  'STUDENT_NOT_IN_SHEET',
  'DUPLICATE_IN_ROSTER',
  'NO_TERM_ENROLLMENT',
  'STUDENT_NAME_MISMATCH',
  'STUDENT_IN_OTHER_GENERATION',
  'STUDENT_ID_CONFLICT',
  'STUDENT_SHEET_CHANGED',
  'STUDENT_DELETED',
  'NOTHING_TO_SYNC',
] as const;

export function emptyStudentSyncCounts(): StudentSyncCounts {
  return {
    marksNew: 0,
    marksChanged: 0,
    marksCleared: 0,
    commentsChanged: 0,
    commentsCleared: 0,
    enrollmentsNew: 0,
    enrollmentsMissing: 0,
    enrollmentsRelisted: 0,
    unchanged: 0,
  };
}

/** Counts of a change list; `unchanged` (marks equal to the sheet) is added by the caller. */
export function countStudentChanges(changes: readonly StudentChange[]): StudentSyncCounts {
  const counts = emptyStudentSyncCounts();
  for (const c of changes) {
    if (c.kind === 'ENROLLMENT_NEW') counts.enrollmentsNew++;
    else if (c.kind === 'ENROLLMENT_MISSING') counts.enrollmentsMissing++;
    else if (c.kind === 'ENROLLMENT_RELISTED') counts.enrollmentsRelisted++;
    else if (c.kind === 'COMMENT') {
      if (c.new === null) counts.commentsCleared++;
      else counts.commentsChanged++;
    } else {
      const next = c.new as StudentMarkValue | null;
      if (c.old === null) counts.marksNew++;
      else if (next?.status === 'CLEARED') counts.marksCleared++;
      else counts.marksChanged++;
    }
  }
  return counts;
}
