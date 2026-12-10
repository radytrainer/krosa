import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AGE_HEADER,
  AUDIT_RETENTION_LOCK_KEY,
  archiveFileName,
  AuditRetentionError,
  runAuditRetention,
  runStamp,
  uuidv7,
  type AuditRetentionOptions,
} from '../src/audit-retention.js';
import type { PrismaClient } from '../src/index.js';
import {
  assertTestDatabaseUrl,
  closeOwnerTestClient,
  createAppTestClient,
  truncateAllTables,
} from '../src/testing.js';

/**
 * The retention job against ssrs_test, as the owner, with a fake `age` (header + base64; not
 * encryption). A real age round trip runs only when `age` and `age-keygen` are on PATH.
 */
const ownerUrl = () => assertTestDatabaseUrl(process.env['TEST_DATABASE_URL']);
const packageRoot = resolve(import.meta.dirname, '..');
const fakeAge = resolve(import.meta.dirname, 'fixtures/fake-age.mjs');
const RECIPIENT = `age1${'q'.repeat(58)}`;
const IS_WINDOWS = process.platform === 'win32';
const MY_UID = process.getuid?.() ?? 0;
const SUMMARY_KEYS = [
  'archiveCleanupFailures',
  'archiveFilesRemoved',
  'archived',
  'batches',
  'cutoff',
  'deleted',
  'durationMs',
  'studentDeletionsPruned',
];

let db: Client;
let dir: string;
let archiveDir: string;
let recipientsFile: string;

const options = (extra: Partial<AuditRetentionOptions> = {}): AuditRetentionOptions => ({
  ownerUrl: ownerUrl(),
  archiveDir,
  recipientsFile,
  ageCommand: [process.execPath, fakeAge],
  // The test user owns the temporary recipients file (production requires root).
  recipientsOwnerUid: MY_UID,
  ...extra,
});

/** Inserts one audit row at `created_at = <expr>` (SQL evaluated by the database). */
async function seedAt(createdAt: string | Date, metadata?: object): Promise<string> {
  const id = uuidv7();
  const at = createdAt instanceof Date ? '$3::timestamptz' : createdAt;
  const meta = metadata
    ? `$${createdAt instanceof Date ? 4 : 3}::jsonb`
    : `jsonb_build_object('seq', $1::text)`;
  const params: unknown[] = [id, 'test.event'];
  if (createdAt instanceof Date) params.push(createdAt);
  if (metadata) params.push(JSON.stringify(metadata));
  await db.query(
    `INSERT INTO audit_logs (id, actor_type, action, entity_type, entity_id, metadata, ip,
                             user_agent, request_id, created_at)
     VALUES ($1::uuid, 'USER', $2, 'user', 'E-1', ${meta},
             '127.0.0.1', 'test-agent', 'req-1', ${at})`,
    params,
  );
  return id;
}
const seedOld = () => seedAt(`now() - interval '40 days'`);
const seedNew = () => seedAt(`now() - interval '20 days'`);

const ids = async (): Promise<string[]> =>
  (
    await db.query<{ id: string }>(
      `SELECT id FROM audit_logs WHERE action <> 'audit.retention.purged' ORDER BY id`,
    )
  ).rows.map((r) => r.id);
const summaries = async () =>
  (
    await db.query<{
      actor_type: string;
      actor_user_id: string | null;
      entity_type: string | null;
      entity_id: string | null;
      metadata: Record<string, unknown>;
    }>(
      `SELECT actor_type::text AS actor_type, actor_user_id, entity_type, entity_id, metadata
         FROM audit_logs WHERE action = 'audit.retention.purged' ORDER BY created_at`,
    )
  ).rows;
const files = async () => (existsSync(archiveDir) ? (await readdir(archiveDir)).toSorted() : []);
const dbCutoff = async (): Promise<number> =>
  (
    await db.query<{ cutoff: Date }>(
      `SELECT date_trunc('milliseconds', now() - interval '1 month') AS cutoff`,
    )
  ).rows[0]!.cutoff.getTime();

