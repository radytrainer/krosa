import { describe, expect, it } from 'vitest';
import {
  ageCommandFor,
  ARCHIVE_FILE_RE,
  archiveFileName,
  AuditRetentionError,
  checkExpectedDatabase,
  checkRecipientsFileStat,
  databaseNameOf,
  DEFAULT_BATCH_SIZE,
  expiredArchiveFiles,
  maskError,
  parseBatchSize,
  parseRecipients,
  parseRunStamp,
  runAuditRetention,
  runStamp,
  toArchiveLine,
  uuidv7,
} from './audit-retention.js';

const RECIPIENT = `age1${'q'.repeat(58)}`;

describe('parseRecipients', () => {
  it('skips blank lines and comments and returns the recipients', () => {
    const other = `age1${'p'.repeat(58)}`;
    const text = ['# backup key', '', `  ${RECIPIENT}  `, '   # second', other].join('\r\n');
    expect(parseRecipients(text)).toEqual([RECIPIENT, other]);
  });

  it('accepts a post-quantum hybrid recipient (age-keygen default since age 1.3)', () => {
    const pq = `age1pq1${'q'.repeat(1952)}`;
    expect(parseRecipients(`${pq}\n${RECIPIENT}\n`)).toEqual([pq, RECIPIENT]);
  });

  it('refuses any other line, and a file with no recipient', () => {
    for (const bad of [
      `age1${'Q'.repeat(58)}`, // upper case is not bech32 here
      `age1${'q'.repeat(57)}`, // too short
      `age1${'b'.repeat(58)}`, // 'b' is not in the bech32 alphabet
      `age1pq1${'q'.repeat(10)}`, // post-quantum prefix, far too short
      `age1yubikey1${'q'.repeat(50)}`, // plugin recipient
      'ssh-ed25519 AAAA',
    ]) {
      expect(() => parseRecipients(`${RECIPIENT}\n${bad}\n`)).toThrow(AuditRetentionError);
    }
    expect(() => parseRecipients('')).toThrow(AuditRetentionError);
    expect(() => parseRecipients('# only a comment\n\n')).toThrow(AuditRetentionError);
  });
});

describe('checkRecipientsFileStat', () => {
  it('needs the expected owner and no group/other write bit', () => {
    expect(() => checkRecipientsFileStat({ uid: 0, mode: 0o100600 }, 0)).not.toThrow();
    expect(() => checkRecipientsFileStat({ uid: 0, mode: 0o100644 }, 0)).not.toThrow();
    expect(() => checkRecipientsFileStat({ uid: 1000, mode: 0o100600 }, 0)).toThrow(
      AuditRetentionError,
    );
    expect(() => checkRecipientsFileStat({ uid: 0, mode: 0o100620 }, 0)).toThrow(
      AuditRetentionError,
    );
    expect(() => checkRecipientsFileStat({ uid: 0, mode: 0o100602 }, 0)).toThrow(
      AuditRetentionError,
    );
  });
});

describe('checkExpectedDatabase', () => {
  const url = 'postgresql://owner:pw@localhost:5432/krosa_beta?sslmode=disable';

  it('accepts only the exact database named in the URL', () => {
    expect(databaseNameOf(url)).toBe('krosa_beta');
    expect(checkExpectedDatabase(url, 'krosa_beta')).toBe('krosa_beta');
  });

  it('refuses unset, a different name, an empty URL name and ssrs', () => {
    for (const expected of [undefined, '', 'krosa', 'ssrs_test']) {
      expect(() => checkExpectedDatabase(url, expected)).toThrow(AuditRetentionError);
    }
    expect(() => checkExpectedDatabase('postgresql://o:p@h/', 'krosa_beta')).toThrow(
      AuditRetentionError,
    );
    expect(() => checkExpectedDatabase('postgresql://o:p@h/ssrs', 'ssrs')).toThrow(/ssrs/);
    expect(databaseNameOf('not a url')).toBe('');
  });
});

describe('ageCommandFor', () => {
  it('runs a binary as is and a Node script with this Node', () => {
    expect(ageCommandFor('/usr/bin/age')).toEqual(['/usr/bin/age']);
    expect(ageCommandFor('fake-age.mjs')).toEqual([process.execPath, 'fake-age.mjs']);
  });
});

