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
  /** Only of the time when a deleted file could be restored. */
  'FILE_RESTORED',
  'LABEL_ADDED',
  'LABEL_REMOVED',
] as const;
export type FollowupEventType = (typeof FOLLOWUP_EVENT_TYPES)[number];
/** The events the comment thread shows between the comments (decisions.md LB10). */
export const FOLLOWUP_MOVE_EVENTS = [
  'MOVED_OUT',
  'MOVED_BACK',
] as const satisfies readonly FollowupEventType[];

export const FOLLOWUP_REASON_MAX = 1000;
export const FOLLOWUP_COMMENT_MAX = 10_000;

/**
 * Comments written before the formatted editor (`doc` null) are Markdown with bold, italic, lists, line breaks and links only. These micromark
 * constructs are switched off when the browser shows one, so `# x`, `> x`, `<b>` or an image is
 * ordinary text.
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

/** Every node such a comment may hold. */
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

// Formatted comments: a small document, the shape the editor (Tiptap) gives. Never HTML.
/** Colours have names; the page decides how each looks. */
export const FOLLOWUP_TEXT_COLORS = ['red', 'orange', 'green', 'blue', 'purple', 'gray'] as const;
export type FollowupTextColor = (typeof FOLLOWUP_TEXT_COLORS)[number];

export type FollowupMark =
  | { type: 'bold' | 'italic' | 'underline' | 'strike' | 'highlight' }
  | { type: 'textColor'; attrs: { color: FollowupTextColor } }
  /** An absolute address with one of FOLLOWUP_LINK_PROTOCOLS. */
  | { type: 'link'; attrs: { href: string } };
export type FollowupInline =
  { type: 'text'; text: string; marks?: FollowupMark[] } | { type: 'hardBreak' };
export type FollowupBlock =
  | { type: 'paragraph'; content?: FollowupInline[] }
  | { type: 'heading'; attrs: { level: 1 | 2 | 3 }; content?: FollowupInline[] }
  | { type: 'bulletList'; content: FollowupListItem[] }
  | { type: 'orderedList'; attrs?: { start: number }; content: FollowupListItem[] };
/** First a paragraph, then paragraphs and lists. */
export interface FollowupListItem {
  type: 'listItem';
  content: FollowupBlock[];
}
export interface FollowupDoc {
  type: 'doc';
  content: FollowupBlock[];
}
/** Nodes and marks together; lists inside lists; one address; the stored document. */
export const FOLLOWUP_DOC_LIMITS = {
  nodes: 5_000,
  listDepth: 6,
  href: 2_000,
  bytes: 150_000,
} as const;
/** Smaller for a reason: a board carries the reason of every card. */
export const FOLLOWUP_REASON_DOC_LIMITS = {
  ...FOLLOWUP_DOC_LIMITS,
  nodes: 1_000,
  bytes: 30_000,
} as const;

// Labels.
export const FOLLOWUP_LABEL_COLORS = [
  'red',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'pink',
  'brown',
  'gray',
] as const;
export type FollowupLabelColor = (typeof FOLLOWUP_LABEL_COLORS)[number];
export const FOLLOWUP_LABEL_NAME_MAX = 40;
/** Labels that exist at the same time, and on one card. */
export const FOLLOWUP_LABELS_MAX = 100;
export const FOLLOWUP_CARD_LABELS_MAX = 10;

export interface FollowupLabel {
  id: string;
  name: string;
  color: FollowupLabelColor;
}

/** `GET /admin/followup/labels` (followup.read): every label that is not deleted, by name. */
export interface FollowupLabelItem extends FollowupLabel {
  /** The cards that lose it when it is deleted: those of boards that are not read-only. */
  cards: number;
}

/**
 * `POST /admin/followup/labels` (followup.labels) → 201 FollowupLabel. 409 LABEL_EXISTS (with
 * `labelId`; names compare without capitals and outer or double spaces), LABEL_LIMIT.
 * `DELETE /admin/followup/labels/:id?cards=<n>` (followup.labels) → 204. `cards` is the number the
 * user saw (FollowupLabelItem.cards); 409 LABEL_CHANGED when it is another now, and nothing changes. Takes it off every card whose board is
 * not read-only, each with a LABEL_REMOVED event. Read-only boards keep showing it.
 * `PUT` and `DELETE /admin/followup/cards/:id/labels/:labelId` (followup.labels) → 204. Doing it
 * again changes nothing. PUT: 404 for a deleted label, 409 LABEL_LIMIT.
 */
export interface CreateFollowupLabelBody {
  name: string;
  color: FollowupLabelColor;
}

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
  /** The plain text, always. */
  reason: string;
  /** The same with its formatting; null for a reason from before the formatted editor (plain text). */
  reasonDoc: FollowupDoc | null;
  tutor: FollowupTutor | null;
  comments: number;
  /** The latest comment, or when the card was added. */
  lastActivityAt: string;
  /** By name. */
  labels: FollowupLabel[];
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
  /** The plain text, always. */
  reason: string;
  /** The same with its formatting; null for a reason from before the formatted editor (plain text). */
  reasonDoc: FollowupDoc | null;
  tutor: FollowupTutor | null;
  /** Null: System, when a term was released. */
  createdBy: FollowupPerson | null;
  createdAt: string;
  updatedAt: string;
  readOnly: boolean;
  /** By name. */
  labels: FollowupLabel[];
}

