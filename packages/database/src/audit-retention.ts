/**
 * Audit log retention (decisions.md AR1–AR9): rows of `audit_logs` older than one month are
 * archived, encrypted with age, then deleted, in batches. Runs as the database OWNER (the
 * application role cannot delete audit rows), from a nightly systemd timer, never from the worker.
 *
 * Per batch, in one transaction: allow the purge, lock up to N old rows, stream them as JSONL →
 * gzip → `age -R <recipients>` into `<name>.part` (plain text never touches disk), check the age
 * header, fsync, rename, then delete exactly the archived ids and commit. Any failure rolls the
 * batch back and removes its file; earlier batches stay committed.
 *
 * Then, in one statement, `student_deletions` rows older than one year (by the database clock) are
 * deleted (decisions.md FU13): the integration routes ignore them anyway. Not archived: they hold
 * a student ID, a generation and a date, and the matching `student.deleted` /
 * `generation.deleted` audit entries are archived above.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { Client } from 'pg';

/** Fixed key for `pg_try_advisory_lock`: one retention run at a time per database. */
export const AUDIT_RETENTION_LOCK_KEY = '7413029215537401';
export const DEFAULT_BATCH_SIZE = 5_000;
export const MAX_BATCH_SIZE = 50_000;
export const AGE_HEADER = 'age-encryption.org/v1';
export const RETENTION_ACTION = 'audit.retention.purged';
export const DEFAULT_AGE_TIMEOUT_MS = 10 * 60 * 1000;
/** How long a `student_deletions` row is kept (FU13), as a PostgreSQL interval. */
export const STUDENT_DELETION_RETENTION = '1 year';
/** Session limits for the job's connection (a stuck batch must not hold row locks forever). */
export const STATEMENT_TIMEOUT = '10min';
export const IDLE_IN_TRANSACTION_TIMEOUT = '15min';
const IS_WINDOWS = process.platform === 'win32';

/** Archive files written by this job: `audit-<UTC stamp>-b<batch>.jsonl.gz.age`. */
export const ARCHIVE_FILE_RE = /^audit-(\d{8}T\d{6}Z)-b\d{4,}\.jsonl\.gz\.age$/;
const ARCHIVE_PART_RE = /^audit-(\d{8}T\d{6}Z)-b\d{4,}\.jsonl\.gz\.age\.part$/;
/**
 * Native age recipients: classic X25519 (`age1` + 58 bech32 chars) or the post-quantum hybrid
 * ML-KEM-768 + X25519 key that `age-keygen` makes by default since age 1.3 (`age1pq1…`, about
 * 1,950 bech32 chars). Plugin and SSH recipients are refused.
 */
const RECIPIENT_RE = /^(?:age1[02-9ac-hj-np-z]{58}|age1pq1[02-9ac-hj-np-z]{1000,3000})$/;

/**
 * `config`: refused before touching anything (exit 2). `failure`: the run failed (exit 1).
 * A failure after some batches committed carries their `summary` (with `failed: true`) and
 * whether it could be written as an audit row (`summaryRecorded`).
 */
export class AuditRetentionError extends Error {
  summary?: AuditRetentionSummary;
  summaryRecorded = false;

  constructor(
    readonly kind: 'config' | 'failure',
    message: string,
  ) {
    super(message);
    this.name = 'AuditRetentionError';
  }
}

export interface AuditRetentionOptions {
  /** The database OWNER connection string (DATABASE_MIGRATION_URL). */
  ownerUrl: string;
  batchSize?: number;
  dryRun?: boolean;
  archiveDir: string;
  recipientsFile: string;
  /** The age binary and any leading arguments, e.g. `['age']`. */
  ageCommand: string[];
  /** age is killed and the batch fails after this long (default 10 minutes). */
  ageTimeoutMs?: number;
  /**
   * TEST ONLY. Replaces the cutoff PostgreSQL computes (`now() - 1 month`). The CLI never sets
   * it; production always uses the database clock.
   */
  cutoffOverride?: Date;
  /**
   * TEST ONLY. The uid that must own the recipients file (default 0, root). Not checked on
   * Windows. The CLI never sets it.
   */
  recipientsOwnerUid?: number;
  /** TEST ONLY. Extra environment for the age child (it otherwise gets PATH only). */
  ageEnv?: Record<string, string>;
  /** Clock for the run stamp and archive-file retention (tests). Defaults to the system clock. */
  now?: () => Date;
}