describe('run stamps and archive names', () => {
  it('formats and parses UTC stamps', () => {
    const date = new Date('2026-12-01T17:00:05.789Z');
    expect(runStamp(date)).toBe('20261201T170005Z');
    expect(parseRunStamp('20261201T170005Z')?.toISOString()).toBe('2026-12-01T17:00:05.000Z');
    expect(parseRunStamp('20261301T170005Z')).toBeNull();
    expect(parseRunStamp('20260230T000000Z')).toBeNull();
    expect(parseRunStamp('2026-12-01')).toBeNull();
  });

  it('names batch files with a 4-digit (or longer) batch number', () => {
    expect(archiveFileName('20261201T170005Z', 1)).toBe(
      'audit-20261201T170005Z-b0001.jsonl.gz.age',
    );
    expect(archiveFileName('20261201T170005Z', 12345)).toBe(
      'audit-20261201T170005Z-b12345.jsonl.gz.age',
    );
    expect(ARCHIVE_FILE_RE.test(archiveFileName('20261201T170005Z', 7))).toBe(true);
  });
});

describe('expiredArchiveFiles', () => {
  const now = new Date('2026-12-02T00:00:00Z');

  it('removes archives whose name stamp is more than a year old, and nothing else', () => {
    const names = [
      'audit-20251201T235959Z-b0001.jsonl.gz.age', // a year and a day: removed
      'audit-20251202T000000Z-b0001.jsonl.gz.age', // exactly a year: kept
      'audit-20260601T000000Z-b0003.jsonl.gz.age', // newer: kept
      'audit-20240101T000000Z-b0001.jsonl.gz', // not this job's pattern
      'audit-20240101T000000Z-b001.jsonl.gz.age', // 3-digit batch: not the pattern
      'krosa_beta-20240101.dump', // unrelated
      'audit-20241301T000000Z-b0001.jsonl.gz.age', // impossible date: left alone
    ];
    expect(expiredArchiveFiles(names, now)).toEqual(['audit-20251201T235959Z-b0001.jsonl.gz.age']);
  });

  it('removes .part files older than one day', () => {
    const names = [
      'audit-20261130T000000Z-b0001.jsonl.gz.age.part', // two days: removed
      'audit-20261201T120000Z-b0002.jsonl.gz.age.part', // half a day: kept
      'other.part',
    ];
    expect(expiredArchiveFiles(names, now)).toEqual([
      'audit-20261130T000000Z-b0001.jsonl.gz.age.part',
    ]);
  });
});

describe('toArchiveLine', () => {
  it('writes every column on one line with an ISO created_at', () => {
    const line = toArchiveLine({
      id: '01900000-0000-7000-8000-000000000001',
      actor_user_id: null,
      actor_type: 'USER',
      action: 'auth.login.success',
      entity_type: 'user',
      entity_id: 'x',
      metadata: { note: 'line\nbreak' },
      ip: '127.0.0.1',
      user_agent: 'ua',
      request_id: 'r1',
      created_at: new Date('2026-10-01T01:02:03.004Z'),
    });
    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toContain('\n');
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([
      'id',
      'actor_user_id',
      'actor_type',
      'action',
      'entity_type',
      'entity_id',
      'metadata',
      'ip',
      'user_agent',
      'request_id',
      'created_at',
    ]);
    expect(parsed['created_at']).toBe('2026-10-01T01:02:03.004Z');
    expect(parsed['metadata']).toEqual({ note: 'line\nbreak' });
  });
});

describe('uuidv7', () => {
  it('is a version-7 UUID carrying the timestamp', () => {
    const t = Date.UTC(2026, 11, 2);
    const id = uuidv7(t);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(parseInt(id.replace(/-/g, '').slice(0, 12), 16)).toBe(t);
    expect(uuidv7(t)).not.toBe(id);
  });
});

describe('maskError and parseBatchSize', () => {
  it('keeps one line and hides connection strings', () => {
    const err = new Error(
      'connect failed for postgresql://owner:secret@db:5432/x_test?sslmode=no\nstack line',
    );
    expect(maskError(err)).toBe('connect failed for postgresql://…');
    expect(maskError('plain')).toBe('plain');
  });

  it('accepts 1..50000 and refuses anything else as a config error', () => {
    expect(parseBatchSize(undefined)).toBe(DEFAULT_BATCH_SIZE);
    expect(parseBatchSize('2')).toBe(2);
    for (const bad of ['0', '-1', '1.5', 'abc', '50001', '']) {
      expect(() => parseBatchSize(bad)).toThrow(AuditRetentionError);
    }
  });
});

describe('runAuditRetention refusals (before any connection)', () => {
  const base = {
    ownerUrl: 'postgresql://u:p@127.0.0.1:1/none_test',
    archiveDir: 'unused',
    ageCommand: ['age'],
  };

  it('refuses without an owner URL', async () => {
    await expect(
      runAuditRetention({ ...base, ownerUrl: '', recipientsFile: 'missing' }),
    ).rejects.toMatchObject({ kind: 'config' });
  });

  it('refuses a real run whose recipients file is missing', async () => {
    await expect(
      runAuditRetention({ ...base, recipientsFile: 'definitely-missing-recipients.txt' }),
    ).rejects.toMatchObject({ kind: 'config' });
  });
});
