/**
 * Response shapes of the admin API (docs/api-specification.md §4). Student result views come
 * from @ssrs/shared, which the API also uses, so both sides share one contract.
 */
export type {
  CourseResultView,
  CourseStatus,
  CriterionResultView,
  StudentCourseListItem,
  StudentProfileView,
  StudentResultsView,
  StudentSummaryView,
  TermResultView,
  TermSummary,
  TermSummaryView,
  TopScoringSubject,
  TopScoringView,
} from '@ssrs/shared';
export type {
  MeRole,
  Permission,
  StaffAccount,
  StaffCredential,
  StaffRoleCode,
  StudentAccount,
  StudentAccountGroup,
} from '@ssrs/shared';
import type {
  ChatLinkStatus,
  ChatNotificationKind,
  ChatNotificationStatus,
  MeRole,
  Permission,
} from '@ssrs/shared';
export type { ChatLinkStatus, ChatNotificationKind, ChatNotificationStatus };

export interface Paginated<T> {
  data: T[];
  meta: { page: number; pageSize: number; total: number };
}

export interface Me {
  id: string;
  /** Null when a staff account has no role yet: it may only change its own password. */
  role: MeRole | null;
  /** What this account may do, from its role in the database. */
  permissions: Permission[];
  username: string;
  displayName: string | null;
  mustChangePassword: boolean;
  student: { id: string; studentCode: string; fullName: string } | null;
  /** Session rules from configuration (inactivity limit, how often a visible tab reports activity). */
  session?: { idleTimeoutSeconds: number; heartbeatIntervalSeconds: number };
}

/** Why the server ended a session (401 codes and live `ended` reasons the browser reacts to). */
export type SessionEndReason = 'SIGNED_IN_ELSEWHERE' | 'IDLE_TIMEOUT' | 'REVOKED';

export interface Term {
  id: string;
  number: number;
  name: string;
  startDate: string | null;
  endDate: string | null;
}

export interface TermDetail extends Term {
  subjects: number;
  visibleSubjects: number;
  /** Telegram group notice state for this term. */
  notice?: TermNoticeState;
}

/**
 * Generation lifecycle and the edit-code / deletion contracts come from @ssrs/shared
 * (generation-status.ts), which the API also uses. GRADUATED is computed, never stored: ACTIVE with
 * an end date before today in Phnom Penh (read-only until the end date moves forward).
 */
import type { GenerationLifecycle } from '@ssrs/shared';
export type {
  CodeChangeCheck,
  GenerationDeletionCounts,
  GenerationDeletionPreview,
  GenerationDeletionResult,
  GenerationLifecycle,
  StudentDeletionCheck,
  StudentDeletionCounts,
  StudentDeletionReason,
  StudentDeletionResult,
} from '@ssrs/shared';

