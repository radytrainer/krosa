import { TRANSCRIPT_FILE_NAME_PART_MAX, TRANSCRIPT_TIME_ZONE } from './config.js';
import type { TranscriptFormat } from './types.js';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date `yyyy-mm-dd`. */
export function isIsoDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** `2026-12-01` → `01 December 2026` (config.ts TRANSCRIPT_DATE_FORMAT). */
export function formatIssueDate(isoDate: string): string {
  const m = ISO_DATE.exec(isoDate);
  if (!m || !isIsoDate(isoDate)) throw new Error('issue date must be yyyy-mm-dd');
  return `${m[3]} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** Today in Phnom Penh as `yyyy-mm-dd`. */
export function transcriptToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TRANSCRIPT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** A Date column (UTC midnight) as `yyyy-mm-dd`. */
export function isoDateOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * One part of a file name: letters of any script (with their combining marks), digits and `-`;
 * anything else becomes `-`, repeats collapse, no leading or trailing `-`, at most 60 characters.
 * So never `..`, `/` or `\`.
 */
export function fileNamePart(value: string, max = TRANSCRIPT_FILE_NAME_PART_MAX): string {
  const cleaned = value
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  // Cut by code points, never inside a surrogate pair.
  return Array.from(cleaned).slice(0, max).join('').replace(/-+$/g, '');
}

/** `<STUDENT_ID>_<LAST>_<FIRST>.<docx|pdf>`. */
export function transcriptFileName(
  studentCode: string,
  lastName: string,
  firstName: string,
  format: TranscriptFormat,
): string {
  const parts = [
    fileNamePart(studentCode.toUpperCase()) || 'STUDENT',
    fileNamePart(lastName.toUpperCase()),
    fileNamePart(firstName.toUpperCase()),
  ].filter((p) => p !== '');
  return `${parts.join('_')}.${format === 'PDF' ? 'pdf' : 'docx'}`;
}

/** An ASCII-only fallback for `Content-Disposition: filename="..."`. */
export function asciiFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/_{2,}/g, '_');
}
