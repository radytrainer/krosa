import {
  FOLLOWUP_CARD_LABELS_MAX,
  FOLLOWUP_FILES_MAX,
  FOLLOWUP_LABELS_MAX,
  type FollowupFileErrorCode,
  type FollowupPerson,
  type FollowupStudent,
} from '@ssrs/shared';
import { tooManyAttemptsMessage } from '@/components/admin/deletion-counts';
import { errorMessage } from '@/components/app/states';
import { ApiError, UPLOAD_INTERRUPTED } from '@/lib/api';

/** No person: what the server did by itself, when a term was released. */
export const personName = (person: FollowupPerson | null) => person?.name ?? 'System';

export const FILE_RULES = `Word .docx, Excel .xlsx, PDF, JPEG or PNG, up to 10 MB, ${FOLLOWUP_FILES_MAX} files`;

const FILE_REFUSALS: Record<FollowupFileErrorCode, string> = {
  FILE_TOO_LARGE:
    'The file is too large: over 10 MB, or an image with too many pixels. Choose a smaller one, or save an image as JPEG.',
  FILE_TYPE_NOT_ALLOWED:
    'This type of file is not allowed. Use Word .docx, Excel .xlsx, PDF, JPEG or PNG. Files protected with a password and old .doc or .xls files are refused too.',
  FILE_HAS_MACROS:
    'This file contains macros or links to outside content that could be unsafe. Save a copy without them and try again.',
  FILE_INVALID: 'This file cannot be read. It may be empty, damaged or not what its name says.',
  FILE_LIMIT: `This card already has ${FOLLOWUP_FILES_MAX} files. Delete one that is no longer needed first.`,
  PHOTO_EXISTS: 'This card already has a photo.',
  FILE_NOT_READY:
    'This file is not ready: it is still being stored or checked, or the check refused it.',
  FILES_OFF: 'Photos and files are switched off on this server.',
  STORAGE_UNAVAILABLE:
    'The file storage does not answer, so nothing could be stored or opened. Try again in a few minutes.',
};

/** What the API refuses, in words staff can act on. */
const REFUSALS: Record<string, string> = {
  ...FILE_REFUSALS,
  [UPLOAD_INTERRUPTED]:
    'The connection was lost before the upload finished. Check the list of files, then try again.',
  CARD_EXISTS: 'This student already has a follow-up card.',
  STUDENT_BUSY: 'This student’s sheet is being synced. Try again in a few minutes.',
  STUDENT_NOT_ACTIVE:
    'Only a student whose study status is Active can be added. This student has left.',
  TUTOR_NOT_AVAILABLE:
    'This person can no longer be a tutor: the account is disabled or is not a Trainer. Choose another one.',
  NOT_COMMENT_AUTHOR: 'Only the person who wrote a comment can edit it.',
  COMMENT_FORMAT_NOT_ALLOWED:
    'The text has formatting that is not allowed, or too much of it. Select it, choose “Clear formatting” and try again.',
  LABEL_EXISTS: 'A label with this name already exists. Choose it from the list.',
  LABEL_CHANGED:
    'The number of cards with this label has changed. Check the new number and try again.',
  LABEL_LIMIT: `A card can have ${FOLLOWUP_CARD_LABELS_MAX} labels, and there can be ${FOLLOWUP_LABELS_MAX} labels in all. Take one off or delete one first.`,
  GENERATION_GRADUATED: 'The generation has graduated, so its follow-up board is read-only.',
  GENERATION_ARCHIVED: 'The generation is archived, so its follow-up board is read-only.',
};

export function followupError(error: unknown): string {
  if (!(error instanceof ApiError)) return errorMessage(error);
  if (error.status === 429) return tooManyAttemptsMessage(error);
  // Also when a proxy in front of the API refused the size.
  if (error.status === 413) return FILE_REFUSALS.FILE_TOO_LARGE;
  return REFUSALS[error.code] ?? error.message;
}

/** For a comment or a reason. */
export function commentError(error: Error): string {
  if (error instanceof ApiError && error.status === 413) {
    return 'The text is too long. Shorten it.';
  }
  return followupError(error);
}

/** The card a refused "add" already found, or null. */
export function existingCardId(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== 'CARD_EXISTS') return null;
  return typeof error.data.cardId === 'string' ? error.data.cardId : null;
}

/** Length as PostgreSQL counts it: one per character, also for those outside the basic plane. */
export function charCount(text: string): number {
  return [...text].length;
}

/** "GEN2027 · Class D · SNAC". */
export function studentLine(s: FollowupStudent): string {
  return [s.generationCode, s.className ? `Class ${s.className}` : 'No class', s.program]
    .filter(Boolean)
    .join(' · ');
}
