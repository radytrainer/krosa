/**
 * Contract for group chat notices (docs/plan-group-chat-notifications.md), shared by the API
 * (producer), the worker (consumer and sender) and the web (types). Channel-neutral: the
 * authoritative notice state lives in PostgreSQL (`chat_notifications`); the queue only carries
 * the id. Browser-safe: node-only helpers (code generation, hashing) live in `@ssrs/shared/node`.
 */
export const NOTIFY_QUEUE = 'notify';
export const NOTIFY_SEND_JOB = 'notify.send';
export const NOTIFY_JOB_ATTEMPTS = 5;
export const NOTIFY_JOB_BACKOFF_MS = 30_000;

export interface NotifySendJobData {
  notificationId: string;
}

/**
 * Queue options for a notice (shape of BullMQ JobsOptions, kept dependency-free). The job id
 * equals the database id, so a notice can never be queued twice while it is pending.
 */
export function notifyJobOptions(notificationId: string) {
  return {
    jobId: notificationId,
    attempts: NOTIFY_JOB_ATTEMPTS,
    backoff: { type: 'exponential' as const, delay: NOTIFY_JOB_BACKOFF_MS },
    removeOnComplete: { age: 7 * 24 * 3600, count: 5_000 },
    removeOnFail: { age: 30 * 24 * 3600 },
  };
}

export type ChatNotificationKind = 'TERM_RELEASED' | 'TERM_UPDATED' | 'TERM_HIDDEN' | 'TEST';
export type ChatNotificationStatus = 'PENDING' | 'SENDING' | 'SENT' | 'FAILED' | 'SKIPPED';
export type ChatLinkStatus = 'LINKED' | 'BROKEN';

/** At most one release or update notice per term in this window (plan N2). */
// Hide notices (TERM_HIDDEN) are not limited by it and do not count for it.
export const NOTICE_MIN_INTERVAL_MS = 60 * 60_000;
/** At most one hide notice (TERM_HIDDEN) per term in this window; a separate guard. */
export const HIDE_NOTICE_MIN_INTERVAL_MS = 10 * 60_000;
/** A link code is valid this long. */
export const LINK_CODE_TTL_MS = 10 * 60_000;
export const LINK_CODE_LENGTH = 10;
/** Unambiguous: no 0/O, 1/I. */
export const LINK_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Trim, uppercase and strip spaces and dashes, so "abcd-efgh 23" matches "ABCDEFGH23". */
export function normalizeLinkCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[\s\-‐-―]+/g, '');
}

/** True when `raw`, once normalized, has the shape of a link code (length and alphabet). */
export function isLinkCodeShape(raw: string): boolean {
  const code = normalizeLinkCode(raw);
  if (code.length !== LINK_CODE_LENGTH) return false;
  for (const ch of code) if (!LINK_CODE_ALPHABET.includes(ch)) return false;
  return true;
}

export interface NoticeTermProgram {
  /** Program code, e.g. "SNAC". */
  code: string;
  /** Program name, e.g. "General" (shown instead of the code when they match ignoring case). */
  name: string;
  /** Class names of the term for that program, e.g. ["A", "B"]. */
  classes: string[];
}

export interface NoticeInput {
  kind: ChatNotificationKind;
  /** Shown as stored (on one line), e.g. "Generation 2026". */
  generationName: string;
  /** Required for TERM_RELEASED, TERM_UPDATED and TERM_HIDDEN; ignored for TEST. */
  term?: { number: number; name: string; programs: NoticeTermProgram[] };
  /** Full link, e.g. `${WEB_ORIGIN}/student/results` (no term or student id). */
  resultsUrl: string;
}

/** Telegram's limit for one message (characters of the text as sent, tags included). */
export const TELEGRAM_MESSAGE_MAX = 4096;
/** Longest generation name, program label or class name shown (longer ones end with "…"). */
export const NOTICE_VALUE_MAX = 120;
/** Longest class list on one program line (more classes end with ", …"). */
export const NOTICE_CLASS_LIST_MAX = 300;

const naturalOrder = (a: string, b: string) =>
  a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);

