import type { PrismaClient } from '@ssrs/database';
import {
  buildTranscript,
  computeCourseResult,
  isIsoDate,
  isoDateOf,
  isUsableGradeScale,
  transcriptFileName,
  transcriptSkipReason,
  transcriptWarnings,
  type GradeBandInput,
  type StudyStatus,
  type TranscriptCategory,
  type TranscriptCourseInput,
  type TranscriptFormat,
  type TranscriptGenerationInput,
  type TranscriptOfferingInput,
  type TranscriptSettingsInput,
  type TranscriptSkipReason,
  type TranscriptWarning,
} from '@ssrs/shared';
import { renderTranscriptDocx, type SignatureImage } from './render-docx.js';
import type { PdfConverter } from './to-pdf.js';

/** The Prisma delegates the loaders read (the API's and the worker's clients both fit). */
export type TranscriptDb = Pick<
  PrismaClient,
  | 'student'
  | 'generation'
  | 'enrollment'
  | 'assessmentScore'
  | 'transcriptSettings'
  | 'courseOffering'
>;

export const TRANSCRIPT_SETTINGS_ID = 1;
export const DEFAULT_PLACE = 'Phnom Penh';

export interface LoadedSettings {
  settings: TranscriptSettingsInput;
  signature: SignatureImage | null;
}

export async function loadSettings(
  db: TranscriptDb,
  withSignature = true,
): Promise<LoadedSettings> {
  const row = await db.transcriptSettings.findUnique({
    where: { id: TRANSCRIPT_SETTINGS_ID },
    select: {
      signerName: true,
      signerTitle: true,
      place: true,
      signatureWidth: true,
      signatureHeight: true,
      signature: withSignature,
    },
  });
  const width = row?.signatureWidth ?? null;
  const height = row?.signatureHeight ?? null;
  const hasSignature = width !== null && height !== null;
  return {
    settings: {
      signerName: row?.signerName ?? null,
      signerTitle: row?.signerTitle ?? null,
      place: row?.place ?? DEFAULT_PLACE,
      hasSignature,
    },
    signature:
      width !== null && height !== null && row?.signature
        ? { png: row.signature, width, height }
        : null,
  };
}

export interface GenerationContext {
  id: string;
  generation: TranscriptGenerationInput;
  /** Confirmed and usable; null = no grades (GRADE_SCALE_UNCONFIRMED). */
  bands: GradeBandInput[] | null;
}

export async function loadGenerationContext(
  db: TranscriptDb,
  generationId: string,
): Promise<GenerationContext | null> {
  const g = await db.generation.findUnique({
    where: { id: generationId },
    select: {
      id: true,
      code: true,
      startDate: true,
      endDate: true,
      batchNumber: true,
      gradeScale: {
        select: { confirmed: true, bands: { select: { letter: true, minTotal: true } } },
      },
    },
  });
  if (!g) return null;
  const scale = g.gradeScale;
  const bands = scale?.confirmed && isUsableGradeScale(scale.bands) ? scale.bands : null;
  return {
    id: g.id,
    generation: {
      code: g.code,
      startDate: isoDateOf(g.startDate),
      endDate: g.endDate ? isoDateOf(g.endDate) : null,
      batchNumber: g.batchNumber,
    },
    bands,
  };
}

function categoryOf(value: string | null): TranscriptCategory | null {
  return value === 'IT_TRAINING' || value === 'GENERAL_TRAINING' || value === 'NONE' ? value : null;
}

/** Every ACTIVE offering of a generation, for the generation-level warnings. */
export async function loadGenerationOfferings(
  db: TranscriptDb,
  generationId: string,
): Promise<TranscriptOfferingInput[]> {
  const rows = await db.courseOffering.findMany({
    where: { generationId, status: 'ACTIVE' },
    select: {
      id: true,
      title: true,
      transcriptTitle: true,
      transcriptCategory: true,
      creditsConfirmedAt: true,
      term: { select: { number: true } },
    },
  });
  return rows.map((o) => ({
    offeringId: o.id,
    termNumber: o.term.number,
    sheetTitle: o.title,
    transcriptTitle: o.transcriptTitle,
    creditsConfirmed: o.creditsConfirmedAt !== null,
    category: categoryOf(o.transcriptCategory),
  }));
}

/**
 * The student's listed courses: ENROLLED enrollments in ACTIVE offerings (archived offerings and
 * program-switch withdrawals are not listed), scored with the same shared computeCourseResult
 * as the results views (PUBLISHED scheme; CLEARED marks are not entered).
 */
