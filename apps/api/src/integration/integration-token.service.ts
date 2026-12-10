import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import { PrismaService } from '../infra/prisma.service.js';
import type { BotPrincipal } from '../auth/auth.types.js';

/**
 * Follow-up bot tokens (contract A2, decisions.md FU2–FU4): opaque, `ssrsb_` + 32 random bytes,
 * valid exactly 90 days, at most 2 valid per bot. Only the SHA-256 hash is stored; the token is
 * shown once, in the sign-in answer.
 */
export const BOT_TOKEN_PREFIX = 'ssrsb_';
export const BOT_TOKEN_TTL_MS = 90 * 24 * 3600 * 1000;
export const MAX_VALID_BOT_TOKENS = 2;
/** `last_used_at` is written at most this often per token. */
export const LAST_USED_WRITE_INTERVAL_MS = 60_000;

const TOKEN_PATTERN = /^ssrsb_[A-Za-z0-9_-]{43}$/;

export type BotTokenRevokeReason = 'SUPERSEDED' | 'REVOKED' | 'PASSWORD_RESET' | 'DISABLED';

export function generateBotToken(): string {
  return `${BOT_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** Hex SHA-256: the token has 256 random bits, so a fast hash is enough (no password hash). */
export function hashBotToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function looksLikeBotToken(token: string): boolean {
  return TOKEN_PATTERN.test(token);
}

/**
 * The valid tokens a new sign-in supersedes: the oldest ones, so that with the new token at most
 * `max` stay valid. `valid` must be ordered oldest first.
 */
export function tokensToSupersede<T>(valid: readonly T[], max = MAX_VALID_BOT_TOKENS): T[] {
  const excess = valid.length - (max - 1);
  return excess > 0 ? valid.slice(0, excess) : [];
}

type TokenWriter = Pick<Prisma.TransactionClient, 'integrationToken'>;

/** Revokes every valid token of a bot (CLI and service). Returns how many were revoked. */
export async function revokeBotTokens(
  db: TokenWriter,
  userId: string,
  reason: BotTokenRevokeReason,
  now: Date,
): Promise<number> {
  const { count } = await db.integrationToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: now, revokeReason: reason },
  });
  return count;
}

export interface IssuedBotToken {
  token: string;
  tokenId: string;
  expiresAt: Date;
  supersededIds: string[];
}

export type BotTokenCheck =
  { ok: true; principal: BotPrincipal } | { ok: false; reason: 'INVALID' | 'EXPIRED' };

@Injectable()
export class IntegrationTokenService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Issues a token inside the caller's transaction. The caller holds `SELECT … FOR UPDATE` on the
   * user row, so concurrent sign-ins of one bot are serialized and the 2-token rule holds.
   */
  async issue(tx: Prisma.TransactionClient, userId: string, now: Date): Promise<IssuedBotToken> {
    const valid = await tx.integrationToken.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    const supersededIds = tokensToSupersede(valid).map((t) => t.id);
    if (supersededIds.length > 0) {
      await tx.integrationToken.updateMany({
        where: { id: { in: supersededIds }, revokedAt: null },
        data: { revokedAt: now, revokeReason: 'SUPERSEDED' },
      });
    }
    const token = generateBotToken();
    const expiresAt = new Date(now.getTime() + BOT_TOKEN_TTL_MS);
    const row = await tx.integrationToken.create({
      data: { userId, tokenHash: hashBotToken(token), createdAt: now, expiresAt },
      select: { id: true },
    });
    return { token, tokenId: row.id, expiresAt, supersededIds };
  }

  /**
   * Every call reads the token row and its user by primary key: a revoked token, a disabled bot
   * or a role change takes effect on the next request. Nothing caches a positive answer.
   */
  async verify(token: string, now = new Date()): Promise<BotTokenCheck> {
    if (!looksLikeBotToken(token)) return { ok: false, reason: 'INVALID' };
    const row = await this.prisma.client.integrationToken.findUnique({
      where: { tokenHash: hashBotToken(token) },
      select: {
        id: true,
        userId: true,
        expiresAt: true,
        revokedAt: true,
        lastUsedAt: true,
        user: { select: { role: true, status: true } },
      },
    });
    if (!row || row.revokedAt || row.user.role !== 'BOT' || row.user.status !== 'ACTIVE') {
      return { ok: false, reason: 'INVALID' };
    }
    if (row.expiresAt <= now) return { ok: false, reason: 'EXPIRED' };

    if (
      !row.lastUsedAt ||
      now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_WRITE_INTERVAL_MS
    ) {
      // Conditional, so concurrent calls write it once.
      await this.prisma.client.integrationToken.updateMany({
        where: {
          id: row.id,
          OR: [
            { lastUsedAt: null },
            { lastUsedAt: { lte: new Date(now.getTime() - LAST_USED_WRITE_INTERVAL_MS) } },
          ],
        },
        data: { lastUsedAt: now },
      });
    }
    return { ok: true, principal: { userId: row.userId, tokenId: row.id } };
  }
}
