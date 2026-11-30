import { NOTICE_MIN_INTERVAL_MS } from '@ssrs/shared';
import { isGroupActive, termNoticeFacts } from './notices.js';

describe('isGroupActive', () => {
  const chat = { status: 'LINKED' as const, verifiedAt: new Date(), enabled: true };

  it('needs the bot, a LINKED, verified and enabled group', () => {
    expect(isGroupActive(chat, true)).toBe(true);
    expect(isGroupActive(chat, false)).toBe(false);
    expect(isGroupActive(null, true)).toBe(false);
    expect(isGroupActive({ ...chat, status: 'BROKEN' }, true)).toBe(false);
    expect(isGroupActive({ ...chat, verifiedAt: null }, true)).toBe(false);
    expect(isGroupActive({ ...chat, enabled: false }, true)).toBe(false);
  });
});

function fakeDb(live: unknown[], sent: unknown[]) {
  const findMany = vi
    .fn<() => Promise<unknown[]>>()
    .mockResolvedValueOnce(live)
    .mockResolvedValueOnce(sent);
  return { chatNotification: { findMany } } as never;
}

describe('termNoticeFacts', () => {
  const now = new Date('2026-11-24T10:00:00.000Z');

  it('gives every term an entry, with the next allowed time inside the hour', async () => {
    const recent = new Date(now.getTime() - 10 * 60_000);
    const old = new Date(now.getTime() - 2 * NOTICE_MIN_INTERVAL_MS);
    const facts = await termNoticeFacts(
      fakeDb(
        [
          { termId: 't1', kind: 'TERM_RELEASED', createdAt: recent },
          { termId: 't2', kind: 'TERM_UPDATED', createdAt: old },
        ],
        [{ termId: 't2' }],
      ),
      ['t1', 't2', 't3'],
      now,
    );
    expect(facts.get('t1')).toEqual({
      lastAt: recent,
      lastKind: 'TERM_RELEASED',
      nextAllowedAt: new Date(recent.getTime() + NOTICE_MIN_INTERVAL_MS),
      releaseNoticeSent: false,
    });
    expect(facts.get('t2')).toEqual({
      lastAt: old,
      lastKind: 'TERM_UPDATED',
      nextAllowedAt: null,
      releaseNoticeSent: true,
    });
    expect(facts.get('t3')).toEqual({
      lastAt: null,
      lastKind: null,
      nextAllowedAt: null,
      releaseNoticeSent: false,
    });
  });

  it('does not query for no terms', async () => {
    const db = fakeDb([], []);
    expect((await termNoticeFacts(db, [])).size).toBe(0);
  });
});
