import type { Prisma } from '@ssrs/database';
import { FOLLOWUP_COMMENT_MAX, type FollowupDoc, type FollowupFailedSubject } from '@ssrs/shared';
import { checkFollowupDoc, FollowupDocError, followupPlainText } from '@ssrs/sync';

const NAME_MAX = 200;

/** Would show the rest of the line in another order. Not every \p{Cf}: Khmer uses zero-width ones. */
const DIRECTION = /[\u202a-\u202e\u2066-\u2069]/g;

/** One line of plain text, whatever the sheet's tab was called. */
function subjectName({ subjectName: name, subjectCode }: FollowupFailedSubject): string {
  const chars = [
    ...name
      .replace(DIRECTION, '')
      .replace(/[\s\p{Cc}]+/gu, ' ')
      .trim(),
  ];
  if (chars.length === 0) return subjectCode;
  return chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('')}…` : chars.join('');
}

/** What System writes: one list, an item per failed subject. Checked like a person's comment. */
export function systemComment(failed: readonly FollowupFailedSubject[]): {
  body: string;
  richBody: Prisma.InputJsonObject;
} {
  const list: FollowupDoc = {
    type: 'doc',
    content: [
      {
        type: 'bulletList',
        content: failed.map((s) => ({
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: `${subjectName(s)}: ${s.finalScore}` }],
            },
          ],
        })),
      },
    ],
  };
  const doc = checkFollowupDoc(list);
  const body = followupPlainText(doc);
  if ([...body].length > FOLLOWUP_COMMENT_MAX) throw new FollowupDocError('Too many subjects');
  return { body, richBody: doc as unknown as Prisma.InputJsonObject };
}

export const systemReason = (subjects: number, termNumber: number): string =>
  `Failed ${subjects} ${subjects === 1 ? 'subject' : 'subjects'} in Term ${termNumber}`;
