/**
 * Student Follow-up (docs/plan-student-followup.md): the contract of `/admin/followup/*`. Staff
 * only: no student or integration route may mention a card. Reasons and comments are sensitive and
 * never go to a log or the audit log.
 */
export const FOLLOWUP_CARD_STATUSES = ['OPEN', 'MOVED_OUT'] as const;
export type FollowupCardStatus = (typeof FOLLOWUP_CARD_STATUSES)[number];

export const FOLLOWUP_EVENT_TYPES = [
  'ADDED',
  'REASON_CHANGED',
  'MOVED_OUT',
  'MOVED_BACK',
  'TUTOR_CHANGED',
  'FILE_ADDED',
  'FILE_DELETED',
  'FILE_RESTORED',
] as const;
export type FollowupEventType = (typeof FOLLOWUP_EVENT_TYPES)[number];

export const FOLLOWUP_REASON_MAX = 1000;
export const FOLLOWUP_COMMENT_MAX = 10_000;

/**
 * Comments are Markdown with bold, italic, lists, line breaks and links only. These micromark
 * constructs are switched off when the server checks and when the browser shows a comment, so
 * `# x`, `> x`, `<b>` or an image is ordinary text on both sides.
 */
export const FOLLOWUP_MARKDOWN_DISABLED = [
  'blockQuote',
  'codeFenced',
  'codeIndented',
  'codeText',
  'definition',
  'headingAtx',
  'htmlFlow',
  'htmlText',
  'labelStartImage',
  'setextUnderline',
  'thematicBreak',
] as const;

/** Every node a comment may hold; anything else is refused by the server. */
export const FOLLOWUP_MARKDOWN_NODES = [
  'root',
  'paragraph',
  'text',
  'strong',
  'emphasis',
  'list',
  'listItem',
  'break',
  'link',
] as const;

export const FOLLOWUP_LINK_PROTOCOLS = ['http', 'https', 'mailto'] as const;

export interface FollowupPerson {
  id: string;
  /** Display name, or the username when there is none. */
  name: string;
}

export interface FollowupTutor extends FollowupPerson {
  /** False: the account is disabled or no longer a Trainer; the card needs a new tutor. */
  active: boolean;
}

/** One board per generation. `GET /admin/followup/boards` (followup.read). */
export interface FollowupBoardItem {
  generationId: string;
  code: string;
  name: string;
  status: 'ACTIVE' | 'GRADUATED' | 'ARCHIVED';
  /** Graduated or archived: every change is refused. */
  readOnly: boolean;
  open: number;
  movedOut: number;
}

export interface FollowupStudent {
  id: string;
  studentCode: string;
  fullName: string;
  generationId: string;
  generationCode: string;
  /** Of the student's highest term; null without a term enrollment. */
  className: string | null;
  program: string | null;
  studyStatus: 'ACTIVE' | 'WITHDRAWN' | 'DROPPED_OUT';
}

export interface FollowupCardSummary {
  id: string;
  student: FollowupStudent;
  status: FollowupCardStatus;
  reason: string;
  tutor: FollowupTutor | null;
  comments: number;
  /** The latest comment, or when the card was added. */
  lastActivityAt: string;
  /** The current photo once it is CLEAN, for its thumbnail. */
  photoId: string | null;
}

/**
 * `GET /admin/followup/boards/:generationId` (followup.read): every card of the generation, by
 * class then student ID. At most one card per student, so it is not paged; the page filters it.
 */
export interface FollowupBoard extends FollowupBoardItem {
  /** The columns: the classes of the generation's students, sorted. */
  classes: string[];
  cards: FollowupCardSummary[];
}

/** `GET /admin/followup/cards/:id` (followup.read; audited as `followup.card.viewed`, like
 * its comments, events and earlier texts: once per person and card in five minutes). */
export interface FollowupCard {
  id: string;
  student: FollowupStudent;
  status: FollowupCardStatus;
  reason: string;
  tutor: FollowupTutor | null;
  createdBy: FollowupPerson;
  createdAt: string;
  updatedAt: string;
  readOnly: boolean;
}

/** `GET /admin/followup/cards/:id/comments?page=&pageSize=` (followup.read), newest first. */
export interface FollowupComment {
  id: string;
  author: FollowupPerson;
  body: string;
  createdAt: string;
  editedAt: string | null;
  /** Written by the signed-in user, who may edit it. */
  isOwn: boolean;
}

/** `GET /admin/followup/comments/:id/versions` (followup.read): earlier texts, newest first. */
export interface FollowupCommentVersion {
  id: string;
  body: string;
  replacedAt: string;
}

/** `GET /admin/followup/cards/:id/events?page=&pageSize=` (followup.read), newest first. */
export interface FollowupCardEvent {
  id: string;
  type: FollowupEventType;
  actor: FollowupPerson;
  oldReason: string | null;
  oldTutor: FollowupPerson | null;
  newTutor: FollowupPerson | null;
  /** Only for the FILE_ events. */
  file: { id: string; kind: FollowupFileKind; name: string } | null;
  createdAt: string;
}

/** `GET /admin/followup/students?q=` (students.search): at most 20, exact student ID first. */
export interface FollowupSearchResult extends FollowupStudent {
  /** Null when there is no card, and always without followup.read. */
  cardId: string | null;
}

/**
 * `GET /admin/followup/students/:id` (students.search): the page a Trainer sees of a student.
 * Results come from `GET /admin/followup/students/:id/results`: released subjects only, for
 * everyone (decisions.md SF7, RO10).
 */
