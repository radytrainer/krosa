import type { PrismaClient } from '@ssrs/database';
import { TRANSCRIPT_EXPORT_TTL_MS, transcriptSkipReason } from '@ssrs/shared';
import {
  TRANSCRIPT_STUDENT_SELECT,
  loadGenerationContext,
  loadSettings,
  renderStudentTranscript,
  type TranscriptDb,
} from './load.js';
import { PdfConversionError, PdfUnavailableError, type PdfConverter } from './to-pdf.js';
import { TranscriptZip } from './zip.js';

/** What the generation export reads and writes (the worker's Prisma client fits). */
export type ExportDb = TranscriptDb & Pick<PrismaClient, 'transcriptExport' | 'auditLog'>;

export interface ExportLog {
  info(message: string): void;
  warn(message: string): void;
}

export type ExportOutcome =
  | { status: 'SKIPPED' }
  /** The row stopped being RUNNING under us (the sweep failed it): nothing more is written. */
  | { status: 'ABANDONED' }
  | { status: 'SUCCEEDED'; exported: number; skipped: number; size: number }
  | { status: 'FAILED'; failureCode: string };

/**
 * A RUNNING export whose heartbeat is older than this lost its worker; the sweep fails it as
 * INTERRUPTED. Every student writes a heartbeat, and one conversion is killed after 60 s, so a
 * live export never goes this long without one.
 */
export const TRANSCRIPT_LEASE_MS = 10 * 60_000;

class Abandoned extends Error {}

/**
 * Runs one queued generation export (docs/plan-transcript-export.md §7): claims the row
 * (QUEUED → RUNNING), renders every student one at a time ordered by student code and writes
 * progress and a heartbeat after each, then stores the ZIP for one hour. Every write after the
 * claim only applies while the row is still RUNNING; if the sweep failed it meanwhile, the run
 * stops and never flips it back. A conversion failure fails the whole export
 * (`PDF_CONVERSION_FAILED`; the student code goes only to the log and the audit entry). Students
 * who are not exportable go to README.txt (ID and reason). Logs and audit: ids and counts only.
 */