export interface Generation {
  id: string;
  code: string;
  name: string;
  startDate: string;
  endDate: string | null;
  status: GenerationLifecycle;
  /** No end date set: the generation can never become Graduated by itself. */
  endDateMissing: boolean;
  /** Batch number printed on transcripts. */
  batchNumber: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface GenerationDetail extends Generation {
  terms: TermDetail[];
  counts: { students: number; offerings: number; sources: number };
  /** The generation has an active Telegram group (linked, verified, on, bot configured). */
  groupActive?: boolean;
}

export interface Source {
  id: string;
  generation: { id: string; code: string; name: string };
  term: { id: string; number: number; name: string };
  rosterTab: string;
  spreadsheetId: string;
  spreadsheetUrl: string;
  label: string;
  spreadsheetTitle: string | null;
  status: 'ACTIVE' | 'PENDING' | 'DISABLED';
  lastSyncedAt: string | null;
  lastSyncJobId: string | null;
  ownedOfferings: number;
  createdBy: { id: string; username: string };
  createdAt: string;
}

export interface SheetIssue {
  severity: 'ERROR' | 'WARNING';
  scope?: string;
  code: string;
  message: string;
  sheetTab?: string | null;
  rowNumber?: number | null;
  columnKey?: string | null;
  studentCode?: string | null;
  courseKey?: string | null;
  criterionKey?: string | null;
  rawValue?: string | null;
}

export type ColumnRole =
  | 'STUDENT_ID'
  | 'FIRST_NAME'
  | 'LAST_NAME'
  | 'FULL_NAME'
  | 'GENDER'
  | 'CLASS'
  | 'PROGRAM'
  | 'ROW_NUMBER'
  | 'CRITERION'
  | 'REFERENCE_TOTAL'
  | 'COMMENT'
  | 'IGNORE';

export interface ColumnMapping {
  /** Null only when the column is missing from the sheet. */
  columnIndex: number | null;
  /** A reopened tab's column the sheet no longer has (decisions.md TD2); kept until confirmed. */
  missingFromSheet: boolean;
  headerLabel: string | null;
  groupLabel: string | null;
  role: ColumnRole;
  criterionId: string | null;
  proposedName: string | null;
  proposedWeight: string | null;
}

export interface TabMapping {
  id: string;
  tabName: string;
  status: 'DRAFT' | 'CONFIRMED' | 'IGNORED';
  version: number;
  headerRow: number;
  offeringId: string | null;
  confirmedAt: string | null;
  /** SHARED, a program code, or null (the sync guesses it from who the tab lists). */
  audience: string | null;
  columns: ColumnMapping[];
  carriedFrom: { subject: string; headersMatch: boolean } | null;
}

export interface SheetCheck {
  spreadsheetId: string;
  spreadsheetTitle: string;
  tabs: string[];
}

export interface TermWorkbooks {
  generation: { id: string; code: string; name: string };
  term: { id: string; number: number; name: string };
  active: Source | null;
  pending: (Source & { previewState: 'NONE' | 'NOT_CONFIRMED' | 'CONFIRMED' }) | null;
  history: Source[];
  runningJobId: string | null;
}

export interface ImpactCounts {
  new: number;
  changed: number;
  unchanged: number;
  invalid: number;
}

/** Teacher comments a sync would write; missing on previews run before comments were counted. */
export interface CommentCounts {
  new: number;
  changed: number;
  cleared: number;
  unchanged: number;
  tooLong: number;
}

export interface PreviewTab {
  tabName: string;
  subject: string;
  status: 'OK' | 'MISSING' | 'HEADERS_CHANGED' | 'INVALID';
  scores: ImpactCounts;
  comments?: CommentCounts;
  /** Stored marks that a now-blank cell would clear. */
  cleared: number;
  weightsChanged: boolean;
}

export interface RemovedSubject {
  offeringId: string;
  subject: string;
  tabName: string | null;
  students: number;
  scores: number;
}

export interface SheetComparison {
  kept: string[];
  added: { subject: string; tabName: string; returning: boolean }[];
  removed: RemovedSubject[];
  possibleRenames: { from: string; to: string }[];
  blockers: string[];
}

export interface SheetPreview {
  id: string;
  createdAt: string;
  confirmedAt: string | null;
  summary: {
    spreadsheetTitle: string;
    canConfirm: boolean;
    students: ImpactCounts;
    scores: ImpactCounts;
    comments?: CommentCounts;
    /** Missing on previews run before term enrollments existed. */
    termEnrollments?: { created: number; classChanged: number; unchanged: number; blocked: number };
    programChanges?: { studentCode: string; from: string; to: string }[];
    studentIssues?: Record<string, number>;
    tabs: PreviewTab[];
    unmappedTabs: string[];
    comparison: SheetComparison;
    missingStudents: { total: number; sample: { studentCode: string; fullName: string }[] };
    /** The issues themselves are paged: GET /admin/sources/:id/preview/:previewId/issues. */
    issueCounts: { total: number; errors: number; warnings: number };
    firstErrors: string[];
    issuesTruncated: boolean;
    /**
     * A different spreadsheet replacing the term's data: what is deleted for good. Null when it
     * is not a replacement; missing on previews run before replacements were counted.
     */
    replacement?: Replacement | null;
    /** Terms 2–5: the roster against earlier terms. Null for Term 1. */
    rosterCheck?: RosterCheck | null;
    /** Same ID, different name: the student's rows are skipped (STUDENT_NAME_MISMATCH). */
    nameMismatches?: NameIssue[];
    /** Same name with first and last swapped or words reordered: imported, warning only. */
    nameOrderWarnings?: NameIssue[];
    /** IDs from another generation or used by an admin: the student's rows are skipped. */
    studentConflicts?: StudentConflict[];
  };
}

/** Counts of what a replacement deletes (also `counts.replacement` on a sync job). */
export type ReplacementCounts = {
  subjects: number;
  scoreRows: number;
  scoreHistoryRows: number;
  comments: number;
  enrollments: number;
  termEnrollments: number;
  accounts: number;
  /** Accounts the deletion would take but keeps (logged in, name edited by an admin, or with a follow-up card). */
  accountsProtected?: number;
};

export interface Replacement {
  /** `${generation.code} Term ${term.number}`: typed exactly to confirm. */
  termLabel: string;
  oldSourceId: string | null;
  subjects: {
    kept: string[];
    added: string[];
    deleted: {
      offeringId: string;
      subject: string;
      students: number;
      scores: number;
      comments: number;
    }[];
  };
  students: {
    kept: number;
    added: number;
    dataRemoved: { studentCode: string; fullName: string }[];
    accountsDeleted: { studentCode: string; fullName: string }[];
    /** Missing on previews run before protected accounts were counted. */
    accountsProtected?: {
      studentCode: string;
      fullName: string;
      reason: 'LOGGED_IN' | 'NAME_EDITED' | 'FOLLOWUP_CARD';
    }[];
  };
  counts: ReplacementCounts;
  manifestHash: string;
}

export interface RosterCheck {
  earlierTerms: number[];
  missing: { studentCode: string; fullName: string; lastTerm: number }[];
  new: { studentCode: string; fullName: string; existingAccount: boolean }[];
}

export interface NameIssue {
  sheetTab: string;
  rowNumber: number;
  studentCode: string;
  sheetName: string;
  systemName: string;
}

export interface StudentConflict {
  sheetTab: string;
  rowNumber: number;
  studentCode: string;
  code: 'STUDENT_IN_OTHER_GENERATION' | 'STUDENT_ID_CONFLICT';
}

/** POST /admin/sources/:id/preview/:previewId/confirm. */
export interface ConfirmPreviewBody {
  acknowledgeRemovals?: boolean;
  /** Required for a replacement: equal to `replacement.termLabel` after trim. */
  confirmTermLabel?: string;
  /** Required when the roster check lists anyone. */
  rosterChecked?: boolean;
}

/** PATCH /admin/students/:id/name. */
export interface EditStudentNameBody {
  firstName?: string | null;
  lastName?: string | null;
  fullName?: string;
}

/** One page of a preview's issues. */
export interface PreviewIssuePage extends Paginated<SheetIssue> {
  tabs: string[];
  /** Issues found but past the storage cap. */
  notListed: number;
}

export interface DetectedTab {
  tabName: string;
  mapping: TabMapping | null;
  /** A reopened tab: the audience the sheet now suggests (never applied), or null. */
  audienceSuggestion: string | null;
  detected: {
    headerRow: number;
    totalWeight: string | null;
    studentRows: number;
    unknownStudents: number;
    crossCheck: {
      comparableRows: number;
      mismatchedRows: number;
      blanksAsZeroRows: number;
    } | null;
    headersChanged: boolean;
  } | null;
}

export interface Detection {
  spreadsheetTitle: string;
  fatal: boolean;
  rosterTab: string | null;
  rosterStudents: number;
  issues: SheetIssue[];
  issuesTruncated: boolean;
  tabs: DetectedTab[];
  /** What this run changed or found, against the saved mappings (decisions.md TD2). */
  changes: DetectionChange[];
}

export interface DetectionChange {
  tabName: string;
  kind:
    | 'TAB_NEW'
    | 'TAB_GONE'
    | 'COLUMN_ADDED'
    | 'COLUMN_MISSING'
    | 'COLUMN_RETURNED'
    | 'HEADERS_CHANGED'
    | 'AUDIENCE_SUGGESTED';
  detail: string | null;
}

export type AccountStatus = 'PENDING' | 'ACTIVE' | 'DISABLED';

export interface Student {
  id: string;
  studentCode: string;
  fullName: string;
  /** From the sheet's first and last name columns, when it has them. */
  firstName?: string | null;
  lastName?: string | null;
  gender: 'FEMALE' | 'MALE' | 'OTHER' | 'UNSPECIFIED';
  /** The latest term's class and program. */
  className: string | null;
  program: { code: string; name: string } | null;
  generation: { id: string; code: string; name: string };
  terms: StudentTerm[];
  account: {
    status: AccountStatus;
    mustChangePassword: boolean;
    temporaryPasswordExpiresAt: string | null;
    lastLoginAt: string | null;
    locked: boolean;
  };
  createdAt: string;
  updatedAt: string;
  /** Transcript eligibility; date and reason are set unless ACTIVE. */
  studyStatus: StudyStatus;
  studyStatusDate: string | null;
  studyStatusReason: string | null;
}

export interface StudentTerm {
  termId: string;
  termNumber: number;
  termName: string;
  program: { code: string; name: string };
  className: string;
  /** ADMIN: set by an admin; the sync keeps the program. */
  programSource: 'SHEET' | 'ADMIN';
}

export interface Program {
  id: string;
  code: string;
  name: string;
  aliases: string[];
}

export interface TermClasses {
  termId: string;
  termNumber: number;
  termName: string;
  generationId: string;
  programs: {
    id: string;
    code: string;
    name: string;
    classes: { id: string; name: string; students: number }[];
  }[];
}

export type StudentIssueKind =
  | 'UNDETERMINED_PROGRAM'
  | 'PROGRAM_CONFLICT'
  | 'PROGRAM_SWITCH'
  | 'UNKNOWN_CLASS'
  | 'DUPLICATE_IN_ROSTER';

export interface StudentIssue {
  id: string;
  termId: string;
  studentId: string | null;
  studentCode: string;
  fullName: string | null;
  kind: StudentIssueKind;
  detail: Record<string, unknown>;
  syncJobId: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolution: string | null;
}

export interface IssuedCredential {
  studentCode: string;
  temporaryPassword: string;
  expiresAt: string;
}

export type SyncStatus =
  'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'SUCCEEDED_WITH_ERRORS' | 'FAILED' | 'CANCELLED';
export type SyncScope = 'SOURCE' | 'GENERATION' | 'ALL';

export interface SyncJob {
  id: string;
  scope: SyncScope;
  status: SyncStatus;
  phase: string | null;
  progress: { current: number; total: number };
  /**
   * Per entity, per outcome. `newStudents.ids` lists the students this job created (for issuing
   * their passwords); `replacement` what a sheet replacement deleted.
   */
  counts:
    | (Record<string, Record<string, number> | number | { ids: string[] }> & {
        newStudents?: { ids: string[] };
        replacement?: ReplacementCounts;
      })
    | null;
  errorCount: number;
  warningCount: number;
  failureCode: string | null;
  failureMessage: string | null;
  source: {
    id: string;
    label: string;
    spreadsheetId: string;
    generation: { id: string; code: string; name: string };
    term: { id: string; number: number; name: string };
  } | null;
  generation: { id: string; code: string; name: string } | null;
  termNumber: number | null;
  /** Set when the job synced one student ("Sync this student"); null for a whole-sheet sync. */
  student?: { id: string; studentCode: string } | null;
  /** "Release scores after sync" was ticked for this run. */
  releaseAfterSync: boolean;
  requestedBy: { id: string; username: string };
  parentId: string | null;
  retryOfId: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** A dashboard job without `sync.read`: no sheet, staff account, student, counts or error text. */
export type SyncJobSummary = Pick<
  SyncJob,
  | 'id'
  | 'scope'
  | 'status'
  | 'phase'
  | 'progress'
  | 'errorCount'
  | 'warningCount'
  | 'failureCode'
  | 'generation'
  | 'termNumber'
  | 'queuedAt'
  | 'startedAt'
  | 'finishedAt'
> & {
  source: Pick<NonNullable<SyncJob['source']>, 'generation' | 'term'> | null;
  /** A one-student sync; whose is not said. */
  singleStudent: boolean;
};

/** What a row of the jobs table needs; a whole SyncJob is one too. */
export type SyncJobRow = Omit<SyncJobSummary, 'singleStudent'> &
  Partial<Pick<SyncJobSummary, 'singleStudent'> & Pick<SyncJob, 'student' | 'requestedBy'>>;

export interface SyncJobDetail extends SyncJob {
  children: SyncJob[];
}

export interface SyncError extends SheetIssue {
  id: string;
  /** The workbook that found it; null for a job-level issue. */
  source: { id: string; label: string } | null;
}

export interface SyncErrorPage extends Paginated<SyncError> {
  tabs: string[];
  /** Issues counted on the job but past the storage cap. */
  notListed: number;
}

export interface SyncTargetOption {
  id: string;
  code: string;
  name: string;
  terms: { id: string; number: number; name: string }[];
}

export interface AuditEntry {
  id: string;
  action: string;
  actorType: 'USER' | 'SYSTEM';
  /** Null for the system, or for a user whose account was deleted (`actorUserId` still set). */
  actor: { id: string; username: string; role: string | null } | null;
  actorUserId?: string | null;
  entityType: string | null;
  entityId: string | null;
  metadata: Record<string, unknown>;
  ip: string | null;
  userAgent: string | null;
  requestId: string | null;
  createdAt: string;
}

export interface Dashboard {
  generations: { active: number; graduated: number; archived: number };
  students: { total: number; pending: number; active: number; disabled: number };
  sources: { active: number; disabled: number };
  offerings: { total: number; visible: number; withoutPublishedScheme: number };
  jobs: { active: number; failedRecently: number; failedWindowDays: number };
  /** Whole jobs with `sync.read`, summaries without it. */
  recentJobs: SyncJobRow[];
}

/** Release state of a source's term (decisions.md R1–R5). EMPTY: nothing synced yet. */
export type ReleaseState = 'RELEASED' | 'HIDDEN' | 'PARTLY_RELEASED' | 'EMPTY';

/** GET /admin/sources/release and GET /admin/sync/plan. */
export interface SourceReleaseView {
  sourceId: string;
  label: string;
  status: 'ACTIVE' | 'PENDING' | 'DISABLED';
  generation: { id: string; name: string };
  term: { id: string; number: number; name: string };
  state: ReleaseState;
  subjects: number;
  visibleSubjects: number;
  students: number;
  /** That source's generation has an active Telegram group (linked, verified, on). */
  groupActive: boolean;
}

/** Response of POST /admin/sources/release, one per source. */
export interface SourceReleaseResult {
  sourceId?: string;
  termId?: string;
  visible?: boolean;
  /** null when no notice was asked for. */
  notice?: NoticeOutcome;
}

/** Whether a release queued a group notice: null when not asked. */
export type NoticeOutcome = 'QUEUED' | 'NOT_SENT' | null;

/** Group chat notices (docs/plan-group-chat-notifications.md). */
export interface GroupChatView {
  botConfigured: boolean;
  botUsername: string | null;
  link: null | {
    status: ChatLinkStatus;
    brokenReason: string | null;
    enabled: boolean;
    verifiedAt: string | null;
    linkedAt: string;
    lastSentAt: string | null;
    lastErrorCode: string | null;
    lastErrorAt: string | null;
  };
  /** Newest unused, unrevoked, unexpired code. The code itself is only shown once. */
  pendingCode: null | { expiresAt: string };
  /** The results link the notices carry (`WEB_ORIGIN/student/results`). */
  resultsUrl?: string;
  /** botConfigured && LINKED && verified && enabled. */
  active: boolean;
  lastTest: null | { status: ChatNotificationStatus; reason: string | null; createdAt: string };
}

export interface LinkCodeView {
  code: string;
  /** `/link@<bot> <code>`, to type in the group. */
  command: string;
  expiresAt: string;
}

export interface NoticeView {
  id: string;
  kind: ChatNotificationKind;
  status: ChatNotificationStatus;
  reason: string | null;
  termNumber: number | null;
  createdAt: string;
  sentAt: string | null;
}

export interface NoticePage {
  items: NoticeView[];
  page: number;
  pageSize: number;
  total: number;
}

/** Per-term notice state on the generation detail. */
export interface TermNoticeState {
  lastAt: string | null;
  lastKind: ChatNotificationKind | null;
  /** When the next release or update notice is allowed; null or past = now. */
  nextAllowedAt: string | null;
  releaseNoticeSent: boolean;
}

// ---- Transcripts ----
// The contract lives in packages/shared/src/transcript/types.ts.
import type { StudyStatus, TranscriptCategory } from '@ssrs/shared';
export type {
  GenerationTranscriptCheck,
  StudentTranscriptCheck,
  StudyStatus,
  TranscriptCategory,
  TranscriptExportStatus,
  TranscriptExportView,
  TranscriptFormat,
  TranscriptSettingsView,
  TranscriptSkipReason,
  TranscriptSubjectView,
  TranscriptWarning,
  TranscriptWarningCode,
} from '@ssrs/shared';

/** Web-side request bodies (the contract does not define them). */
export interface StudyStatusBody {
  status: StudyStatus;
  date: string | null;
  reason: string | null;
}
export interface OfferingTranscriptBody {
  transcriptTitle?: string | null;
  credits?: string;
  category?: TranscriptCategory | null;
}

// ---- Single-student sync ("Sync this student") ----
// The contract lives in packages/shared/src/student-sync.ts, which the API also uses.
export type {
  StudentChange,
  StudentChangeKind,
  StudentMarkValue,
  StudentSyncCounts,
  StudentSyncPreview,
  StudentSyncRequest,
  StudentSyncSkippedTab,
  StudentSyncWarning,
} from '@ssrs/shared';
