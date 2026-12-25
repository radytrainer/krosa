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