export async function runGenerationExport(
  db: ExportDb,
  exportId: string,
  converter: PdfConverter | null,
  log: ExportLog,
  now: () => Date = () => new Date(),
): Promise<ExportOutcome> {
  const startedAt = now();
  const claimed = await db.transcriptExport.updateMany({
    where: { id: exportId, status: 'QUEUED' },
    data: { status: 'RUNNING', startedAt, heartbeatAt: startedAt, attempts: { increment: 1 } },
  });
  if (claimed.count === 0) return { status: 'SKIPPED' };
  const job = await db.transcriptExport.findUniqueOrThrow({
    where: { id: exportId },
    select: { id: true, generationId: true, format: true, issueDate: true, requestedBy: true },
  });

  /** Writes only while RUNNING; throws Abandoned otherwise. */
  const whileRunning = async (
    data: Parameters<ExportDb['transcriptExport']['updateMany']>[0]['data'],
  ) => {
    const updated = await db.transcriptExport.updateMany({
      where: { id: exportId, status: 'RUNNING' },
      data: { ...data, heartbeatAt: now() },
    });
    if (updated.count === 0) throw new Abandoned();
  };

  const fail = async (failureCode: string, studentCode?: string): Promise<ExportOutcome> => {
    const updated = await db.transcriptExport.updateMany({
      where: { id: exportId, status: 'RUNNING' },
      data: {
        status: 'FAILED',
        failureCode,
        // The column is CHECKed at 200 characters; student codes have no length limit upstream.
        failureMessage: studentCode ? `Student ${studentCode.slice(0, 180)}` : null,
        finishedAt: now(),
        zip: null,
      },
    });
    if (updated.count === 0) return abandoned();
    await db.auditLog.create({
      data: {
        action: 'transcript.export_failed',
        actorType: 'SYSTEM',
        entityType: 'transcript_export',
        entityId: exportId,
        metadata: {
          exportId,
          generationId: job.generationId,
          failureCode,
          ...(studentCode ? { studentCode } : {}),
        },
      },
    });
    log.warn(
      `transcript export ${exportId} failed: ${failureCode}${studentCode ? ` (student ${studentCode})` : ''}`,
    );
    return { status: 'FAILED', failureCode };
  };

  const abandoned = (): ExportOutcome => {
    log.warn(`transcript export ${exportId} is no longer RUNNING (swept); stopping`);
    return { status: 'ABANDONED' };
  };

  let current: string | undefined;
  try {
    if (job.format === 'PDF' && !(await converter?.available()))
      return await fail('PDF_UNAVAILABLE');
    const ctx = await loadGenerationContext(db, job.generationId);
    if (!ctx) return await fail('GENERATION_NOT_FOUND');
    const loaded = await loadSettings(db);
    const students = await db.student.findMany({
      where: { generationId: job.generationId },
      select: TRANSCRIPT_STUDENT_SELECT,
      orderBy: { studentCode: 'asc' },
    });
    await whileRunning({ progressTotal: students.length, progressCurrent: 0 });
    const issueDate = job.issueDate.toISOString().slice(0, 10);
    const zip = new TranscriptZip();
    for (const [i, student] of students.entries()) {
      current = student.studentCode;
      const reason = transcriptSkipReason(student);
      if (reason) {
        zip.skip({ studentCode: student.studentCode, reason });
      } else {
        const file = await renderStudentTranscript(db, student, ctx, loaded, {
          format: job.format,
          issueDate,
          converter,
        });
        zip.add(file.fileName, file.bytes);
      }
      await whileRunning({
        progressCurrent: i + 1,
        exported: zip.exported,
        skippedCount: zip.skipped.length,
      });
    }
    current = undefined;
    const bytes = await zip.finish();
    const finishedAt = now();
    await whileRunning({
      status: 'SUCCEEDED',
      zip: new Uint8Array(bytes),
      zipSize: bytes.length,
      exported: zip.exported,
      skippedCount: zip.skipped.length,
      skipped: zip.skipped.map((s) => ({ studentCode: s.studentCode, reason: s.reason })),
      finishedAt,
      expiresAt: new Date(finishedAt.getTime() + TRANSCRIPT_EXPORT_TTL_MS),
    });
    await db.auditLog.create({
      data: {
        action: 'transcript.exported',
        actorUserId: job.requestedBy,
        actorType: job.requestedBy ? 'USER' : 'SYSTEM',
        entityType: 'generation',
        entityId: job.generationId,
        metadata: {
          generationId: job.generationId,
          exportId,
          format: job.format,
          count: zip.exported,
          skipped: zip.skipped.length,
        },
      },
    });
    log.info(
      `transcript export ${exportId}: ${zip.exported} exported, ${zip.skipped.length} skipped, ${bytes.length} bytes`,
    );
    return {
      status: 'SUCCEEDED',
      exported: zip.exported,
      skipped: zip.skipped.length,
      size: bytes.length,
    };
  } catch (error) {
    if (error instanceof Abandoned) return abandoned();
    if (error instanceof PdfUnavailableError) return fail('PDF_UNAVAILABLE', current);
    if (error instanceof PdfConversionError) return fail('PDF_CONVERSION_FAILED', current);
    const code = (error as { code?: unknown }).code;
    return fail(
      typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : 'EXPORT_FAILED',
      current,
    );
  }
}

/** Drops ZIPs past their hour (status EXPIRED; the row stays as the record). */
export async function expireTranscriptExports(
  db: Pick<PrismaClient, 'transcriptExport'>,
  now = new Date(),
) {
  const result = await db.transcriptExport.updateMany({
    where: { status: 'SUCCEEDED', expiresAt: { lte: now } },
    data: { status: 'EXPIRED', zip: null },
  });
  return result.count;
}

/**
 * Orphans: a RUNNING row whose heartbeat is older than `leaseMs` lost its worker and fails as
 * INTERRUPTED, so the generation can be exported again (a late write of that run is refused,
 * see runGenerationExport). Returns QUEUED rows' ids for re-enqueueing.
 */
export async function sweepTranscriptExports(
  db: Pick<PrismaClient, 'transcriptExport'>,
  leaseMs: number = TRANSCRIPT_LEASE_MS,
  now = new Date(),
): Promise<{ interrupted: number; queued: string[] }> {
  const stale = new Date(now.getTime() - leaseMs);
  const interrupted = await db.transcriptExport.updateMany({
    where: {
      status: 'RUNNING',
      OR: [{ heartbeatAt: { lt: stale } }, { heartbeatAt: null, startedAt: { lt: stale } }],
    },
    data: { status: 'FAILED', failureCode: 'INTERRUPTED', finishedAt: now, zip: null },
  });
  const queued = await db.transcriptExport.findMany({
    where: { status: 'QUEUED' },
    select: { id: true },
    orderBy: { queuedAt: 'asc' },
  });
  return { interrupted: interrupted.count, queued: queued.map((q) => q.id) };
}
