import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import type { FollowupDoc } from '@ssrs/shared';
import { followupPlainText, type FollowupDocLimits } from '@ssrs/sync';
import { parseFollowupDoc } from './followup-doc.js';

/** A comment or a reason as it is stored: the checked document and its plain text. */
export interface RichText {
  text: string;
  doc: Prisma.InputJsonObject;
}

/** The document a client sent, for storing. The length counts like PostgreSQL's char_length. */
export function toRichText(
  input: unknown,
  { name, max, limits }: { name: string; max: number; limits: FollowupDocLimits },
): RichText {
  const doc = parseFollowupDoc(input, limits);
  const text = followupPlainText(doc);
  if (text === '' || [...text].length > max) {
    throw new BadRequestException([`${name} must be 1 to ${max} characters`]);
  }
  return { text, doc: doc as unknown as Prisma.InputJsonObject };
}

/**
 * The document of a stored text (only toRichText's result is ever stored). Null for a text from before
 * the formatted editor, and when the document says something else: an older version of the API, back
 * for a while, changes the text alone.
 */
export function storedDoc(value: Prisma.JsonValue, text: string | null): FollowupDoc | null {
  const doc = value as unknown as FollowupDoc | null;
  return doc && followupPlainText(doc) === text ? doc : null;
}