export interface FollowupStudentDetail extends FollowupSearchResult {
  readOnly: boolean;
  /** The terms this student is enrolled in, for "Sync this student". */
  terms: { id: string; number: number; name: string }[];
}

/** `GET /admin/followup/student-syncs/:jobId` (students.sync_one): student jobs only. */
export interface FollowupSyncJob {
  id: string;
  status: string;
  finishedAt: string | null;
  /** Of a failed job; the web app has the words for each code. */
  failureCode: string | null;
}

// Request bodies.
/** `POST /admin/followup/cards` (followup.create) → 201 FollowupCard. 409 CARD_EXISTS, STUDENT_BUSY. */
export interface CreateFollowupCardBody {
  studentId: string;
  reason: string;
}
/** `PATCH /admin/followup/cards/:id` (followup.edit) → FollowupCard. */
export interface UpdateFollowupCardBody {
  reason: string;
}
/** `POST /admin/followup/cards/:id/move` (followup.move) → FollowupCard. */
export interface MoveFollowupCardBody {
  to: FollowupCardStatus;
}
/** `PUT /admin/followup/cards/:id/tutor` (followup.tutor.assign) → FollowupCard. Null: no tutor. */
export interface AssignFollowupTutorBody {
  tutorId: string | null;
}
/** `POST .../cards/:id/comments` → 201, `PATCH /admin/followup/comments/:id` (followup.comment). */
export interface FollowupCommentBody {
  body: string;
}

// Photo and files (Phase 3).
export const FOLLOWUP_FILE_KINDS = ['PHOTO', 'FILE'] as const;
export type FollowupFileKind = (typeof FOLLOWUP_FILE_KINDS)[number];

/** Only a CLEAN file can be opened. BLOCKED: the scan found a threat. FAILED: not stored or not scanned. */
export const FOLLOWUP_FILE_STATUSES = [
  'UPLOADING',
  'SCANNING',
  'CLEAN',
  'BLOCKED',
  'FAILED',
] as const;
export type FollowupFileStatus = (typeof FOLLOWUP_FILE_STATUSES)[number];

export const FOLLOWUP_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** Per card, the photo, deleted, blocked and failed files not counted. */
export const FOLLOWUP_FILES_MAX = 20;
export const FOLLOWUP_FILE_NAME_MAX = 200;
export const FOLLOWUP_FILE_RESTORE_DAYS = 30;

/** Type to extension. The server decides the type from the content, never from the name. */
export const FOLLOWUP_FILE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
} as const;
export type FollowupFileType = keyof typeof FOLLOWUP_FILE_TYPES;

export interface FollowupFile {
  id: string;
  kind: FollowupFileKind;
  status: FollowupFileStatus;
  name: string;
  contentType: FollowupFileType;
  sizeBytes: number;
  uploadedBy: FollowupPerson;
  createdAt: string;
}

export interface FollowupDeletedFile extends FollowupFile {
  deletedBy: FollowupPerson;
  deletedAt: string;
  /** Can be restored until then. */
  restorableUntil: string;
}

/** `GET /admin/followup/cards/:id/files` (followup.read; audited like the card's comments). */
export interface FollowupFiles {
  /** False: no storage is set up on this server; the lists are empty and the page hides the section. */
  enabled: boolean;
  /** The current photo, in any status but BLOCKED and FAILED. */
  photo: FollowupFile | null;
  /** Newest first. BLOCKED and FAILED uploads (a photo too) are listed here until someone deletes them. */
  files: FollowupFile[];
  /** Restorable files, latest deletion first. Always empty without followup.files.delete. */
  deleted: FollowupDeletedFile[];
}

/**
 * `POST /admin/followup/cards/:id/files?kind=PHOTO|FILE&replace=true` (followup.files.upload),
 * multipart field `file` → 201 FollowupFile, status SCANNING. `replace` (PHOTO only) also needs
 * followup.files.delete and deletes the current photo, which can be restored.
 * 413 FILE_TOO_LARGE; 422 FILE_TYPE_NOT_ALLOWED, FILE_HAS_MACROS, FILE_INVALID;
 * 409 FILE_LIMIT, PHOTO_EXISTS; 503 FILES_OFF, STORAGE_UNAVAILABLE.
 *
 * `GET /admin/followup/files/:id/photo` (followup.files.download): the image itself, CLEAN only.
 * `GET /admin/followup/files/:id/thumbnail` (followup.files.download): the photo as a small square
 * JPEG for the board, CLEAN only. Not audited, like the board itself; `photo` is a view of the card.
 * `DELETE /admin/followup/files/:id` (followup.files.delete) → 204.
 * `POST /admin/followup/files/:id/restore` (followup.files.delete) → 200 FollowupFile.
 * 409 FILE_LIMIT, PHOTO_EXISTS, FILE_NOT_RESTORABLE.
 */
export const FOLLOWUP_FILE_ERROR_CODES = [
  'FILE_TOO_LARGE',
  'FILE_TYPE_NOT_ALLOWED',
  'FILE_HAS_MACROS',
  'FILE_INVALID',
  'FILE_LIMIT',
  'PHOTO_EXISTS',
  'FILE_NOT_READY',
  'FILE_NOT_RESTORABLE',
  'FILES_OFF',
  'STORAGE_UNAVAILABLE',
] as const;
export type FollowupFileErrorCode = (typeof FOLLOWUP_FILE_ERROR_CODES)[number];

/**
 * `POST /admin/followup/files/:id/download` (followup.files.download) → 200. Each one is audited.
 * The url is valid for 60 seconds and always downloads, never opens in the page. 409 FILE_NOT_READY.
 */
export interface FollowupFileLink {
  url: string;
}