export interface AuditRetentionSummary {
  cutoff: string;
  deleted: number;
  archived: number;
  batches: number;
  archiveFilesRemoved: number;
  archiveCleanupFailures: number;
  /** `student_deletions` rows older than one year, deleted after the audit batches. */
  studentDeletionsPruned: number;
  durationMs: number;
  /** Present (true) only when a later batch failed after these batches committed. */
  failed?: true;
}

export type AuditRetentionResult =
  | { status: 'locked' }
  | { status: 'dry-run'; cutoff: string; eligible: number; studentDeletionsEligible: number }
  | { status: 'ok'; summary: AuditRetentionSummary };

// ---------------------------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------------------------

/**
 * The age recipients in a recipients file. Blank lines and `#` comments are skipped; every other
 * line must be an `age1…` recipient, and there must be at least one, or it throws (config).
 */
export function parseRecipients(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  const bad = lines.findIndex((line) => !RECIPIENT_RE.test(line));
  if (bad >= 0) {
    throw new AuditRetentionError(
      'config',
      `the age recipients file has a line that is not an age1… recipient (entry ${bad + 1})`,
    );
  }
  if (lines.length === 0) {
    throw new AuditRetentionError('config', 'the age recipients file has no age1… recipient');
  }
  return lines;
}

/** Refuses a recipients file not owned by `ownerUid` or writable by group or others. */
export function checkRecipientsFileStat(st: { uid: number; mode: number }, ownerUid: number): void {
  if (st.uid !== ownerUid) {
    throw new AuditRetentionError(
      'config',
      `the age recipients file must be owned by uid ${ownerUid}`,
    );
  }
  if ((st.mode & 0o022) !== 0) {
    throw new AuditRetentionError(
      'config',
      'the age recipients file must not be writable by group or others',
    );
  }
}

/** The database name in a PostgreSQL URL ('' when there is none). */
export function databaseNameOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  } catch {
    return '';
  }
}

/**
 * The CLI's second check besides db-guard: SSRS_AUDIT_RETENTION_DB must be set, must name the
 * database in the owner URL exactly, and must not be `ssrs` (the development database).
 */
export function checkExpectedDatabase(url: string, expected: string | undefined): string {
  if (!expected) {
    throw new AuditRetentionError('config', 'set SSRS_AUDIT_RETENTION_DB (the expected database)');
  }
  if (expected === 'ssrs') {
    throw new AuditRetentionError('config', "refusing the 'ssrs' database");
  }
  const actual = databaseNameOf(url);
  if (actual !== expected) {
    throw new AuditRetentionError(
      'config',
      'DATABASE_MIGRATION_URL does not name the database in SSRS_AUDIT_RETENTION_DB',
    );
  }
  return actual;
}

/**
 * The command for SSRS_AGE_BIN: a binary, or a Node script (`.mjs`/`.js`, used by the CLI
 * tests' fake age) run with the current Node.
 */
export function ageCommandFor(bin: string): string[] {
  return /\.(?:mjs|js)$/.test(bin) ? [process.execPath, bin] : [bin];
}

/** `YYYYMMDDTHHMMSSZ` in UTC. */
export function runStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[-:]/g, '');
}

/** Parses a `YYYYMMDDTHHMMSSZ` stamp; null when it is not a real UTC time. */
export function parseRunStamp(stamp: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return runStamp(date) === stamp ? date : null;
}

export function archiveFileName(stamp: string, batch: number): string {
  return `audit-${stamp}-b${String(batch).padStart(4, '0')}.jsonl.gz.age`;
}

/**
 * Archive files to remove: this job's archives whose name stamp is more than one year before
 * `now`, and its `.part` files more than one day old. Every other name is left alone.
 */
export function expiredArchiveFiles(names: readonly string[], now: Date): string[] {
  const yearAgo = new Date(now.getTime());
  yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const out: string[] = [];
  for (const name of names) {
    const full = ARCHIVE_FILE_RE.exec(name);
    const part = full ? null : ARCHIVE_PART_RE.exec(name);
    const stamp = parseRunStamp((full ?? part)?.[1] ?? '');
    if (!stamp) continue;
    if (full && stamp < yearAgo) out.push(name);
    if (part && stamp < dayAgo) out.push(name);
  }
  return out.toSorted();
}

export interface AuditLogRow {
  id: string;
  actor_user_id: string | null;
  actor_type: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  metadata: unknown;
  ip: string | null;
  user_agent: string | null;
  request_id: string | null;
  created_at: Date;
}