/** A student_deletions row deleted `age` ago (a PostgreSQL interval). */
async function seedDeletion(code: string, age: string): Promise<void> {
  await db.query(
    `INSERT INTO student_deletions (id, student_code, generation_id, generation_code, deleted_at)
     VALUES ($1::uuid, $2, $3::uuid, 'GENTEST', now() - $4::interval)`,
    [uuidv7(), code, uuidv7(), age],
  );
}
const codes = async (): Promise<string[]> =>
  (
    await db.query<{ student_code: string }>(
      'SELECT student_code FROM student_deletions ORDER BY student_code',
    )
  ).rows.map((r) => r.student_code);

/** Decodes a fake-age archive back to its JSONL rows. */
async function decode(name: string): Promise<Array<Record<string, unknown>>> {
  const raw = (await readFile(join(archiveDir, name))).toString('latin1');
  expect(raw.startsWith(`${AGE_HEADER}\n`)).toBe(true);
  const gz = Buffer.from(raw.slice(AGE_HEADER.length + 1), 'base64');
  return gunzipSync(gz)
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeAll(async () => {
  db = new Client({ connectionString: ownerUrl() });
  await db.connect();
});

afterAll(async () => {
  await db.end();
  await closeOwnerTestClient();
});

beforeEach(async () => {
  await truncateAllTables();
  dir = await mkdtemp(join(tmpdir(), 'ssrs-audit-retention-'));
  archiveDir = join(dir, 'audit');
  recipientsFile = join(dir, 'recipients.txt');
  await writeFile(recipientsFile, `# test key\n${RECIPIENT}\n`, { mode: 0o600 });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('audit log retention', () => {
  it('deletes rows older than the cutoff and keeps a row exactly at it', async () => {
    const cutoff = new Date(await dbCutoff());
    const before = await seedAt(new Date(cutoff.getTime() - 1));
    const at = await seedAt(cutoff);
    const after = await seedAt(new Date(cutoff.getTime() + 1));

    const result = await runAuditRetention(options({ cutoffOverride: cutoff }));
    expect(result).toMatchObject({
      status: 'ok',
      summary: { deleted: 1, cutoff: cutoff.toISOString() },
    });
    expect(await ids()).toEqual([at, after].toSorted());
    expect(await ids()).not.toContain(before);
  });

  it('uses the database clock: cutoff = now() - 1 month (ms), 40-day-old rows go', async () => {
    const old = await seedOld();
    const recent = await seedNew();
    const from = await dbCutoff();
    const result = await runAuditRetention(options());
    const to = await dbCutoff();
    expect(result).toMatchObject({ status: 'ok', summary: { deleted: 1, batches: 1 } });
    const cutoff = result.status === 'ok' ? Date.parse(result.summary.cutoff) : NaN;
    expect(cutoff).toBeGreaterThanOrEqual(from);
    expect(cutoff).toBeLessThanOrEqual(to);
    expect(await ids()).toEqual([recent]);
    expect((await decode((await files())[0]!)).map((r) => r['id'])).toEqual([old]);
  });

  it('archives in batches: 5 rows, batch size 2 → 3 files, each row exactly once', async () => {
    const old: string[] = [];
    for (let i = 0; i < 5; i++) old.push(await seedOld());
    const result = await runAuditRetention(options({ batchSize: 2 }));
    expect(result).toMatchObject({
      status: 'ok',
      summary: { deleted: 5, archived: 5, batches: 3 },
    });

    const names = await files();
    expect(names).toHaveLength(3);
    expect(names.every((n) => /^audit-\d{8}T\d{6}Z-b000[123]\.jsonl\.gz\.age$/.test(n))).toBe(true);
    const archived = (await Promise.all(names.map(decode))).flat();
    expect(archived.map((r) => r['id']).toSorted()).toEqual(old.toSorted());
    expect(await ids()).toEqual([]);
  });

  it('writes every column, no .part and no plain .jsonl/.gz on disk', async () => {
    const id = await seedOld();
    await runAuditRetention(options());
    const names = await files();
    expect(names).toHaveLength(1);
    expect(names.some((n) => n.endsWith('.part') || /\.jsonl$|\.gz$/.test(n))).toBe(false);
    const [row] = await decode(names[0]!);
    expect(row).toMatchObject({
      id,
      actor_user_id: null,
      actor_type: 'USER',
      action: 'test.event',
      entity_type: 'user',
      entity_id: 'E-1',
      metadata: { seq: id },
      ip: '127.0.0.1',
      user_agent: 'test-agent',
      request_id: 'req-1',
    });
    expect(String(row!['created_at'])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it.skipIf(IS_WINDOWS)(
    'creates archive files 600 and the archive directory 700 (POSIX modes; skipped on Windows)',
    async () => {
      await seedOld();
      await runAuditRetention(options());
      expect((await stat(archiveDir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(archiveDir, (await files())[0]!))).mode & 0o777).toBe(0o600);
    },
  );

  it('age failing on batch 2: batch 1 stays committed and is recorded as a failed run', async () => {
    const old: string[] = [];
    for (let i = 0; i < 5; i++) old.push(await seedOld());
    const counter = join(dir, 'age-count.txt');
    const err = await runAuditRetention(
      options({
        batchSize: 2,
        ageEnv: { FAKE_AGE_COUNTER_FILE: counter, FAKE_AGE_FAIL_ON: '2' },
      }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AuditRetentionError);
    expect(err).toMatchObject({ kind: 'failure', summaryRecorded: true });

    expect(await ids()).toHaveLength(3);
    const names = await files();
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/-b0001\.jsonl\.gz\.age$/);
    expect(await decode(names[0]!)).toHaveLength(2);
    const rows = await summaries();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({ deleted: 2, archived: 2, batches: 1, failed: true });
    expect(Object.keys(rows[0]!.metadata).toSorted()).toEqual(
      [...SUMMARY_KEYS, 'failed'].toSorted(),
    );
  });

  it('a wrong age header or a missing age binary deletes nothing and leaves no file', async () => {
    await seedOld();
    await expect(
      runAuditRetention(options({ ageEnv: { FAKE_AGE_BAD_HEADER: '1' } })),
    ).rejects.toMatchObject({ kind: 'failure' });
    expect(await files()).toEqual([]);
    await expect(
      runAuditRetention(options({ ageCommand: ['ssrs-no-such-age-binary'] })),
    ).rejects.toMatchObject({ kind: 'failure' });
    expect(await files()).toEqual([]);
    expect(await ids()).toHaveLength(1);
    expect(await summaries()).toEqual([]);
  });

  it('age exiting before reading its input (EPIPE) rolls the batch back', async () => {
    // Large enough after gzip to overflow the pipe buffer, so the writer really sees EPIPE.
    const { randomBytes } = await import('node:crypto');
    const id = await seedAt(`now() - interval '40 days'`, {
      blob: randomBytes(300_000).toString('hex'),
    });
    await expect(
      runAuditRetention(options({ ageEnv: { FAKE_AGE_FAIL_EARLY: '1' } })),
    ).rejects.toMatchObject({ kind: 'failure' });
    expect(await ids()).toEqual([id]);
    expect(await files()).toEqual([]);
    expect(await summaries()).toEqual([]);
  });

  it('kills an age that does not finish in time and rolls the batch back', async () => {
    await seedOld();
    await expect(
      runAuditRetention(options({ ageTimeoutMs: 500, ageEnv: { FAKE_AGE_HANG: '1' } })),
    ).rejects.toThrow(/timed out/);
    expect(await ids()).toHaveLength(1);
    expect(await files()).toEqual([]);
  });

  it('the application role still cannot delete audit rows, even with the purge flag', async () => {
    const id = await seedOld();
    const app: PrismaClient = createAppTestClient();
    try {
      await expect(
        app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('ssrs.allow_append_only_purge', 'on', true)`;
          await tx.$executeRaw`DELETE FROM audit_logs WHERE id = ${id}::uuid`;
        }),
      ).rejects.toThrow(/permission denied|append-only/);
    } finally {
      await app.$disconnect();
    }
    expect(await ids()).toEqual([id]);
  });

  it('dry run counts and writes nothing (no recipients file needed)', async () => {
    await seedOld();
    await seedOld();
    await seedNew();
    await rm(recipientsFile);
    const result = await runAuditRetention(options({ dryRun: true }));
    expect(result).toMatchObject({ status: 'dry-run', eligible: 2 });
    expect(await ids()).toHaveLength(3);
    expect(existsSync(archiveDir)).toBe(false);
    expect(await summaries()).toEqual([]);
  });

  it('prunes student_deletions rows older than one year, keeps newer ones (FU13)', async () => {
    await seedDeletion('T-OLD-1', '13 months');
    await seedDeletion('T-OLD-2', '1 year 1 day');
    await seedDeletion('T-NEW-1', '11 months');

    const dry = await runAuditRetention(options({ dryRun: true }));
    expect(dry).toMatchObject({ status: 'dry-run', eligible: 0, studentDeletionsEligible: 2 });
    expect(await codes()).toHaveLength(3);

    const result = await runAuditRetention(options());
    expect(result).toMatchObject({
      status: 'ok',
      summary: { deleted: 0, studentDeletionsPruned: 2 },
    });
    expect(await codes()).toEqual(['T-NEW-1']);
    const rows = await summaries();
    expect(rows[0]!.metadata).toMatchObject({ studentDeletionsPruned: 2 });
  });

  it('writes one SYSTEM summary row with only the counts; a second run deletes 0', async () => {
    await seedOld();
    await seedOld();
    await seedNew();
    const first = await runAuditRetention(options());
    const second = await runAuditRetention(options());
    expect(second).toMatchObject({
      status: 'ok',
      summary: { deleted: 0, archived: 0, batches: 0 },
    });

    const rows = await summaries();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        actor_type: 'SYSTEM',
        actor_user_id: null,
        entity_type: null,
        entity_id: null,
      });
      expect(Object.keys(row.metadata).toSorted()).toEqual(SUMMARY_KEYS);
    }
    expect(first.status === 'ok' && rows[0]!.metadata).toEqual(
      first.status === 'ok' && first.summary,
    );
    expect(rows[0]!.metadata).toMatchObject({ deleted: 2, archived: 2, batches: 1 });
    expect(rows[1]!.metadata).toMatchObject({ deleted: 0, archived: 0, batches: 0 });
    // The first run's summary row is new, so the second run did not archive it.
    expect(await files()).toHaveLength(1);
  });

  it('does nothing while another session holds the lock', async () => {
    await seedOld();
    const other = new Client({ connectionString: ownerUrl() });
    await other.connect();
    try {
      await other.query('SELECT pg_advisory_lock($1::bigint)', [AUDIT_RETENTION_LOCK_KEY]);
      expect(await runAuditRetention(options())).toEqual({ status: 'locked' });
      expect(await ids()).toHaveLength(1);
      expect(await files()).toEqual([]);
      expect(await summaries()).toEqual([]);
    } finally {
      await other.end();
    }
  });

  it('removes archives stamped over a year ago and old .part files, nothing else', async () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const old = archiveFileName(runStamp(new Date(now - 400 * day)), 1);
    const recent = archiveFileName(runStamp(new Date(now - 300 * day)), 1);
    const oldPart = `${archiveFileName(runStamp(new Date(now - 2 * day)), 3)}.part`;
    const newPart = `${archiveFileName(runStamp(new Date(now - 60 * 60 * 1000)), 4)}.part`;
    // An expired name that cannot be removed (a directory): counted, never fails the run.
    const stuck = archiveFileName(runStamp(new Date(now - 500 * day)), 2);
    await mkdir(archiveDir, { mode: 0o700 });
    for (const name of [old, recent, oldPart, newPart, 'notes.txt', 'audit-old.jsonl.gz.age']) {
      await writeFile(join(archiveDir, name), 'x');
    }
    await mkdir(join(archiveDir, stuck));
    const result = await runAuditRetention(options());
    expect(result).toMatchObject({
      status: 'ok',
      summary: { deleted: 0, archiveFilesRemoved: 2, archiveCleanupFailures: 1 },
    });
    expect(await files()).toEqual(
      [recent, newPart, stuck, 'notes.txt', 'audit-old.jsonl.gz.age'].toSorted(),
    );
    expect(await summaries()).toHaveLength(1);
  });

  it('refuses a missing or invalid recipients file before deleting anything', async () => {
    await seedOld();
    await rm(recipientsFile);
    await expect(runAuditRetention(options())).rejects.toMatchObject({ kind: 'config' });
    await writeFile(recipientsFile, 'not-a-recipient\nage1short\n');
    await expect(runAuditRetention(options())).rejects.toMatchObject({ kind: 'config' });
    // One bad line next to a good one is refused too.
    await writeFile(recipientsFile, `${RECIPIENT}\nssh-ed25519 AAAA\n`);
    await expect(runAuditRetention(options())).rejects.toMatchObject({ kind: 'config' });
    expect(await ids()).toHaveLength(1);
    expect(existsSync(archiveDir)).toBe(false);
    expect(await summaries()).toEqual([]);
  });

  it.skipIf(IS_WINDOWS)(
    'refuses a recipients file with the wrong owner or group/other write (POSIX; skipped on Windows)',
    async () => {
      await seedOld();
      await expect(
        runAuditRetention(options({ recipientsOwnerUid: MY_UID + 1 })),
      ).rejects.toMatchObject({ kind: 'config' });
      await chmod(recipientsFile, 0o620);
      await expect(runAuditRetention(options())).rejects.toMatchObject({ kind: 'config' });
      expect(await ids()).toHaveLength(1);
    },
  );

  it('refuses an archive path that is a file', async () => {
    await seedOld();
    await writeFile(archiveDir, 'x');
    await expect(runAuditRetention(options())).rejects.toMatchObject({ kind: 'config' });
    expect(await ids()).toHaveLength(1);
  });

  it.skipIf(IS_WINDOWS)(
    'refuses a symlinked archive directory and tightens a loose one to 700 (POSIX; skipped on Windows)',
    async () => {
      await seedOld();
      const real = join(dir, 'real');
      await mkdir(real);
      await symlink(real, archiveDir);
      await expect(runAuditRetention(options())).rejects.toMatchObject({ kind: 'config' });
      expect(await ids()).toHaveLength(1);
      await rm(archiveDir);
      await mkdir(archiveDir);
      await chmod(archiveDir, 0o755);
      await runAuditRetention(options());
      expect((await stat(archiveDir)).mode & 0o777).toBe(0o700);
    },
  );

  const hasAge =
    spawnSync('age', ['--version'], { stdio: 'ignore' }).status === 0 &&
    spawnSync('age-keygen', ['--version'], { stdio: 'ignore' }).status === 0;

  it.skipIf(!hasAge)(
    'round-trips through real age (skipped: needs age and age-keygen on PATH)',
    async () => {
      const id = await seedOld();
      const key = join(dir, 'key.txt');
      expect(spawnSync('age-keygen', ['-o', key], { stdio: 'ignore' }).status).toBe(0);
      const recipient = spawnSync('age-keygen', ['-y', key], { encoding: 'utf8' }).stdout.trim();
      await writeFile(recipientsFile, `${recipient}\n`);
      await runAuditRetention(options({ ageCommand: ['age'] }));
      const [name] = await files();
      const plain = spawnSync('age', ['-d', '-i', key, join(archiveDir, name!)]);
      expect(plain.status).toBe(0);
      const line = JSON.parse(gunzipSync(plain.stdout).toString('utf8').trim()) as { id: string };
      expect(line.id).toBe(id);
    },
  );
});

/** The CLI's environment for this test: ssrs_test, the fake age, this test's directories. */
const cliEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  DATABASE_MIGRATION_URL: ownerUrl(),
  SSRS_AUDIT_RETENTION_DB: 'ssrs_test',
  SSRS_AGE_RECIPIENTS: recipientsFile,
  SSRS_AGE_BIN: fakeAge,
  SSRS_AUDIT_ARCHIVE_DIR: archiveDir,
  ...extra,
});

describe('audit retention CLI (built dist/cli/audit-retention.js)', () => {
  const cli = join(packageRoot, 'dist', 'cli', 'audit-retention.js');
  // The CLI requires a root-owned recipients file; a non-root POSIX test user cannot make one.
  const canRunReal = IS_WINDOWS || MY_UID === 0;

  beforeAll(() => {
    const require = createRequire(import.meta.url);
    const tsc = require.resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
      cwd: packageRoot,
      stdio: 'pipe',
    });
  }, 120_000);

  /** Runs the CLI with only the variables given (no .env, no inherited database URLs). */
  const runCli = (env: Record<string, string>, args: string[] = []) => {
    const base: Record<string, string> = { PATH: process.env['PATH'] ?? '' };
    if (process.env['SystemRoot']) base['SystemRoot'] = process.env['SystemRoot'];
    const out = spawnSync(process.execPath, [cli, ...args], {
      cwd: packageRoot,
      env: { ...base, ...env },
      encoding: 'utf8',
      timeout: 60_000,
    });
    return { code: out.status, stdout: out.stdout, stderr: out.stderr };
  };

  it('refuses (exit 2): no recipients file, a different SSRS_AUDIT_RETENTION_DB, or ssrs', async () => {
    await seedOld();
    await rm(recipientsFile);
    const noRecipients = runCli(cliEnv());
    expect(noRecipients.code).toBe(2);
    const unset = runCli(cliEnv({ SSRS_AUDIT_RETENTION_DB: '' }));
    expect(unset.code).toBe(2);
    expect(unset.stderr).toMatch(/SSRS_AUDIT_RETENTION_DB/);
    const other = runCli(cliEnv({ SSRS_AUDIT_RETENTION_DB: 'krosa_beta' }));
    expect(other.code).toBe(2);
    const ssrs = runCli(cliEnv({ SSRS_AUDIT_RETENTION_DB: 'ssrs' }));
    expect(ssrs.code).toBe(2);
    expect(ssrs.stderr).toMatch(/ssrs/);
    expect(await ids()).toHaveLength(1);
    expect(await summaries()).toEqual([]);
  });

  it.skipIf(!canRunReal)(
    'exit 0 with one JSON line on success (skipped for non-root POSIX: recipients must be root-owned)',
    async () => {
      await seedOld();
      const out = runCli(cliEnv());
      expect(out.code).toBe(0);
      const lines = out.stdout.trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ deleted: 1, archived: 1, batches: 1 });
      expect(await ids()).toEqual([]);
    },
  );

  it.skipIf(!canRunReal)(
    'exit 0 and a lock message when another run holds the lock (skipped for non-root POSIX)',
    async () => {
      await seedOld();
      const other = new Client({ connectionString: ownerUrl() });
      await other.connect();
      try {
        await other.query('SELECT pg_advisory_lock($1::bigint)', [AUDIT_RETENTION_LOCK_KEY]);
        const out = runCli(cliEnv());
        expect(out.code).toBe(0);
        expect(out.stdout).toMatch(/another run holds the lock/);
      } finally {
        await other.end();
      }
      expect(await ids()).toHaveLength(1);
    },
  );

  it('prints one masked line and exits 1 when the database cannot be reached', () => {
    const url = 'postgresql://someone:cli-secret-pw@127.0.0.1:1/ssrs_test';
    const out = runCli(cliEnv({ DATABASE_MIGRATION_URL: url }), ['--dry-run']);
    expect(out.code).toBe(1);
    const lines = out.stderr.trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^audit-retention: failed: /);
    expect(out.stderr).not.toContain('cli-secret-pw');
  });
});
