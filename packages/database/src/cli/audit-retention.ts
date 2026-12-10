/**
 * Archives (age-encrypted) then deletes audit log entries older than one month, removes archives
 * older than one year (decisions.md AR1–AR9), and deletes `student_deletions` rows older than one
 * year (FU13; `studentDeletionsPruned` in the output line). Run as the database OWNER, nightly, from
 * the systemd timer `ssrs-audit-retention` through scripts/db-guard.sh (docs/runbook.md
 * "Audit log retention"):
 *
 *   SSRS_AUDIT_RETENTION_DB=krosa_beta scripts/db-guard.sh krosa_beta "$OWNER_URL" \
 *     node packages/database/dist/cli/audit-retention.js [--dry-run]
 *
 * Options: `--dry-run` (count only, writes nothing), `--batch-size <n>` (default 5000).
 * Environment: DATABASE_MIGRATION_URL (owner, required; DATABASE_URL is never read and no .env
 * file is loaded), SSRS_AUDIT_RETENTION_DB (required: must equal the database named in that URL;
 * never `ssrs`), SSRS_AGE_RECIPIENTS (default /etc/ssrs/age-recipients.txt; root-owned, not
 * group/other-writable), SSRS_AGE_BIN (default age; a .mjs/.js path runs with this Node),
 * SSRS_AUDIT_ARCHIVE_DIR (default /var/backups/krosa/audit).
 *
 * Exit codes: 0 done, or another run holds the lock; 1 failure; 2 refused (configuration).
 * Output: one JSON line on success; one masked line on error. When a later batch fails after
 * earlier ones committed, their summary (`failed: true`) is recorded as an audit row and printed
 * on stdout, or, if it could not be recorded, printed on stderr.
 */
import { parseArgs } from 'node:util';
import {
  ageCommandFor,
  AuditRetentionError,
  checkExpectedDatabase,
  maskError,
  parseBatchSize,
  runAuditRetention,
} from '../audit-retention.js';

function refuse(message: string, code: number): never {
  process.stderr.write(`audit-retention: ${message}\n`);
  process.exit(code);
}

let dryRun = false;
let batchSize: number;
try {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      'batch-size': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  dryRun = values['dry-run'] ?? false;
  batchSize = parseBatchSize(values['batch-size']);
} catch (err) {
  refuse(maskError(err), 2);
}

// Only the migration (owner) URL: never DATABASE_URL, which is the application role's own URL.
const ownerUrl = process.env['DATABASE_MIGRATION_URL'];
if (!ownerUrl) refuse('set DATABASE_MIGRATION_URL (the database owner connection)', 2);
try {
  checkExpectedDatabase(ownerUrl, process.env['SSRS_AUDIT_RETENTION_DB']);
} catch (err) {
  refuse(maskError(err), 2);
}

try {
  const result = await runAuditRetention({
    ownerUrl,
    batchSize,
    dryRun,
    archiveDir: process.env['SSRS_AUDIT_ARCHIVE_DIR'] || '/var/backups/krosa/audit',
    recipientsFile: process.env['SSRS_AGE_RECIPIENTS'] || '/etc/ssrs/age-recipients.txt',
    ageCommand: ageCommandFor(process.env['SSRS_AGE_BIN'] || 'age'),
  });
  if (result.status === 'locked') {
    process.stdout.write('audit-retention: another run holds the lock; nothing done\n');
  } else if (result.status === 'dry-run') {
    process.stdout.write(
      JSON.stringify({
        dryRun: true,
        cutoff: result.cutoff,
        eligible: result.eligible,
        studentDeletionsEligible: result.studentDeletionsEligible,
      }) + '\n',
    );
  } else {
    process.stdout.write(JSON.stringify(result.summary) + '\n');
  }
} catch (err) {
  const code = err instanceof AuditRetentionError && err.kind === 'config' ? 2 : 1;
  if (err instanceof AuditRetentionError && err.summary) {
    // The committed batches: in the journal either way, even if the audit row failed.
    const line = JSON.stringify(err.summary) + '\n';
    if (err.summaryRecorded) process.stdout.write(line);
    else process.stderr.write(line);
  }
  process.stderr.write(`audit-retention: failed: ${maskError(err)}\n`);
  process.exitCode = code;
}