/** One archive line: every column, `created_at` as ISO 8601. */
export function toArchiveLine(row: AuditLogRow): string {
  return (
    JSON.stringify({
      id: row.id,
      actor_user_id: row.actor_user_id,
      actor_type: row.actor_type,
      action: row.action,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      metadata: row.metadata,
      ip: row.ip,
      user_agent: row.user_agent,
      request_id: row.request_id,
      created_at: row.created_at.toISOString(),
    }) + '\n'
  );
}

/** A UUID version 7 (time-ordered), like the ids Prisma gives audit rows. */
export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  let ts = BigInt(now);
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(ts & 0xffn);
    ts >>= 8n;
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** One line, with any connection string's credentials removed. */
export function maskError(err: unknown): string {
  const message = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0] ?? '';
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgresql://…');
}

export function parseBatchSize(value: string | undefined): number {
  if (value === undefined) return DEFAULT_BATCH_SIZE;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1 || n > MAX_BATCH_SIZE) {
    throw new AuditRetentionError(
      'config',
      `--batch-size must be an integer from 1 to ${MAX_BATCH_SIZE}`,
    );
  }
  return n;
}

// ---------------------------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------------------------

async function checkRecipients(file: string, ownerUid: number): Promise<void> {
  let text: string;
  try {
    if (!IS_WINDOWS) checkRecipientsFileStat(await stat(file), ownerUid);
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err instanceof AuditRetentionError) throw err;
    throw new AuditRetentionError('config', 'the age recipients file cannot be read');
  }
  parseRecipients(text);
}

/**
 * Creates the archive directory (700) when missing. Refuses a symlink or a non-directory;
 * tightens group/other bits to 700 (not on Windows).
 */
async function prepareArchiveDir(dir: string): Promise<void> {
  let st;
  try {
    st = await lstat(dir);
  } catch {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    st = await lstat(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new AuditRetentionError(
      'config',
      'the archive directory is a symlink or not a directory',
    );
  }
  if (!IS_WINDOWS && (st.mode & 0o077) !== 0) await chmod(dir, 0o700);
}

/** Removes expired archive files, one by one; a file that cannot be removed is counted. */
async function cleanupArchives(
  dir: string,
  now: Date,
): Promise<{ removed: number; failures: number }> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { removed: 0, failures: 1 };
  }
  let removed = 0;
  let failures = 0;
  for (const name of expiredArchiveFiles(names, now)) {
    try {
      await rm(join(dir, name));
      removed += 1;
    } catch {
      failures += 1;
    }
  }
  return { removed, failures };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** fsync a directory so a rename survives a crash; not supported on every platform. */
async function syncDir(dir: string): Promise<void> {
  try {
    const fh = await open(dir, 'r');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch {
    // Windows cannot open or fsync a directory; the rename is still atomic there.
  }
}

/**
 * Streams `lines` through gzip into age and writes age's output to `partPath` (created 0600,
 * must not exist). Resolves only when age exited 0 and the file starts with the age header and
 * is fsynced.
 */
async function encryptToFile(
  lines: string[],
  options: AuditRetentionOptions,
  partPath: string,
): Promise<void> {
  const [bin, ...lead] = options.ageCommand;
  if (!bin) throw new AuditRetentionError('config', 'no age command configured');
  // age gets PATH only: never the owner URL or anything else from this process's environment.
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '' };
  if (IS_WINDOWS && process.env['SystemRoot']) env['SystemRoot'] = process.env['SystemRoot'];
  Object.assign(env, options.ageEnv);
  const fh = await open(partPath, 'wx', 0o600);
  let timer: NodeJS.Timeout | undefined;
  try {
    const child = spawn(bin, [...lead, '-R', options.recipientsFile], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });
    let timedOut = false;
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.ageTimeoutMs ?? DEFAULT_AGE_TIMEOUT_MS);
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 500) stderr += chunk;
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });
    // Written by hand: a FileHandle write stream with autoClose off never emits 'close', which
    // would keep pipeline() waiting forever.
    const writeAll = async (): Promise<void> => {
      for await (const chunk of child.stdout) await fh.write(chunk as Buffer);
    };
    const [exit, written, fed] = await Promise.allSettled([
      exited,
      writeAll(),
      pipeline(Readable.from(lines), createGzip(), child.stdin),
    ]);
    if (timedOut) throw new AuditRetentionError('failure', 'age timed out and was stopped');
    if (exit.status === 'rejected') {
      throw new AuditRetentionError('failure', `age could not start: ${maskError(exit.reason)}`);
    }
    if (exit.value !== 0) {
      const detail = maskError(stderr.trim());
      throw new AuditRetentionError(
        'failure',
        `age exited with ${exit.value ?? 'a signal'}${detail ? `: ${detail}` : ''}`,
      );
    }
    if (written.status === 'rejected') throw written.reason;
    if (fed.status === 'rejected') throw fed.reason;
    await fh.sync();
  } finally {
    clearTimeout(timer);
    await fh.close();
  }

  const check = await open(partPath, 'r');
  try {
    const head = Buffer.alloc(AGE_HEADER.length);
    const { bytesRead } = await check.read(head, 0, head.length, 0);
    if (bytesRead !== head.length || head.toString('latin1') !== AGE_HEADER) {
      throw new AuditRetentionError('failure', 'the archive does not start with the age header');
    }
  } finally {
    await check.close();
  }
}

