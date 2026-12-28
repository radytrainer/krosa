import type { FollowupComment } from '@ssrs/shared';
import { formatDay } from '@/lib/format';

/** One colour per person: the name on white, and the initials on a light tint (4.5:1 or more). */
const TONES = [
  { name: 'text-red-700', avatar: 'bg-red-100 text-red-800' },
  { name: 'text-orange-800', avatar: 'bg-orange-100 text-orange-900' },
  { name: 'text-green-800', avatar: 'bg-green-100 text-green-900' },
  { name: 'text-teal-800', avatar: 'bg-teal-100 text-teal-900' },
  { name: 'text-blue-700', avatar: 'bg-blue-100 text-blue-800' },
  { name: 'text-violet-700', avatar: 'bg-violet-100 text-violet-800' },
  { name: 'text-pink-700', avatar: 'bg-pink-100 text-pink-800' },
] as const;

/** The same colour for a person on every page and every visit. */
export function personTone(id: string): (typeof TONES)[number] {
  let hash = 0;
  for (const c of id) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return TONES[hash % TONES.length] ?? TONES[0];
}

export interface ThreadItem {
  comment: FollowupComment;
  /** The day, above its first comment. */
  day: string | null;
  /** First and last of one person's comments in a row on one day. */
  first: boolean;
  last: boolean;
  tone: (typeof TONES)[number];
}

/**
 * Comments as the API gives them (newest first, page after page) in reading order. A comment
 * written between two page loads moves the rest down, so one may come twice; it is shown once.
 */
export function thread(newestFirst: FollowupComment[], now = new Date()): ThreadItem[] {
  const comments = [...new Map(newestFirst.map((c) => [c.id, c])).values()].reverse();
  const dayOf = (c: FollowupComment) => new Date(c.createdAt).toDateString();
  const together = (a: FollowupComment | undefined, b: FollowupComment | undefined) =>
    !!a && !!b && a.author.id === b.author.id && dayOf(a) === dayOf(b);
  return comments.map((comment, i) => {
    const before = comments[i - 1];
    return {
      comment,
      day: before && dayOf(before) === dayOf(comment) ? null : formatDay(comment.createdAt, now),
      first: !together(before, comment),
      last: !together(comment, comments[i + 1]),
      tone: personTone(comment.author.id),
    };
  });
}
