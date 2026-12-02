import type { GenerationChat, Prisma, PrismaClient } from '@ssrs/database';
import { NOTICE_MIN_INTERVAL_MS, type ChatNotificationKind } from '@ssrs/shared';

/**
 * Database rules for group notices (docs/plan-group-chat-notifications.md §3–§4), shared by the
 * group chat routes, the term release and the Sync Center release. Pure queries: the callers
 * own the transaction and the audit entries.
 */

type Tx = Prisma.TransactionClient;
type Db = Pick<PrismaClient, 'chatNotification' | 'generationChat'>;

/** Notice kinds that count for the one-per-hour guard. */
export const TERM_NOTICE_KINDS = ['TERM_RELEASED', 'TERM_UPDATED'] as const;
/** Statuses that count for the guard: a failed or skipped notice does not block another. */
export const LIVE_NOTICE_STATUSES = ['PENDING', 'SENDING', 'SENT'] as const;

type ChatLike = Pick<GenerationChat, 'status' | 'verifiedAt' | 'enabled'> | null | undefined;

/** Active = bot configured, LINKED, verified by a test message, and turned on. */
export function isGroupActive(chat: ChatLike, botConfigured: boolean): boolean {
  return (
    botConfigured && !!chat && chat.status === 'LINKED' && chat.verifiedAt !== null && chat.enabled
  );
}

/** Active group per generation id (generations without a group are false). */
export async function groupActiveByGeneration(
  db: Pick<PrismaClient, 'generationChat'>,
  generationIds: readonly string[],
  botConfigured: boolean,
): Promise<Map<string, boolean>> {
  const ids = [...new Set(generationIds)];
  const result = new Map(ids.map((id) => [id, false]));
  if (!botConfigured || ids.length === 0) return result;
  const chats = await db.generationChat.findMany({
    where: { generationId: { in: ids } },
    select: { generationId: true, status: true, verifiedAt: true, enabled: true },
  });
  for (const chat of chats) result.set(chat.generationId, isGroupActive(chat, botConfigured));
  return result;
}

/**
 * Serializes notice decisions for one term until the transaction ends, so two clicks (or a
 * click and a release) cannot both pass the one-per-hour guard.
 */
export async function lockTermNotices(tx: Tx, termId: string): Promise<void> {
  const key = `ssrs:term-notice:${termId}`;
  await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))) AS l`;
}

export interface TermNoticeFacts {
  /** Newest release or update notice that is pending, sending or sent. */
  lastAt: Date | null;
  lastKind: ChatNotificationKind | null;
  /** When another notice is allowed; null when it is allowed now. */
  nextAllowedAt: Date | null;
  /** A release notice for this term was sent (the next one is an update). */
  releaseNoticeSent: boolean;
}

/** Notice facts per term id (every requested id gets an entry). */
export async function termNoticeFacts(
  db: Pick<Db, 'chatNotification'>,
  termIds: readonly string[],
  now: Date = new Date(),
): Promise<Map<string, TermNoticeFacts>> {
  const ids = [...new Set(termIds)];
  const result = new Map<string, TermNoticeFacts>(
    ids.map((id) => [
      id,
      { lastAt: null, lastKind: null, nextAllowedAt: null, releaseNoticeSent: false },
    ]),
  );
  if (ids.length === 0) return result;
  const [live, sentReleases] = await Promise.all([
    db.chatNotification.findMany({
      where: {
        termId: { in: ids },
        kind: { in: [...TERM_NOTICE_KINDS] },
        status: { in: [...LIVE_NOTICE_STATUSES] },
      },
      orderBy: { createdAt: 'desc' },
      distinct: ['termId'],
      select: { termId: true, kind: true, createdAt: true },
    }),
    db.chatNotification.findMany({
      where: { termId: { in: ids }, kind: 'TERM_RELEASED', status: 'SENT' },
      distinct: ['termId'],
      select: { termId: true },
    }),
  ]);
  for (const row of live) {
    const facts = result.get(row.termId ?? '');
    if (!facts) continue;
    facts.lastAt = row.createdAt;
    facts.lastKind = row.kind;
    const next = new Date(row.createdAt.getTime() + NOTICE_MIN_INTERVAL_MS);
    facts.nextAllowedAt = next > now ? next : null;
  }
  for (const row of sentReleases) {
    const facts = result.get(row.termId ?? '');
    if (facts) facts.releaseNoticeSent = true;
  }
  return result;
}

export async function oneTermNoticeFacts(
  db: Pick<Db, 'chatNotification'>,
  termId: string,
  now: Date = new Date(),
): Promise<TermNoticeFacts> {
  const facts = (await termNoticeFacts(db, [termId], now)).get(termId);
  return facts ?? { lastAt: null, lastKind: null, nextAllowedAt: null, releaseNoticeSent: false };
}
