import { ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { ownerFunctionErrorCode } from '@ssrs/database';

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
};

export const STUDENT_PROTECTED_REASONS = new Set(Object.keys(PROTECTED_MESSAGES));

/** The 409 for a student deletion refusal reason (rule ssrs_student_deletion_block). */
export function studentRefusal(reason: string): HttpException {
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
  const code = ownerFunctionErrorCode(err);
  if (code === null) return err;
  if (code === 'NOT_FOUND') return new NotFoundException({ code: 'NOT_FOUND', message: notFound });
  if (STUDENT_PROTECTED_REASONS.has(code) || code === 'LISTED_IN_ROSTER' || code === 'SYNC_RUNNING')
    return studentRefusal(code);
  if (code in MESSAGES) return new ConflictException({ code, message: MESSAGES[code] });
  return err;
}