/** `GET /admin/followup/cards/:id/comments?page=&pageSize=` (followup.read), newest first. */
export interface FollowupComment {
  id: string;
  /** Null: System. Such a comment has a `termNumber`, its `doc` is the list of failed subjects. */
  author: FollowupPerson | null;
  /** The released term of a System comment; null for a person's comment. */
  termNumber: number | null;
  /** The plain text; Markdown when `doc` is null (a comment from before the formatted editor). */
  body: string;
  doc: FollowupDoc | null;
  createdAt: string;
  editedAt: string | null;
  /** Written by the signed-in user, who may edit it. */
  isOwn: boolean;
}

/** `GET /admin/followup/comments/:id/versions` (followup.read): the 50 latest earlier texts, newest first. */
export interface FollowupCommentVersion {
  id: string;
  body: string;
  doc: FollowupDoc | null;
  replacedAt: string;
}

/**
 * `GET /admin/followup/cards/:id/events?page=&pageSize=&moves=true` (followup.read), newest first.
 * `moves=true`: only FOLLOWUP_MOVE_EVENTS.
 */
export interface FollowupCardEvent {
  id: string;
  type: FollowupEventType;
  /** Null: System. */
  actor: FollowupPerson | null;
  oldReason: string | null;
  /** The formatting of `oldReason`; null when it had none. */
  oldReasonDoc: FollowupDoc | null;
  oldTutor: FollowupPerson | null;
  newTutor: FollowupPerson | null;
  /** Only for the FILE_ events. */
  file: { id: string; kind: FollowupFileKind; name: string } | null;
  /** Only for the LABEL_ events; also of a label deleted since. */
  label: FollowupLabel | null;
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
/**
 * The reason, checked like a comment (below): 1 to FOLLOWUP_REASON_MAX characters of plain text, and
 * COMMENT_FORMAT_NOT_ALLOWED for a format not allowed or over FOLLOWUP_REASON_DOC_LIMITS.
 */
export interface FollowupReasonBody {
  doc: FollowupDoc;
}
/** `POST /admin/followup/cards` (followup.create) → 201 FollowupCard. 409 CARD_EXISTS, STUDENT_BUSY. */
export interface CreateFollowupCardBody extends FollowupReasonBody {
  studentId: string;
}
/** `PATCH /admin/followup/cards/:id` (followup.edit) → FollowupCard. */
export type UpdateFollowupCardBody = FollowupReasonBody;
/** `POST /admin/followup/cards/:id/move` (followup.move) → FollowupCard. */
export interface MoveFollowupCardBody {
  to: FollowupCardStatus;
}
/** `PUT /admin/followup/cards/:id/tutor` (followup.tutor.assign) → FollowupCard. Null: no tutor. */
export interface AssignFollowupTutorBody {
  tutorId: string | null;
}
/**
 * `POST .../cards/:id/comments` → 201, `PATCH /admin/followup/comments/:id` (followup.comment). The
 * server checks the document and takes the plain text from it: 1 to FOLLOWUP_COMMENT_MAX characters.
 * COMMENT_FORMAT_NOT_ALLOWED for anything the types above do not allow or over FOLLOWUP_DOC_LIMITS.
 */
export interface FollowupCommentBody {
  doc: FollowupDoc;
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

/** `GET /admin/followup/cards/:id/files` (followup.read; audited like the card's comments). */
export interface FollowupFiles {
  /** False: no storage is set up on this server; the lists are empty and the page hides the section. */
  enabled: boolean;
  /** The current photo, in any status but BLOCKED and FAILED. */
  photo: FollowupFile | null;
  /** Newest first. BLOCKED and FAILED uploads (a photo too) are listed here until someone deletes them. */
  files: FollowupFile[];
}

/**
 * `POST /admin/followup/cards/:id/files?kind=PHOTO|FILE&replace=true` (followup.files.upload),
 * multipart field `file` → 201 FollowupFile, status SCANNING. `replace` (PHOTO only) also needs
 * followup.files.delete and deletes the current photo for good.
 * 413 FILE_TOO_LARGE; 422 FILE_TYPE_NOT_ALLOWED, FILE_HAS_MACROS, FILE_INVALID;
 * 409 FILE_LIMIT, PHOTO_EXISTS; 503 FILES_OFF, STORAGE_UNAVAILABLE.
 *
 * `GET /admin/followup/files/:id/photo` (followup.files.download): the image itself, CLEAN only.
 * `GET /admin/followup/files/:id/thumbnail` (followup.files.download): the photo as a small square
 * JPEG for the board, CLEAN only. Not audited, like the board itself; `photo` is a view of the card.
 * `DELETE /admin/followup/files/:id` (followup.files.delete) → 204. For good: the worker removes the
 * stored file on its next run; the row stays as history.
 */
export const FOLLOWUP_FILE_ERROR_CODES = [
  'FILE_TOO_LARGE',
  'FILE_TYPE_NOT_ALLOWED',
  'FILE_HAS_MACROS',
  'FILE_INVALID',
  'FILE_LIMIT',
  'PHOTO_EXISTS',
  'FILE_NOT_READY',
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
