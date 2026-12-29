import {
  BadGatewayException,
  ConflictException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Prisma, TranscriptExport } from '@ssrs/database';
import {
  transcriptSkipReason,
  transcriptToday,
  transcriptWarnings,
  type GenerationTranscriptCheck,
  type StudentTranscriptCheck,
  type StudyStatus,
  type TranscriptCategory,
  type TranscriptExportView,
  type TranscriptFormat,
  type TranscriptSettingsView,
  type TranscriptSkipReason,
  type TranscriptSubjectView,
} from '@ssrs/shared';
import {
  DEFAULT_PLACE,
  PdfBusyError,
  PdfConversionError,
  PdfUnavailableError,
  SignatureInvalidError,
  TRANSCRIPT_SETTINGS_ID,
  TRANSCRIPT_STUDENT_SELECT,
  loadGenerationContext,
  loadGenerationOfferings,
  loadSettings,
  loadStudentCourses,
  normalizeSignature,
  renderStudentTranscript,
  type PdfConverter,
  type RenderedTranscript,
  type TranscriptDb,
} from '@ssrs/transcript';
import { AcademicGuardService } from '../academic/academic-guard.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { parseDateOnly } from '../common/dates.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import { TranscriptQueueService } from './transcript-queue.service.js';
import type {
  ExportTranscriptDto,
  StudyStatusDto,
  UpdateOfferingTranscriptDto,
  UpdateTranscriptSettingsDto,
} from './transcripts.dto.js';

export const PDF_CONVERTER = Symbol('PDF_CONVERTER');

type Tx = Prisma.TransactionClient;

const notFound = (what: string) =>
  new NotFoundException({ code: 'NOT_FOUND', message: `${what} not found` });

function categoryOf(value: string | null): TranscriptCategory | null {
  return value === 'IT_TRAINING' || value === 'GENERAL_TRAINING' || value === 'NONE' ? value : null;
}

export function toExportView(row: TranscriptExport): TranscriptExportView {
  return {
    id: row.id,
    generationId: row.generationId,
    format: row.format,
    issueDate: row.issueDate.toISOString().slice(0, 10),
    status: row.status,
    progressCurrent: row.progressCurrent,
    progressTotal: row.progressTotal,
    exported: row.exported,
    skipped: row.skippedCount,
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
    queuedAt: row.queuedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    zipSize: row.zipSize,
  };
}

/** Every column but the ZIP bytes. */
const EXPORT_COLUMNS = {
  id: true,
  generationId: true,
  format: true,
  issueDate: true,
  status: true,
  progressCurrent: true,
  progressTotal: true,
  exported: true,
  skippedCount: true,
  skipped: true,
  zipSize: true,
  failureCode: true,
  failureMessage: true,
  requestedBy: true,
  attempts: true,
  queuedAt: true,
  startedAt: true,
  heartbeatAt: true,
  finishedAt: true,
  expiresAt: true,
} as const;