/** One line of plain text: line breaks and runs of spaces become one space. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Cuts a value to `max` characters (code points), ending with "…" when cut. */
function cap(value: string, max = NOTICE_VALUE_MAX): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join('')}…`;
}

/** Escapes text for Telegram's HTML parse mode (text and attribute values). */
export function escapeTelegramHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** One value, ready for the message: one line, capped, escaped. */
const show = (value: string) => escapeTelegramHtml(cap(oneLine(value)));

/**
 * How a program is named in a notice: its name when it only differs from the code by case
 * ("GENERAL" / "General" → "General"), otherwise the code as stored ("WEP", "SNAC").
 */
export function noticeProgramLabel(program: { code: string; name: string }): string {
  const code = oneLine(program.code);
  const name = oneLine(program.name ?? '');
  return name && name.toLowerCase() === code.toLowerCase() ? name : code;
}

/** "Class A" / "Classes A, B" from de-duplicated, naturally sorted, capped names. */
function classPart(classes: readonly string[]): string | null {
  const names = [...new Set(classes.map((c) => cap(oneLine(c))).filter(Boolean))].toSorted(
    naturalOrder,
  );
  if (names.length === 0) return null;
  let list = '';
  let shown = 0;
  for (const name of names) {
    const next = list ? `${list}, ${name}` : name;
    if (shown > 0 && Array.from(next).length > NOTICE_CLASS_LIST_MAX) break;
    list = next;
    shown++;
  }
  if (shown < names.length) list += ', …';
  return `${names.length === 1 ? 'Class' : 'Classes'} ${escapeTelegramHtml(list)}`;
}

/** Program lines of a term, sorted by label; programs with the same label are merged. */
function programLines(label: string, programs: readonly NoticeTermProgram[]): string[] {
  const byLabel = new Map<string, string[]>();
  for (const p of programs) {
    const name = cap(noticeProgramLabel(p));
    if (!name) continue;
    byLabel.set(name, [...(byLabel.get(name) ?? []), ...p.classes]);
  }
  return [...byLabel.keys()].toSorted(naturalOrder).map((name) => {
    const classes = classPart(byLabel.get(name) ?? []);
    const program = escapeTelegramHtml(name);
    return `<i>${classes ? `${label} · ${classes} · ${program}` : `${label} · ${program}`}</i>`;
  });
}

/**
 * The notice (plan §5) as Telegram HTML: sent with `parse_mode: 'HTML'`. Only the tags b, i
 * and a; every stored value is escaped. No student names, ids, marks or counts. Always one
 * message: at most TELEGRAM_MESSAGE_MAX characters (program lines are dropped from the end,
 * with "…and N more", when a term has too many).
 *
 *   <b>Generation 2026</b>
 *   <b>Term 2 results are now available.</b>
 *   <i>Term 2 · Classes A, B · General</i>
 *   <i>Term 2 · Class D · SNAC</i>
 *   <a href="https://example.org/student/results">View your results</a>
 */
export function renderNotice(input: NoticeInput): string {
  const title = `<b>${show(input.generationName)}</b>`;
  if (input.kind === 'TEST') {
    return `${title}\nTest message. Results notices for this generation will be posted here.`;
  }
  const term = input.term;
  if (!term) throw new Error(`renderNotice: ${input.kind} needs a term`);
  const label = `Term ${term.number}`;
  if (input.kind === 'TERM_HIDDEN') {
    return [
      title,
      `<b>${label} results are temporarily unavailable.</b>`,
      '<i>We are reviewing them and will let you know when they are back.</i>',
    ].join('\n');
  }
  const headline =
    input.kind === 'TERM_RELEASED'
      ? `<b>${label} results are now available.</b>`
      : `<b>${label} results have been updated.</b>`;
  const link = `<a href="${escapeTelegramHtml(input.resultsUrl.trim())}">View your results</a>`;
  const lines = programLines(label, term.programs);

  const build = (shown: number) => {
    const more = lines.length - shown;
    return [
      title,
      headline,
      ...lines.slice(0, shown),
      ...(more > 0 ? [`<i>…and ${more} more</i>`] : []),
      link,
    ].join('\n');
  };
  for (let shown = lines.length; shown > 0; shown--) {
    const text = build(shown);
    if (text.length <= TELEGRAM_MESSAGE_MAX) return text;
  }
  return build(0);
}
