import {
  BOT_TOKEN_PREFIX,
  BOT_TOKEN_TTL_MS,
  generateBotToken,
  hashBotToken,
  IntegrationTokenService,
  looksLikeBotToken,
  tokensToSupersede,
} from './integration-token.service.js';
import type { PrismaService } from '../infra/prisma.service.js';

describe('bot tokens', () => {
  it('are ssrsb_ + 43 base64url characters (256 random bits), never the same twice', () => {
    const a = generateBotToken();
    const b = generateBotToken();
    expect(a.startsWith(BOT_TOKEN_PREFIX)).toBe(true);
    expect(a).toMatch(/^ssrsb_[A-Za-z0-9_-]{43}$/);
    expect(looksLikeBotToken(a)).toBe(true);
    expect(a).not.toBe(b);
  });

  it('are stored as a hex SHA-256 hash (64 characters), never as themselves', () => {
    const token = generateBotToken();
    const hash = hashBotToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token.slice(BOT_TOKEN_PREFIX.length, 20));
    expect(hashBotToken(token)).toBe(hash);
  });

  it('refuse anything without the prefix or with the wrong length', () => {
    expect(looksLikeBotToken('')).toBe(false);
    expect(looksLikeBotToken(generateBotToken().slice(1))).toBe(false);
    expect(looksLikeBotToken(`${generateBotToken()}x`)).toBe(false);
    expect(looksLikeBotToken(`xxxxx_${'a'.repeat(43)}`)).toBe(false);
  });

  it('last 90 days', () => {
    expect(BOT_TOKEN_TTL_MS).toBe(90 * 86_400_000);
  });
});

describe('the 2-token rule', () => {
  it('supersedes nothing while fewer than 2 are valid', () => {
    expect(tokensToSupersede([])).toEqual([]);
    expect(tokensToSupersede(['t1'])).toEqual([]);
  });

  it('supersedes the oldest when 2 are valid, so the new one makes 2', () => {
    expect(tokensToSupersede(['t1', 't2'])).toEqual(['t1']);
  });

  it('supersedes every excess one, oldest first (e.g. after a data fix)', () => {
    expect(tokensToSupersede(['t1', 't2', 't3', 't4'])).toEqual(['t1', 't2', 't3']);
  });
});

function service(row: unknown) {
  const updateMany = vi.fn<(args: unknown) => Promise<{ count: number }>>();
  updateMany.mockResolvedValue({ count: 1 });
  const findUnique = vi.fn<(args: { where: unknown }) => Promise<unknown>>();
  findUnique.mockResolvedValue(row);
  const prisma = {
    client: { integrationToken: { findUnique, updateMany } },
  } as unknown as PrismaService;
  return { svc: new IntegrationTokenService(prisma), findUnique, updateMany };
}

describe('IntegrationTokenService.verify', () => {
  const now = new Date('2027-03-01T08:00:00.000Z');
  const valid = (over: Record<string, unknown> = {}) => ({
    id: 'tok-1',
    userId: 'bot-1',
    expiresAt: new Date(now.getTime() + 1000),
    revokedAt: null,
    lastUsedAt: null,
    user: { role: 'BOT', status: 'ACTIVE' },
    ...over,
  });

  it('looks the token up by its hash and accepts a valid one', async () => {
    const token = generateBotToken();
    const { svc, findUnique } = service(valid());
    await expect(svc.verify(token, now)).resolves.toEqual({
      ok: true,
      principal: { userId: 'bot-1', tokenId: 'tok-1' },
    });
    expect(findUnique.mock.calls[0]![0].where).toEqual({ tokenHash: hashBotToken(token) });
  });

  it('never queries for a malformed token', async () => {
    const { svc, findUnique } = service(valid());
    await expect(svc.verify('Bearer nonsense', now)).resolves.toEqual({
      ok: false,
      reason: 'INVALID',
    });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', null],
    ['revoked', valid({ revokedAt: now })],
    ['disabled bot', valid({ user: { role: 'BOT', status: 'DISABLED' } })],
    ['not a bot', valid({ user: { role: 'ADMIN', status: 'ACTIVE' } })],
  ])('refuses a token that is %s', async (_label, row) => {
    const { svc } = service(row);
    await expect(svc.verify(generateBotToken(), now)).resolves.toEqual({
      ok: false,
      reason: 'INVALID',
    });
  });

  it('answers EXPIRED from the expiry instant on', async () => {
    const { svc } = service(valid({ expiresAt: now }));
    await expect(svc.verify(generateBotToken(), now)).resolves.toEqual({
      ok: false,
      reason: 'EXPIRED',
    });
  });

  it('writes last_used_at at most once a minute', async () => {
    const recent = service(valid({ lastUsedAt: new Date(now.getTime() - 30_000) }));
    await recent.svc.verify(generateBotToken(), now);
    expect(recent.updateMany).not.toHaveBeenCalled();

    const stale = service(valid({ lastUsedAt: new Date(now.getTime() - 61_000) }));
    await stale.svc.verify(generateBotToken(), now);
    expect(stale.updateMany).toHaveBeenCalledTimes(1);
  });
});
