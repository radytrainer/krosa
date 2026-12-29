import { UnprocessableEntityException } from '@nestjs/common';
import type { FollowupDoc } from '@ssrs/shared';
import {
  checkFollowupDoc,
  FollowupDocError,
  followupDocOf,
  type FollowupDocLimits,
} from '@ssrs/sync';

/** The shared check (packages/sync/src/followup-doc.ts), its refusal as an answer of the API. */
function orRefuse<T>(check: () => T): T {
  try {
    return check();
  } catch (err) {
    if (!(err instanceof FollowupDocError)) throw err;
    // For a comment or a reason; the message never quotes it.
    throw new UnprocessableEntityException({
      code: 'COMMENT_FORMAT_NOT_ALLOWED',
      message:
        'Only headings, lists, text formatting and http, https or mailto links are allowed, up to the size limits.',
    });
  }
}

export const parseFollowupDoc = (input: unknown, limits?: FollowupDocLimits): FollowupDoc =>
  orRefuse(() => checkFollowupDoc(input, limits));

export const docOf = (body: unknown): unknown => orRefuse(() => followupDocOf(body));
