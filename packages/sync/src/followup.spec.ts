import { describe, expect, it } from 'vitest';
import { queueFollowupSafely } from './followup.js';

type Tx = Parameters<typeof queueFollowupSafely>[0];
const input = { termId: 't1', trigger: 'TERM' as const, actorUserId: 'a1', enabled: true };

/** A fake transaction whose term lookup throws; `failOn` makes one savepoint statement throw. */
function fakeTx(failOn?: string) {
  const statements: string[] = [];
  const tx = {
    $executeRaw: (parts: TemplateStringsArray) => {
      const sql = parts.join('?');
      statements.push(sql);
      if (failOn && sql.startsWith(failOn)) return Promise.reject(new Error('aborted'));
      return Promise.resolve(0);
    },
    term: { findUniqueOrThrow: () => Promise.reject(new Error('boom')) },
  };
  return { tx: tx as unknown as Tx, statements };
}

const errors: unknown[] = [];
const logger = { error: (msg: string) => void errors.push(msg) };

describe('queueFollowupSafely', () => {
  it('does nothing when off', async () => {
    const { tx, statements } = fakeTx();
    expect(await queueFollowupSafely(tx, { ...input, enabled: false }, logger)).toBeNull();
    expect(statements).toEqual([]);
  });

  it('rolls back to the savepoint and returns null on an error', async () => {
    const { tx, statements } = fakeTx();
    errors.length = 0;
    expect(await queueFollowupSafely(tx, input, logger)).toBeNull();
    expect(statements).toEqual(['SAVEPOINT followup_queue', 'ROLLBACK TO SAVEPOINT followup_queue']);
    expect(errors).toHaveLength(1);
  });

  it('never throws, even when the rollback to the savepoint fails', async () => {
    const { tx } = fakeTx('ROLLBACK');
    await expect(queueFollowupSafely(tx, input, logger)).resolves.toBeNull();
  });

  it('never throws when the savepoint itself fails', async () => {
    const { tx } = fakeTx('SAVEPOINT');
    await expect(queueFollowupSafely(tx, input, logger)).resolves.toBeNull();
  });
});
