import { ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { ownerFunctionError } from '@ssrs/database';

const MESSAGES: Record<string, string> = {
  GENERATION_NOT_ARCHIVED: 'Archive the generation before deleting it.',
  GENERATION_BUSY:
    'A sync or a transcript export of this generation is running. Wait for it to finish.',
  CROSS_GENERATION_DATA:
    'This generation shares enrollments with another generation and cannot be deleted.',
  GENERATION_ARCHIVED: 'This generation is archived and cannot be modified',
  LISTED_IN_ROSTER: 'Remove this student from the ALL tab, sync, then delete.',
  SYNC_RUNNING: 'A sync of this generation is running. Try again when it has finished.',
};

const PROTECTED_MESSAGES: Record<string, string> = {
  NAME_EDITED: 'An admin corrected this student’s name, so the account is kept.',
  SIGNED_IN: 'This student has signed in, so the account is kept.',
  PASSWORD_CHANGED: 'This student has changed their password, so the account is kept.',
  HAS_FOLLOWUP_CARD: 'This student has a follow-up card.',
};

export const STUDENT_PROTECTED_REASONS = new Set([
  ...Object.keys(PROTECTED_MESSAGES),
  'TERM_SHEET_REMOVED',
  'TERM_NO_SHEET',
]);

const TERM_REASONS = new Set(['TERM_SHEET_REMOVED', 'TERM_NO_SHEET']);

function termRefusalMessage(reason: string, termNumber: number | null): string {
  const term = termNumber === null ? 'a term' : `Term ${termNumber}`;
  const why =
    reason === 'TERM_SHEET_REMOVED' ? 'whose sheet was removed' : 'which has no connected sheet';
  return `This student has data in ${term}, ${why}. Connect the correct sheet and sync, or use the Withdrawn status.`;
}

/** The 409 for a student deletion refusal reason (rule ssrs_student_deletion_block). */
export function studentRefusal(reason: string, termNumber: number | null = null): HttpException {
  if (TERM_REASONS.has(reason)) {
    return new ConflictException({
      code: 'STUDENT_PROTECTED',
      reason,
      termNumber,
      message: termRefusalMessage(reason, termNumber),
    });
  }
  if (STUDENT_PROTECTED_REASONS.has(reason)) {
    return new ConflictException({
      code: 'STUDENT_PROTECTED',
      reason,
      message: PROTECTED_MESSAGES[reason],
    });
  }
  return new ConflictException({ code: reason, message: MESSAGES[reason] ?? 'Refused.' });
}

/**
 * Maps a refusal of ssrs_delete_generation / ssrs_delete_student (`SSRS:<CODE>`) to its HTTP
 * error. Any other error is returned unchanged (500 through the global filter).
 */
export function mapOwnerFunctionError(err: unknown, notFound: string): unknown {
  const refusal = ownerFunctionError(err);
  if (refusal === null) return err;
  const { code, termNumber } = refusal;
  if (code === 'NOT_FOUND') return new NotFoundException({ code: 'NOT_FOUND', message: notFound });
  if (STUDENT_PROTECTED_REASONS.has(code) || code === 'LISTED_IN_ROSTER' || code === 'SYNC_RUNNING')
    return studentRefusal(code, termNumber);
  if (code in MESSAGES) return new ConflictException({ code, message: MESSAGES[code] });
  return err;
}