/** Transcript export (docs/plan-transcript-export.md §6). Staff with `transcripts.*` only (controller). */
@Injectable()
export class TranscriptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly guard: AcademicGuardService,
    private readonly queue: TranscriptQueueService,
    @Inject(PDF_CONVERTER) private readonly converter: PdfConverter,
  ) {}

  private get db(): TranscriptDb {
    return this.prisma.client as unknown as TranscriptDb;
  }

  // ---- Settings and signature -------------------------------------------------------------

  async getSettings(): Promise<TranscriptSettingsView> {
    const row = await this.prisma.client.transcriptSettings.findUnique({
      where: { id: TRANSCRIPT_SETTINGS_ID },
      select: {
        signerName: true,
        signerTitle: true,
        place: true,
        signatureWidth: true,
        signatureHeight: true,
        updatedAt: true,
      },
    });
    return {
      signerName: row?.signerName ?? null,
      signerTitle: row?.signerTitle ?? null,
      place: row?.place ?? DEFAULT_PLACE,
      hasSignature: row?.signatureWidth != null,
      signatureWidth: row?.signatureWidth ?? null,
      signatureHeight: row?.signatureHeight ?? null,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }

  async updateSettings(
    dto: UpdateTranscriptSettingsDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<TranscriptSettingsView> {
    const data: Prisma.TranscriptSettingsUpdateInput = {};
    if (dto.signerName !== undefined) data.signerName = dto.signerName || null;
    if (dto.signerTitle !== undefined) data.signerTitle = dto.signerTitle || null;
    if (dto.place !== undefined) data.place = dto.place;
    const fields = Object.keys(data);
    if (fields.length) {
      await this.prisma.client.$transaction(async (tx) => {
        await this.upsertSettings(tx, { ...data, updatedBy: actor.userId });
        await this.audit.record(
          {
            action: 'transcript.settings_changed',
            actorUserId: actor.userId,
            entityType: 'transcript_settings',
            entityId: String(TRANSCRIPT_SETTINGS_ID),
            metadata: { fields },
            context: meta,
          },
          tx,
        );
      });
    }
    return this.getSettings();
  }

  private async upsertSettings(
    tx: Tx,
    data: Prisma.TranscriptSettingsUpdateInput & { updatedBy: string },
  ): Promise<void> {
    await tx.transcriptSettings.upsert({
      where: { id: TRANSCRIPT_SETTINGS_ID },
      create: { ...(data as Prisma.TranscriptSettingsCreateInput), id: TRANSCRIPT_SETTINGS_ID },
      update: data,
    });
  }

  async setSignature(
    bytes: Uint8Array | undefined,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<TranscriptSettingsView> {
    let image;
    try {
      if (!bytes) throw new SignatureInvalidError('no file');
      image = normalizeSignature(bytes);
    } catch (error) {
      if (error instanceof SignatureInvalidError) {
        throw new UnprocessableEntityException({
          code: 'SIGNATURE_INVALID',
          message: 'The signature must be a PNG or JPEG of at most 1 MB and 3000 × 3000 pixels',
        });
      }
      throw error;
    }
    await this.prisma.client.$transaction(async (tx) => {
      await this.upsertSettings(tx, {
        signature: new Uint8Array(image.png),
        signatureSha256: image.sha256,
        signatureWidth: image.width,
        signatureHeight: image.height,
        updatedBy: actor.userId,
      });
      await this.audit.record(
        {
          action: 'transcript.signature_set',
          actorUserId: actor.userId,
          entityType: 'transcript_settings',
          entityId: String(TRANSCRIPT_SETTINGS_ID),
          metadata: {
            size: image.png.length,
            width: image.width,
            height: image.height,
            sha256Prefix: image.sha256.slice(0, 12),
          },
          context: meta,
        },
        tx,
      );
    });
    return this.getSettings();
  }

  async getSignature(): Promise<Buffer> {
    const row = await this.prisma.client.transcriptSettings.findUnique({
      where: { id: TRANSCRIPT_SETTINGS_ID },
      select: { signature: true },
    });
    if (!row?.signature) throw notFound('Signature');
    return Buffer.from(row.signature);
  }

  async removeSignature(actor: AuthUser, meta: RequestMeta): Promise<TranscriptSettingsView> {
    await this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.transcriptSettings.updateMany({
        where: { id: TRANSCRIPT_SETTINGS_ID, signature: { not: null } },
        data: {
          signature: null,
          signatureSha256: null,
          signatureWidth: null,
          signatureHeight: null,
          updatedBy: actor.userId,
        },
      });
      if (updated.count === 0) throw notFound('Signature');
      await this.audit.record(
        {
          action: 'transcript.signature_removed',
          actorUserId: actor.userId,
          entityType: 'transcript_settings',
          entityId: String(TRANSCRIPT_SETTINGS_ID),
          metadata: {},
          context: meta,
        },
        tx,
      );
    });
    return this.getSettings();
  }

  // ---- Subjects: official title, credits, category ----------------------------------------

  /** The same course in the same term number of the previous generation (latest start before). */
  private async previousOfferings(termId: string) {
    const term = await this.prisma.client.term.findUnique({
      where: { id: termId },
      select: {
        id: true,
        number: true,
        generationId: true,
        generation: { select: { startDate: true } },
      },
    });
    if (!term) throw notFound('Term');
    const previous = await this.prisma.client.generation.findFirst({
      where: { startDate: { lt: term.generation.startDate } },
      orderBy: [{ startDate: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    const rows = previous
      ? await this.prisma.client.courseOffering.findMany({
          where: { generationId: previous.id, term: { number: term.number } },
          select: {
            courseId: true,
            transcriptTitle: true,
            transcriptCategory: true,
            credits: true,
            creditsConfirmedAt: true,
          },
        })
      : [];
    return { term, byCourse: new Map(rows.map((r) => [r.courseId, r])) };
  }

  async termSubjects(termId: string): Promise<TranscriptSubjectView[]> {
    const { byCourse } = await this.previousOfferings(termId);
    const offerings = await this.prisma.client.courseOffering.findMany({
      where: { termId, status: 'ACTIVE' },
      select: {
        id: true,
        courseId: true,
        title: true,
        credits: true,
        creditsConfirmedAt: true,
        transcriptTitle: true,
        transcriptCategory: true,
        course: { select: { code: true } },
      },
      orderBy: [{ title: 'asc' }, { id: 'asc' }],
    });
    return offerings.map((o) => {
      const prev = byCourse.get(o.courseId);
      const suggestion =
        prev && (prev.transcriptTitle || prev.transcriptCategory || prev.creditsConfirmedAt)
          ? {
              transcriptTitle: prev.transcriptTitle,
              credits: prev.creditsConfirmedAt ? prev.credits.toFixed(1) : null,
              category: categoryOf(prev.transcriptCategory),
            }
          : null;
      return {
        offeringId: o.id,
        courseCode: o.course.code,
        sheetTitle: o.title,
        transcriptTitle: o.transcriptTitle,
        credits: o.credits.toFixed(1),
        creditsConfirmed: o.creditsConfirmedAt !== null,
        category: categoryOf(o.transcriptCategory),
        suggestion,
      };
    });
  }

  /** Fills blanks only, never overwrites. */
  async copyPrevious(termId: string, actor: AuthUser, meta: RequestMeta) {
    const { term, byCourse } = await this.previousOfferings(termId);
    const counts = { offerings: 0, titles: 0, credits: 0, categories: 0 };
    await this.prisma.client.$transaction(async (tx) => {
      const offerings = await tx.courseOffering.findMany({
        where: { termId, status: 'ACTIVE' },
        select: {
          id: true,
          courseId: true,
          transcriptTitle: true,
          transcriptCategory: true,
          creditsConfirmedAt: true,
        },
      });
      const now = new Date();
      for (const o of offerings) {
        const prev = byCourse.get(o.courseId);
        if (!prev) continue;
        const data: Prisma.CourseOfferingUpdateInput = {};
        if (!o.transcriptTitle && prev.transcriptTitle) {
          data.transcriptTitle = prev.transcriptTitle;
          counts.titles++;
        }
        if (!o.transcriptCategory && prev.transcriptCategory) {
          data.transcriptCategory = prev.transcriptCategory;
          counts.categories++;
        }
        if (!o.creditsConfirmedAt && prev.creditsConfirmedAt) {
          data.credits = prev.credits;
          data.creditsConfirmedAt = now;
          counts.credits++;
        }
        if (Object.keys(data).length === 0) continue;
        counts.offerings++;
        await tx.courseOffering.update({ where: { id: o.id }, data });
      }
      // Students see credits; their cached results must refresh.
      if (counts.credits) await this.guard.bumpCacheVersion(term.generationId, tx);
      await this.audit.record(
        {
          action: 'transcript.copy_previous',
          actorUserId: actor.userId,
          entityType: 'term',
          entityId: termId,
          metadata: { termId, ...counts },
          context: meta,
        },
        tx,
      );
    });
    return counts;
  }

  async updateOfferingTranscript(
    offeringId: string,
    dto: UpdateOfferingTranscriptDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<TranscriptSubjectView> {
    const offering = await this.prisma.client.courseOffering.findUnique({
      where: { id: offeringId },
      select: { id: true, termId: true, generationId: true },
    });
    if (!offering) throw notFound('Subject');
    const data: Prisma.CourseOfferingUpdateInput = {};
    if (dto.transcriptTitle !== undefined) data.transcriptTitle = dto.transcriptTitle || null;
    if (dto.category !== undefined) data.transcriptCategory = dto.category;
    if (dto.credits !== undefined) {
      data.credits = dto.credits;
      data.creditsConfirmedAt = new Date();
    }
    const fields = Object.keys(data).filter((f) => f !== 'creditsConfirmedAt');
    if (fields.length) {
      await this.prisma.client.$transaction(async (tx) => {
        await tx.courseOffering.update({ where: { id: offeringId }, data });
        if (dto.credits !== undefined) await this.guard.bumpCacheVersion(offering.generationId, tx);
        await this.audit.record(
          {
            action: 'offering.transcript_changed',
            actorUserId: actor.userId,
            entityType: 'course_offering',
            entityId: offeringId,
            metadata: { offeringId, fields },
            context: meta,
          },
          tx,
        );
      });
    }
    const view = (await this.termSubjects(offering.termId)).find(
      (s) => s.offeringId === offeringId,
    );
    if (!view) throw notFound('Subject');
    return view;
  }

  // ---- Student status ---------------------------------------------------------------------

  async setStudyStatus(studentId: string, dto: StudyStatusDto, actor: AuthUser, meta: RequestMeta) {
    const student = await this.prisma.client.student.findUnique({
      where: { id: studentId },
      select: { id: true, studyStatus: true },
    });
    if (!student) throw notFound('Student');
    const active = dto.status === 'ACTIVE';
    if (!active && (!dto.date || !dto.reason)) {
      throw new UnprocessableEntityException({
        code: 'VALIDATION_FAILED',
        message: 'A date and a reason are required unless the status is ACTIVE',
      });
    }
    const date = active || !dto.date ? null : parseDateOnly(dto.date);
    const reason = active ? null : (dto.reason ?? null);
    const updated = await this.prisma.client.$transaction(async (tx) => {
      const row = await tx.student.update({
        where: { id: studentId },
        data: { studyStatus: dto.status, studyStatusDate: date, studyStatusReason: reason },
        select: { studyStatus: true, studyStatusDate: true, studyStatusReason: true },
      });
      // Never the reason text in the audit entry.
      await this.audit.record(
        {
          action: 'student.study_status_changed',
          actorUserId: actor.userId,
          entityType: 'student',
          entityId: studentId,
          metadata: {
            studentId,
            from: student.studyStatus,
            to: dto.status,
            date: date ? date.toISOString().slice(0, 10) : null,
          },
          context: meta,
        },
        tx,
      );
      return row;
    });
    return {
      studyStatus: updated.studyStatus as StudyStatus,
      studyStatusDate: updated.studyStatusDate?.toISOString().slice(0, 10) ?? null,
      studyStatusReason: updated.studyStatusReason,
    };
  }

  // ---- Checks and exports -----------------------------------------------------------------

  private async studentAndContext(studentId: string) {
    const student = await this.prisma.client.student.findUnique({
      where: { id: studentId },
      select: TRANSCRIPT_STUDENT_SELECT,
    });
    if (!student) throw notFound('Student');
    const ctx = await loadGenerationContext(this.db, student.generationId);
    if (!ctx) throw notFound('Generation');
    return { student, ctx };
  }

  async studentCheck(studentId: string): Promise<StudentTranscriptCheck> {
    const { student, ctx } = await this.studentAndContext(studentId);
    const [{ settings }, courses, pdfAvailable] = await Promise.all([
      loadSettings(this.db, false),
      loadStudentCourses(this.db, student.id),
      this.converter.available(),
    ]);
    const skipReason = transcriptSkipReason(student);
    return {
      exportable: skipReason === null,
      skipReason,
      warnings: transcriptWarnings(ctx.generation, ctx.bands, settings, courses),
      pdfAvailable,
    };
  }

  private async assertPdf(format: TranscriptFormat): Promise<void> {
    if (format === 'PDF' && !(await this.converter.available())) throw pdfUnavailable();
  }

  async exportStudent(
    studentId: string,
    dto: ExportTranscriptDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<RenderedTranscript> {
    const { student, ctx } = await this.studentAndContext(studentId);
    const skipReason = transcriptSkipReason(student);
    if (skipReason === 'NAME_NOT_SPLIT') {
      throw new ConflictException({
        code: 'NAME_NOT_SPLIT',
        message: 'The first and last name must both be set before a transcript can be exported',
      });
    }
    if (skipReason) {
      throw new ConflictException({
        code: 'STUDENT_NOT_EXPORTABLE',
        message: 'Only ACTIVE students get a transcript',
        status: student.studyStatus,
      });
    }
    await this.assertPdf(dto.format);
    const loaded = await loadSettings(this.db);
    let file: RenderedTranscript;
    try {
      file = await renderStudentTranscript(this.db, student, ctx, loaded, {
        format: dto.format,
        issueDate: dto.issueDate ?? transcriptToday(),
        converter: this.converter,
      });
    } catch (error) {
      if (error instanceof PdfUnavailableError) throw pdfUnavailable();
      if (error instanceof PdfBusyError) {
        throw new ServiceUnavailableException({
          code: 'PDF_BUSY',
          message: 'Other PDF conversions are running; try again in a minute',
        });
      }
      if (error instanceof PdfConversionError) {
        throw new BadGatewayException({
          code: 'PDF_CONVERSION_FAILED',
          message: 'The PDF conversion failed; try again or export Word',
        });
      }
      throw error;
    }
    await this.audit.record({
      action: 'transcript.exported',
      actorUserId: actor.userId,
      entityType: 'student',
      entityId: studentId,
      metadata: { studentId, format: dto.format, count: 1, skipped: 0 },
      context: meta,
    });
    return file;
  }

  async generationCheck(generationId: string): Promise<GenerationTranscriptCheck> {
    const ctx = await loadGenerationContext(this.db, generationId);
    if (!ctx) throw notFound('Generation');
    const [students, { settings }, offerings, pdfAvailable, running] = await Promise.all([
      this.prisma.client.student.findMany({
        where: { generationId },
        select: TRANSCRIPT_STUDENT_SELECT,
      }),
      loadSettings(this.db, false),
      loadGenerationOfferings(this.db, generationId),
      this.converter.available(),
      this.prisma.client.transcriptExport.findFirst({
        where: { generationId, status: { in: ['QUEUED', 'RUNNING'] } },
        select: EXPORT_COLUMNS,
      }),
    ]);
    const skipped = new Map<TranscriptSkipReason, number>();
    for (const s of students) {
      const reason = transcriptSkipReason(s);
      if (reason) skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    }
    const skippedTotal = [...skipped.values()].reduce((a, b) => a + b, 0);
    return {
      students: students.length,
      exportable: students.length - skippedTotal,
      skipped: [...skipped].map(([reason, count]) => ({ reason, count })),
      warnings: transcriptWarnings(ctx.generation, ctx.bands, settings, offerings),
      pdfAvailable,
      running: running ? toExportView({ ...running, zip: null }) : null,
    };
  }

  async startGenerationExport(
    generationId: string,
    dto: ExportTranscriptDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<{ id: string }> {
    const generation = await this.prisma.client.generation.findUnique({
      where: { id: generationId },
      select: { id: true },
    });
    if (!generation) throw notFound('Generation');
    await this.assertPdf(dto.format);
    const total = await this.prisma.client.student.count({ where: { generationId } });
    let id: string;
    try {
      id = await this.prisma.client.$transaction(async (tx) => {
        const row = await tx.transcriptExport.create({
          data: {
            generationId,
            format: dto.format,
            issueDate: parseDateOnly(dto.issueDate ?? transcriptToday()),
            progressTotal: total,
            requestedBy: actor.userId,
          },
          select: { id: true },
        });
        await this.audit.record(
          {
            action: 'transcript.export_queued',
            actorUserId: actor.userId,
            entityType: 'generation',
            entityId: generationId,
            metadata: { generationId, exportId: row.id, format: dto.format, students: total },
            context: meta,
          },
          tx,
        );
        return row.id;
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') {
        throw new ConflictException({
          code: 'EXPORT_RUNNING',
          message: 'An export of this generation is already queued or running',
        });
      }
      throw error;
    }
    await this.queue.enqueueQuietly(id);
    return { id };
  }

  async exportView(id: string): Promise<TranscriptExportView> {
    const row = await this.prisma.client.transcriptExport.findUnique({
      where: { id },
      select: EXPORT_COLUMNS,
    });
    if (!row) throw notFound('Export');
    return toExportView({ ...row, zip: null });
  }

  async download(
    id: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<{ fileName: string; bytes: Buffer }> {
    const row = await this.prisma.client.transcriptExport.findUnique({
      where: { id },
      select: {
        id: true,
        generationId: true,
        status: true,
        expiresAt: true,
        issueDate: true,
        format: true,
        zip: true,
        generation: { select: { code: true } },
      },
    });
    if (!row) throw notFound('Export');
    const expired =
      row.status === 'EXPIRED' ||
      (row.status === 'SUCCEEDED' && (!row.expiresAt || row.expiresAt <= new Date()));
    if (expired) {
      throw new GoneException({
        code: 'EXPORT_EXPIRED',
        message: 'This export has expired; start a new one',
      });
    }
    if (row.status !== 'SUCCEEDED' || !row.zip) {
      throw new ConflictException({
        code: 'EXPORT_NOT_READY',
        message: 'This export is not ready',
      });
    }
    await this.audit.record({
      action: 'transcript.export_downloaded',
      actorUserId: actor.userId,
      entityType: 'transcript_export',
      entityId: id,
      metadata: { exportId: id, generationId: row.generationId, size: row.zip.length },
      context: meta,
    });
    const day = row.issueDate.toISOString().slice(0, 10);
    return {
      fileName: `transcripts_${row.generation.code}_${row.format.toLowerCase()}_${day}.zip`,
      bytes: Buffer.from(row.zip),
    };
  }
}

function pdfUnavailable() {
  return new ServiceUnavailableException({
    code: 'PDF_UNAVAILABLE',
    message: 'PDF export is not available on this server; export Word instead',
  });
}
