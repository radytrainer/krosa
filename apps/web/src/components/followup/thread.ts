import type { FollowupCardEvent, FollowupComment } from '@ssrs/shared';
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

/** Nobody's: as dark and plain as the line of a move. */
const SYSTEM_TONE = { name: 'text-muted-foreground', avatar: 'bg-muted-foreground text-card' };

/** The same colour for a person on every page and every visit. */
export function personTone(id: string): (typeof TONES)[number] {
  let hash = 0;
  for (const c of id) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return TONES[hash % TONES.length] ?? TONES[0];
}

export interface CommentItem {
  comment: FollowupComment;
  /** The day, above what comes first on it. */
  day: string | null;
  /** First and last of one author's comments in a row on one day. */
  first: boolean;
  last: boolean;
  tone: { name: string; avatar: string };
}
/** The student moved out of follow-up or back, between the comments. */
export interface MoveItem {
  move: FollowupCardEvent;
  day: string | null;
}
export type ThreadItem = CommentItem | MoveItem;

export const itemId = (item: ThreadItem) => ('move' in item ? item.move.id : item.comment.id);

/**
 * Comments as the API gives them (newest first, page after page) in reading order, with the moves
 * between them by time. A comment written between two page loads moves the rest down, so one may
 * come twice; it is shown once. `complete`: no earlier comments are left to load. Until then a move
 * from before the oldest loaded one waits, or it would seem to come first. System moves a student back
 * and says why at one time: the move comes first.
 */
export function thread(
  newestFirst: FollowupComment[],
  moves: FollowupCardEvent[] = [],
  complete = true,
  now = new Date(),
): ThreadItem[] {
  const comments = [...new Map(newestFirst.map((c) => [c.id, c])).values()].reverse();
  const at = (entry: { createdAt: string }) => Date.parse(entry.createdAt);
  const from = complete ? -Infinity : comments[0] ? at(comments[0]) : Infinity;
  const entries = [
    ...moves
      .filter((move) => at(move) >= from)
      .reverse()
      .map((move) => ({ move, createdAt: move.createdAt })),
    ...comments.map((comment) => ({ comment, createdAt: comment.createdAt })),
  ].sort((a, b) => at(a) - at(b));

  type Entry = (typeof entries)[number] | undefined;
  const sameDay = (a: Entry, b: Entry) =>
    !!a && !!b && new Date(a.createdAt).toDateString() === new Date(b.createdAt).toDateString();
  const together = (a: Entry, b: Entry) =>
    !!a &&
    !!b &&
    'comment' in a &&
    'comment' in b &&
    a.comment.author?.id === b.comment.author?.id &&
    sameDay(a, b);
  return entries.map((entry, i) => {
    const before = entries[i - 1];
    const day = sameDay(before, entry) ? null : formatDay(entry.createdAt, now);
    if ('move' in entry) return { move: entry.move, day };
    return {
      comment: entry.comment,
      day,
      first: !together(before, entry),
      last: !together(entry, entries[i + 1]),
      tone: entry.comment.author ? personTone(entry.comment.author.id) : SYSTEM_TONE,
    };
  });
}
