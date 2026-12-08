import { Prisma, type PrismaClient } from '@ssrs/database';
import { generationStatus } from '@ssrs/shared';
import { hashLinkCode } from '@ssrs/shared/node';

/**
 * Database side of linking a Telegram group (docs/plan-group-chat-notifications.md §3, §3.6-7).
 * Audit entries are SYSTEM, entity `generation`; the chat id appears only in `group_chat.linked`
 * (and the old/new ids in `group_chat.migrated`, which is the same link moving).
 */

export type LinkResult =
  | { kind: 'linked'; generationId: string; generationName: string }
  | { kind: 'invalid' }
  | { kind: 'chat-taken' };

/** Thrown inside the transaction to roll back the code consumption. */
class ChatTakenError extends Error {}
/** Same, for a code that must not link (archived generation): answered as an invalid code. */
class RefusedError extends Error {}

/**
 * Consumes a link code and links `chatId` to the code's generation, in one transaction:
 * - the code must be unused, unrevoked and unexpired (atomic conditional update);
 * - a chat already linked to another generation: rolled back, so the code is NOT consumed;
 * - an archived generation: rolled back, answered as an invalid code;
 * - any link (the same chat re-linked included): LINKED, off, not verified, broken reason cleared;
 *   a new chat replaces the generation's old one.
 */
export async function consumeLinkCode(
  prisma: PrismaClient,
  input: { code: string; chatId: string },
): Promise<LinkResult> {
  const codeHash = hashLinkCode(input.code);
  try {
    return await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string; generation_id: string }[]>`
        UPDATE chat_link_codes SET used_at = now()
        WHERE code_hash = ${codeHash} AND used_at IS NULL AND revoked_at IS NULL
          AND expires_at > now()
        RETURNING id, generation_id`;
      const code = rows[0];
      if (!code) return { kind: 'invalid' } as const;
      const generationId = code.generation_id;
      const generation = await tx.generation.findUniqueOrThrow({
        where: { id: generationId },
        select: { name: true, status: true, endDate: true },
      });
      // An archived or graduated generation gets no group: generic reply, code not consumed.
      if (generationStatus(generation, new Date()) !== 'ACTIVE') throw new RefusedError();

      const taken = await tx.generationChat.findUnique({
        where: { chatId: input.chatId },
        select: { generationId: true },
      });
      if (taken && taken.generationId !== generationId) throw new ChatTakenError();

      const now = new Date();
      const existing = await tx.generationChat.findUnique({
        where: { generationId },
        select: { id: true, chatId: true },
      });
      const sameChat = existing?.chatId === input.chatId;
      // Every link, the same chat after BROKEN included, starts off and unverified (N5): a
      // test message must succeed again before notices go out.
      const reset = {
        status: 'LINKED' as const,
        brokenReason: null,
        enabled: false,
        verifiedAt: null,
        linkedAt: now,
        linkedByCodeId: code.id,
        lastErrorCode: null,
        lastErrorAt: null,
      };
      if (existing) {
        await tx.generationChat.update({
          where: { id: existing.id },
          data: sameChat ? reset : { ...reset, chatId: input.chatId, lastSentAt: null },
        });
      } else {
        await tx.generationChat.create({
          data: { generationId, chatId: input.chatId, linkedAt: now, linkedByCodeId: code.id },
        });
      }

      await tx.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          action: 'group_chat.linked',
          entityType: 'generation',
          entityId: generationId,
          metadata: {
            generationId,
            chatId: input.chatId,
            codeId: code.id,
            relinked: sameChat,
            replacedChat: Boolean(existing && !sameChat),
          },
        },
      });
      return { kind: 'linked', generationId, generationName: generation.name } as const;
    });
  } catch (err) {
    // P2002: the chat was linked to another generation by a concurrent transaction.
    if (err instanceof ChatTakenError || isUniqueViolation(err)) return { kind: 'chat-taken' };
    if (err instanceof RefusedError) return { kind: 'invalid' };
    throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/** Bot removed from a group (my_chat_member left/kicked, or 403 on send): link → BROKEN. */
export async function markChatBroken(
  prisma: Pick<PrismaClient, '$transaction'>,
  input: { chatId: string; reason: string; errorCode?: string },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const chat = await tx.generationChat.findUnique({
      where: { chatId: input.chatId },
      select: { id: true, generationId: true, status: true },
    });
    if (!chat) return false;
    const now = new Date();
    await tx.generationChat.update({
      where: { id: chat.id },
      data: {
        status: 'BROKEN',
        brokenReason: input.reason,
        ...(input.errorCode ? { lastErrorCode: input.errorCode, lastErrorAt: now } : {}),
      },
    });
    if (chat.status !== 'BROKEN') {
      await tx.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          action: 'group_chat.broken',
          entityType: 'generation',
          entityId: chat.generationId,
          metadata: { generationId: chat.generationId, reason: input.reason },
        },
      });
    }
    return true;
  });
}

/**
 * Group upgraded to a supergroup: the stored chat id moves to the new id (audited). Returns
 * false when the old id is not linked, or the new id is already linked elsewhere (left as is).
 */
export async function migrateChat(
  prisma: PrismaClient,
  input: { fromChatId: string; toChatId: string },
): Promise<boolean> {
  if (input.fromChatId === input.toChatId) return false;
  try {
    return await prisma.$transaction(async (tx) => {
      const chat = await tx.generationChat.findUnique({
        where: { chatId: input.fromChatId },
        select: { id: true, generationId: true },
      });
      if (!chat) return false;
      await tx.generationChat.update({
        where: { id: chat.id },
        data: { chatId: input.toChatId },
      });
      await tx.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          action: 'group_chat.migrated',
          entityType: 'generation',
          entityId: chat.generationId,
          metadata: {
            generationId: chat.generationId,
            fromChatId: input.fromChatId,
            toChatId: input.toChatId,
          },
        },
      });
      return true;
    });
  } catch (err) {
    if (isUniqueViolation(err)) return false;
    throw err;
  }
}
