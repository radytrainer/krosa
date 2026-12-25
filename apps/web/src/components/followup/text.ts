import type { FollowupStudent } from '@ssrs/shared';
import { tooManyAttemptsMessage } from '@/components/admin/deletion-counts';
import { errorMessage } from '@/components/app/states';
import { ApiError } from '@/lib/api';

/** What the API refuses, in words staff can act on. */
const REFUSALS: Record<string, string> = {
  CARD_EXISTS: 'This student already has a follow-up card.',
  STUDENT_BUSY: 'This student’s sheet is being synced. Try again in a few minutes.',
  STUDENT_NOT_ACTIVE:
    'Only a student whose study status is Active can be added. This student has left.',
  TUTOR_NOT_AVAILABLE:
    'This person can no longer be a tutor: the account is disabled or is not a Trainer. Choose another one.',
  NOT_COMMENT_AUTHOR: 'Only the person who wrote a comment can edit it.',
  COMMENT_FORMAT_NOT_ALLOWED:
    'Use only bold, italic, short lists and links. A link must start with http://, https:// or mailto:. A comment with very many links, lines, * or _ characters, or lists inside lists, is refused too.',
  GENERATION_GRADUATED: 'The generation has graduated, so its follow-up board is read-only.',
  GENERATION_ARCHIVED: 'The generation is archived, so its follow-up board is read-only.',
};

export function followupError(error: unknown): string {
  if (!(error instanceof ApiError)) return errorMessage(error);
  if (error.status === 429) return tooManyAttemptsMessage(error);
  return REFUSALS[error.code] ?? error.message;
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