export async function loadStudentCourses(
  db: TranscriptDb,
  studentId: string,
): Promise<TranscriptCourseInput[]> {
  const enrollments = await db.enrollment.findMany({
    where: { studentId, status: 'ENROLLED', offering: { status: 'ACTIVE' } },
    select: {
      id: true,
      offering: {
        select: {
          id: true,
          title: true,
          credits: true,
          visibility: true,
          transcriptTitle: true,
          transcriptCategory: true,
          creditsConfirmedAt: true,
          term: { select: { number: true } },
          schemes: {
            where: { status: 'PUBLISHED' },
            select: { items: { select: { criterionId: true, maxMark: true, weight: true } } },
          },
        },
      },
    },
  });
  if (enrollments.length === 0) return [];
  const scores = await db.assessmentScore.findMany({
    where: { enrollmentId: { in: enrollments.map((e) => e.id) }, status: { not: 'CLEARED' } },
    select: { enrollmentId: true, criterionId: true, status: true, mark: true },
  });
  const byEnrollment = new Map<string, typeof scores>();
  for (const s of scores) {
    const list = byEnrollment.get(s.enrollmentId) ?? [];
    list.push(s);
    byEnrollment.set(s.enrollmentId, list);
  }
  return enrollments.map(({ id, offering }) => {
    const scheme = offering.schemes[0] ?? null;
    const result = computeCourseResult(
      scheme?.items ?? null,
      (byEnrollment.get(id) ?? []).map((s) => ({
        criterionId: s.criterionId,
        status: s.status as 'RECORDED' | 'ABSENT',
        mark: s.mark,
      })),
    );
    return {
      offeringId: offering.id,
      termNumber: offering.term.number,
      sheetTitle: offering.title,
      transcriptTitle: offering.transcriptTitle,
      credits: offering.credits,
      creditsConfirmed: offering.creditsConfirmedAt !== null,
      category: categoryOf(offering.transcriptCategory),
      visible: offering.visibility === 'VISIBLE',
      status: result.status,
      finalScoreExact: result.status === 'COMPLETE' ? result.finalScoreExact : null,
    };
  });
}

export interface TranscriptStudent {
  id: string;
  studentCode: string;
  generationId: string;
  firstName: string | null;
  lastName: string | null;
  studyStatus: StudyStatus;
}

export const TRANSCRIPT_STUDENT_SELECT = {
  id: true,
  studentCode: true,
  generationId: true,
  firstName: true,
  lastName: true,
  studyStatus: true,
} as const;

/** Warnings for one student's transcript (their own courses only) and why they are skipped. */
export function studentCheck(
  student: TranscriptStudent,
  ctx: GenerationContext,
  settings: TranscriptSettingsInput,
  courses: readonly TranscriptCourseInput[],
): { skipReason: TranscriptSkipReason | null; warnings: TranscriptWarning[] } {
  return {
    skipReason: transcriptSkipReason(student),
    warnings: transcriptWarnings(ctx.generation, ctx.bands, settings, courses),
  };
}

export interface RenderedTranscript {
  fileName: string;
  contentType: string;
  bytes: Buffer;
}

export const CONTENT_TYPES: Record<TranscriptFormat, string> = {
  DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  PDF: 'application/pdf',
};

/**
 * Renders one exportable student (callers check `transcriptSkipReason` first). PDF needs a
 * converter; it throws PdfUnavailableError when LibreOffice cannot start.
 */
export async function renderStudentTranscript(
  db: TranscriptDb,
  student: TranscriptStudent,
  ctx: GenerationContext,
  loaded: LoadedSettings,
  options: { format: TranscriptFormat; issueDate: string; converter: PdfConverter | null },
): Promise<RenderedTranscript> {
  if (!isIsoDate(options.issueDate)) throw new Error('issue date must be yyyy-mm-dd');
  const courses = await loadStudentCourses(db, student.id);
  const model = buildTranscript({
    student,
    generation: ctx.generation,
    bands: ctx.bands,
    courses,
    settings: loaded.settings,
    issueDate: options.issueDate,
  });
  const docx = await renderTranscriptDocx(model, { signature: loaded.signature });
  const fileName = transcriptFileName(
    student.studentCode,
    student.lastName ?? '',
    student.firstName ?? '',
    options.format,
  );
  if (options.format === 'DOCX') return { fileName, contentType: CONTENT_TYPES.DOCX, bytes: docx };
  if (!options.converter) throw new Error('PDF requested without a converter');
  return {
    fileName,
    contentType: CONTENT_TYPES.PDF,
    bytes: await options.converter.convert(docx),
  };
}
