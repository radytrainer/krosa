import {
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { StudentSyncPreview } from '@ssrs/shared';
import { SheetsAccessError, type SheetsReader } from '@ssrs/sheets';
import { failJob, previewStudentSync, replacedSource, type StudentSyncRefusal } from '@ssrs/sync';
import { AcademicGuardService } from '../academic/academic-guard.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { RateLimiter } from '../auth/login-rate-limiter.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { RateLimitedException } from '../common/rate-limited.exception.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import { toHttpError } from '../sheets-sources/sheets-errors.js';
import { SHEETS_READER } from '../sheets-sources/sheets-reader.provider.js';
import { SyncQueueService } from '../sync/sync-queue.service.js';

/** The preview reads Google: a few per admin per minute (same budget as the code-change check). */
const PREVIEW_LIMIT = { limit: 10, windowSeconds: 60 };
/** Queueing shares the budget of every other sync request (sync.service.ts). */
const SYNC_REQUEST_LIMIT = { limit: 10, windowSeconds: 60 };

/** Refusals the admin fixes in the sheet or the data (422); the rest are a state conflict (409). */
const UNPROCESSABLE = new Set([
  'NO_ACTIVE_SHEET',
  'STUDENT_NOT_IN_SHEET',
  'DUPLICATE_IN_ROSTER',
  'NO_TERM_ENROLLMENT',
  'STUDENT_NOT_IN_TERM_GENERATION',
  'STUDENT_NAME_MISMATCH',
  'STUDENT_IN_OTHER_GENERATION',
  'STUDENT_ID_CONFLICT',
  'TEMPLATE_INVALID',
  'META_MISSING',
  'WORKBOOK_MISMATCH',
]);

function refusalError(refusal: StudentSyncRefusal): HttpException {
  const body = { code: refusal.failureCode, message: refusal.failureMessage };
  if (refusal.failureCode === 'STUDENT_NOT_FOUND') return new NotFoundException(body);
  if (UNPROCESSABLE.has(refusal.failureCode) || refusal.failureCode.startsWith('META_')) {
    return new UnprocessableEntityException(body);
  }
  return new ConflictException(body);
}

/**
 * A sheet that cannot be read, for a caller without `sheets.read`: the same code, but not whom to
 * share the sheet with. A temporary Google failure keeps its fixed "try again" text.
 */
function readError(err: unknown, actor: AuthUser): unknown {
  if (!(err instanceof SheetsAccessError) || err.retryable) return err;
  if (actor.permissions.has('sheets.read')) return err;
  return new SheetsAccessError(
    err.code,
    "This term's sheet cannot be read. Ask a Manager or Coordinator to check it.",
  );
}

const SYNC_IN_PROGRESS = {
  code: 'SYNC_IN_PROGRESS',
  message: 'A sync of this term is already queued or running.',
} as const;

/**
 * "Sync this student" (docs/decisions.md SS1–SS9): a preview of one student's marks and comments
 * of one term from its ACTIVE sheet, then a SOURCE job with the student and the confirmed hash.
 * Names never reach a log or an audit entry.
 */
@Injectable()
export class StudentSyncService {
  private readonly logger = new Logger(StudentSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(SHEETS_READER) private readonly reader: SheetsReader,
    private readonly guard: AcademicGuardService,
    private readonly limiter: RateLimiter,
    private readonly queue: SyncQueueService,
    private readonly audit: AuditService,
  ) {}

  /** The student, the term and its ACTIVE sheet, with the checks every step repeats. */
  private async target(studentId: string, termId: string) {
    const db = this.prisma.client;
    const student = await db.student.findUnique({
      where: { id: studentId },
      select: { id: true, studentCode: true, generationId: true },
    });
    if (!student) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Student not found' });
    const term = await db.term.findUnique({
      where: { id: termId },
      select: { id: true, number: true, generationId: true },
    });
    if (!term) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Term not found' });
    if (term.generationId !== student.generationId) {
      throw new UnprocessableEntityException({
        code: 'STUDENT_NOT_IN_TERM_GENERATION',
        message: 'This term is not of the student’s generation.',
      });
    }
    await this.guard.assertGenerationEditable(student.generationId);
    const source = await db.googleSheetSource.findFirst({
      where: { termId, status: 'ACTIVE' },
      select: { id: true, termId: true },
    });
    if (!source) {
      throw new UnprocessableEntityException({
        code: 'NO_ACTIVE_SHEET',
        message: `Term ${term.number} has no active sheet.`,
      });
    }
    const pending = await db.googleSheetSource.findMany({
      where: { termId, status: 'PENDING' },
      select: { id: true, termId: true, spreadsheetId: true, status: true },
    });
    for (const p of pending) {
      if (await replacedSource(db, p)) {
        throw new ConflictException({
          code: 'REPLACEMENT_PENDING',
          message: 'A replacement sheet of this term is waiting. Finish or remove it first.',
        });
      }
    }
    const busy = await db.syncJob.findFirst({
      where: { scope: 'SOURCE', termId, finishedAt: null },
      select: { id: true },
    });
    if (busy) throw new ConflictException({ ...SYNC_IN_PROGRESS, jobId: busy.id });
    const enrolled = await db.studentTerm.count({ where: { studentId, termId } });
    if (enrolled === 0) {
      throw new UnprocessableEntityException({
        code: 'NO_TERM_ENROLLMENT',
        message: `${student.studentCode} has no Term ${term.number} enrollment. Run a full term sync.`,
      });
    }
    return { student, term, source };
  }

  async preview(studentId: string, termId: string, actor: AuthUser): Promise<StudentSyncPreview> {
    const limit = await this.limiter.hit('student-sync-preview', actor.userId, PREVIEW_LIMIT);
    if (!limit.allowed) throw new RateLimitedException(limit.retryAfterSeconds);
    const { source } = await this.target(studentId, termId);
    return this.runPreview(source.id, studentId, actor);
  }

  private async runPreview(
    sourceId: string,
    studentId: string,
    actor: AuthUser,
  ): Promise<StudentSyncPreview> {
    let result: Awaited<ReturnType<typeof previewStudentSync>>;
    try {
      result = await previewStudentSync(this.prisma.client, this.reader, {
        sourceId,
        studentId,
        requestedById: actor.userId,
      });
    } catch (err) {
      throw toHttpError(readError(err, actor));
    }
    if (!result.ok) throw refusalError(result.refusal);
    return result.preview;
  }

  async start(
    studentId: string,
    termId: string,
    changeHash: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<{ jobId: string }> {
    const limit = await this.limiter.hit('sync:request', actor.userId, SYNC_REQUEST_LIMIT);
    if (!limit.allowed) throw new RateLimitedException(limit.retryAfterSeconds);
    const { student, term, source } = await this.target(studentId, termId);
    // The same preview again (rolled back): nothing to change, or another change list, is refused
    // before a job exists. The worker checks the hash once more under its own transaction.
    const current = await this.runPreview(source.id, studentId, actor);
    if (current.changes.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_SYNC',
        message: 'Nothing to change: the sheet matches.',
      });
    }
    if (current.changeHash !== changeHash) {
      throw new ConflictException({
        code: 'STUDENT_SHEET_CHANGED',
        message: 'The sheet changed since the preview. Nothing was changed. Run the preview again.',
      });
    }
    let jobId: string;
    try {
      const job = await this.prisma.client.syncJob.create({
        data: {
          scope: 'SOURCE',
          sourceId: source.id,
          termId: source.termId,
          requestedById: actor.userId,
          studentId: student.id,
          studentChangeHash: changeHash,
        },
        select: { id: true },
      });
      jobId = job.id;
    } catch (err) {
      // One unfinished SOURCE job per sheet and per term (unique indexes).
      if (isUniqueViolation(err)) throw new ConflictException(SYNC_IN_PROGRESS);
      throw err;
    }
    await this.audit.record({
      action: 'sync.requested',
      actorUserId: actor.userId,
      entityType: 'sync_job',
      entityId: jobId,
      metadata: {
        scope: 'SOURCE',
        sourceId: source.id,
        generationId: null,
        termNumber: term.number,
        retryOfId: null,
        releaseAfterSync: false,
        student: true,
        studentId: student.id,
        studentCode: student.studentCode,
      },
      context: meta,
    });
    try {
      await this.queue.enqueue(jobId);
    } catch (err) {
      this.logger.error(
        `Failed to enqueue student sync job ${jobId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      await failJob(
        this.prisma.client,
        jobId,
        'ENQUEUE_FAILED',
        'The job queue is unavailable. Try again later.',
      );
      throw new ServiceUnavailableException({
        code: 'QUEUE_UNAVAILABLE',
        message: 'The job queue is unavailable. Try again later.',
      });
    }
    return { jobId };
  }
}