/** `now() - 1 month` by the database clock, truncated to milliseconds like created_at. */
async function databaseCutoff(client: Client): Promise<Date> {
  const { rows } = await client.query<{ cutoff: Date }>(
    `SELECT date_trunc('milliseconds', now() - interval '1 month') AS cutoff`,
  );
  const cutoff = rows[0]?.cutoff;
  if (!cutoff) throw new AuditRetentionError('failure', 'the database returned no cutoff');
  return cutoff;
}

const STUDENT_DELETIONS_EXPIRED = `deleted_at < now() - interval '${STUDENT_DELETION_RETENTION}'`;

/** Deletes `student_deletions` rows older than one year; returns how many. */
async function pruneStudentDeletions(client: Client): Promise<number> {
  const result = await client.query(
    `DELETE FROM student_deletions WHERE ${STUDENT_DELETIONS_EXPIRED}`,
  );
  return result.rowCount ?? 0;
}

/** The run's `audit.retention.purged` row (SYSTEM, no actor, no entity, counts only). */
async function insertSummary(client: Client, summary: AuditRetentionSummary): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (id, actor_user_id, actor_type, action, entity_type, entity_id,
                             metadata, created_at)
     VALUES ($1::uuid, NULL, 'SYSTEM', $2, NULL, NULL, $3::jsonb, now())`,
    [uuidv7(), RETENTION_ACTION, JSON.stringify(summary)],
  );
}

const SELECT_BATCH = `
  SELECT id, actor_user_id, actor_type::text AS actor_type, action, entity_type, entity_id,
         metadata, ip, user_agent, request_id, created_at
    FROM audit_logs
   WHERE created_at < $1
   ORDER BY created_at, id
   LIMIT $2
     FOR UPDATE`;

/**
 * Runs one retention pass. Returns `locked` when another run holds the lock (nothing done),
 * `dry-run` with the eligible count, or `ok` with the summary that was also written as an audit
 * row. Throws AuditRetentionError (`config` before anything was changed, `failure` otherwise).
 */
export async function runAuditRetention(
  options: AuditRetentionOptions,
): Promise<AuditRetentionResult> {
  const started = Date.now();
  const clock = options.now ?? (() => new Date());
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const dryRun = options.dryRun ?? false;
  if (!options.ownerUrl) {
    throw new AuditRetentionError('config', 'set DATABASE_MIGRATION_URL (the database owner)');
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new AuditRetentionError('config', `batch size must be 1 to ${MAX_BATCH_SIZE}`);
  }
  if (!dryRun) {
    if (options.ageCommand.length === 0 || !options.ageCommand[0]) {
      throw new AuditRetentionError('config', 'no age command configured');
    }
    await checkRecipients(options.recipientsFile, options.recipientsOwnerUid ?? 0);
    await prepareArchiveDir(options.archiveDir);
  }

  const client = new Client({ connectionString: options.ownerUrl });
  // An idle-connection error must not crash the process; the next query reports it.
  client.on('error', () => undefined);
  await client.connect();
  try {
    await client.query(`SET statement_timeout = '${STATEMENT_TIMEOUT}'`);
    await client.query(
      `SET idle_in_transaction_session_timeout = '${IDLE_IN_TRANSACTION_TIMEOUT}'`,
    );
    const lock = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS locked',
      [AUDIT_RETENTION_LOCK_KEY],
    );
    if (!lock.rows[0]?.locked) return { status: 'locked' };
    try {
      // Computed once, by PostgreSQL, then bound as a parameter. Truncated to milliseconds
      // (created_at is timestamptz(3)) so the bound value is exactly the cutoff used.
      const cutoff = options.cutoffOverride ?? (await databaseCutoff(client));

      if (dryRun) {
        const { rows } = await client.query<{ n: string }>(
          'SELECT count(*)::text AS n FROM audit_logs WHERE created_at < $1',
          [cutoff],
        );
        const expired = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM student_deletions WHERE ${STUDENT_DELETIONS_EXPIRED}`,
        );
        return {
          status: 'dry-run',
          cutoff: cutoff.toISOString(),
          eligible: Number(rows[0]?.n ?? 0),
          studentDeletionsEligible: Number(expired.rows[0]?.n ?? 0),
        };
      }

      const stamp = runStamp(clock());
      let deleted = 0;
      let batches = 0;

      for (;;) {
        await client.query('BEGIN');
        let partPath: string | undefined;
        let finalPath: string | undefined;
        let committing = false;
        try {
          await client.query(`SELECT set_config('ssrs.allow_append_only_purge', 'on', true)`);
          const { rows } = await client.query<AuditLogRow>(SELECT_BATCH, [cutoff, batchSize]);
          if (rows.length === 0) {
            await client.query('COMMIT');
            break;
          }
          const name = archiveFileName(stamp, batches + 1);
          finalPath = join(options.archiveDir, name);
          partPath = `${finalPath}.part`;
          if (await exists(finalPath)) {
            throw new AuditRetentionError('failure', `archive ${name} already exists`);
          }
          await encryptToFile(rows.map(toArchiveLine), options, partPath);
          await rename(partPath, finalPath);
          partPath = undefined;
          await syncDir(options.archiveDir);

          const ids = rows.map((r) => r.id);
          const result = await client.query('DELETE FROM audit_logs WHERE id = ANY($1::uuid[])', [
            ids,
          ]);
          if (result.rowCount !== rows.length) {
            throw new AuditRetentionError(
              'failure',
              `deleted ${result.rowCount ?? 0} rows but archived ${rows.length}`,
            );
          }
          committing = true;
          await client.query('COMMIT');
          deleted += rows.length;
          batches += 1;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          if (partPath) await rm(partPath, { force: true }).catch(() => undefined);
          // Before COMMIT was sent the rows are certainly still there: drop the file so they are
          // archived once, by the next run. If COMMIT itself failed the outcome is unknown, so
          // the file is kept (a duplicate archive is better than a lost one).
          if (finalPath && !committing) await rm(finalPath, { force: true }).catch(() => undefined);
          const failure =
            err instanceof AuditRetentionError
              ? err
              : new AuditRetentionError(
                  'failure',
                  `batch ${batches + 1} failed: ${maskError(err)}`,
                );
          // Earlier batches are committed: record them anyway, marked failed.
          if (batches > 0) {
            failure.summary = {
              cutoff: cutoff.toISOString(),
              deleted,
              archived: deleted,
              batches,
              archiveFilesRemoved: 0,
              archiveCleanupFailures: 0,
              studentDeletionsPruned: 0,
              durationMs: Date.now() - started,
              failed: true,
            };
            failure.summaryRecorded = await insertSummary(client, failure.summary).then(
              () => true,
              () => false,
            );
          }
          throw failure;
        }
      }

      let studentDeletionsPruned: number;
      try {
        studentDeletionsPruned = await pruneStudentDeletions(client);
      } catch (err) {
        const failure = new AuditRetentionError(
          'failure',
          `pruning student deletions failed: ${maskError(err)}`,
        );
        failure.summary = {
          cutoff: cutoff.toISOString(),
          deleted,
          archived: deleted,
          batches,
          archiveFilesRemoved: 0,
          archiveCleanupFailures: 0,
          studentDeletionsPruned: 0,
          durationMs: Date.now() - started,
          failed: true,
        };
        failure.summaryRecorded = await insertSummary(client, failure.summary).then(
          () => true,
          () => false,
        );
        throw failure;
      }

      // Best effort: a file that cannot be removed is counted, never fails the run, so the
      // summary row below is always written once the batches are done.
      const cleanup = await cleanupArchives(options.archiveDir, clock());
      const summary: AuditRetentionSummary = {
        cutoff: cutoff.toISOString(),
        deleted,
        archived: deleted,
        batches,
        archiveFilesRemoved: cleanup.removed,
        archiveCleanupFailures: cleanup.failures,
        studentDeletionsPruned,
        durationMs: Date.now() - started,
      };
      try {
        await insertSummary(client, summary);
      } catch (err) {
        const failure = new AuditRetentionError(
          'failure',
          `the summary row could not be written: ${maskError(err)}`,
        );
        failure.summary = summary;
        throw failure;
      }
      return { status: 'ok', summary };
    } finally {
      await client
        .query('SELECT pg_advisory_unlock($1::bigint)', [AUDIT_RETENTION_LOCK_KEY])
        .catch(() => undefined);
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}
