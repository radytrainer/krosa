import { GradeDecimal, tryDecimal, type DecimalInput } from '../grading/decimal.js';
import type { CourseStatus } from '../grading/grading.js';
import type { GradeBandInput } from '../grading/letters.js';
import { TRANSCRIPT_CATEGORIES, TRANSCRIPT_TERMS } from './config.js';
import { formatIssueDate } from './format.js';
import { formatCredits, transcriptGrade, transcriptScore } from './score.js';
import type { StudyStatus, TranscriptCategory, TranscriptSkipReason } from './types.js';

/** One listed course: an ENROLLED enrollment in an ACTIVE offering (load.ts selects them). */
export interface TranscriptCourseInput {
  offeringId: string;
  termNumber: number;
  /** offering.title (the sheet's tab title); printed only when there is no official title. */
  sheetTitle: string;
  transcriptTitle: string | null;
  credits: DecimalInput;
  creditsConfirmed: boolean;
  category: TranscriptCategory | null;
  /** offering.visibility = VISIBLE. A hidden course prints credits only. */
  visible: boolean;
  status: CourseStatus;
  /** CourseResult.finalScoreExact (COMPLETE only). */
  finalScoreExact: DecimalInput | null;
}

export interface TranscriptStudentInput {
  studentCode: string;
  firstName: string | null;
  lastName: string | null;
  studyStatus: StudyStatus;
}

export interface TranscriptGenerationInput {
  code: string;
  /** yyyy-mm-dd */
  startDate: string;
  endDate: string | null;
  batchNumber: number | null;
}

export interface TranscriptSettingsInput {
  signerName: string | null;
  signerTitle: string | null;
  place: string;
  hasSignature: boolean;
}

export interface TranscriptInput {
  student: TranscriptStudentInput;
  generation: TranscriptGenerationInput;
  /** The generation's confirmed, usable bands; null = no grades. */
  bands: readonly GradeBandInput[] | null;
  courses: readonly TranscriptCourseInput[];
  settings: TranscriptSettingsInput;
  /** yyyy-mm-dd */
  issueDate: string;
}

export interface TranscriptRow {
  offeringId: string;
  title: string;
  credits: string;
  score: string | null;
  grade: string | null;
}

export interface TranscriptGroup {
  /** null: category not set yet (printed blank, warned). */
  category: TranscriptCategory | null;
  label: string;
  rows: TranscriptRow[];
}

export interface TranscriptTerm {
  number: number;
  groups: TranscriptGroup[];
  /** Sum of the listed rows' credits; null for an empty term. */
  total: string | null;
}

export interface GradeScaleRow {
  range: string;
  letter: string;
}

export interface TranscriptModel {
  firstName: string;
  lastName: string;
  academicPeriod: string;
  batch: string;
  generationYear: string;
  terms: TranscriptTerm[];
  gradeScale: GradeScaleRow[];
  place: string;
  date: string;
  signerName: string;
  signerTitle: string;
}

/** The 4-digit year in a generation code (`GEN2027` → 2027); none or several → null. */
export function generationYearOf(code: string): number | null {
  const years = code.match(/(?<!\d)\d{4}(?!\d)/g);
  return years?.length === 1 ? Number(years[0]) : null;
}

/** `2024 - 2026`; `2024 - ` without an end date. */
export function academicPeriodOf(startDate: string, endDate: string | null): string {
  return `${startDate.slice(0, 4)} - ${endDate ? endDate.slice(0, 4) : ''}`;
}

/** Why a student gets no transcript, or null. A DISABLED account alone skips nobody. */
export function transcriptSkipReason(student: TranscriptStudentInput): TranscriptSkipReason | null {
  if (student.studyStatus === 'WITHDRAWN') return 'WITHDRAWN';
  if (student.studyStatus === 'DROPPED_OUT') return 'DROPPED_OUT';
  if (!student.firstName?.trim() || !student.lastName?.trim()) return 'NAME_NOT_SPLIT';
  return null;
}

/**
 * The grade-scale table, highest band first: `100 - 85`, `85 - 80`, …, `< 50` for the lowest
 * band (the one starting at 0).
 */
export function gradeScaleRows(bands: readonly GradeBandInput[] | null): GradeScaleRow[] {
  if (!bands || bands.length === 0) return [];
  const ordered = bands
    .map((b) => ({ letter: b.letter.trim(), min: new GradeDecimal(b.minTotal.toString().trim()) }))
    .toSorted((a, b) => b.min.comparedTo(a.min));
  return ordered.map((band, i) => {
    const isLast = i === ordered.length - 1;
    if (isLast && ordered.length > 1) {
      return { range: `< ${ordered[i - 1]?.min.toString() ?? ''}`, letter: band.letter };
    }
    const upper = i === 0 ? '100' : (ordered[i - 1]?.min.toString() ?? '100');
    return { range: `${upper} - ${band.min.toString()}`, letter: band.letter };
  });
}

const CATEGORY_ORDER = new Map<TranscriptCategory | null, number>(
  TRANSCRIPT_CATEGORIES.map((c, i) => [c.code, i]),
);
const CATEGORY_LABEL = new Map<TranscriptCategory | null, string>(
  TRANSCRIPT_CATEGORIES.map((c) => [c.code, c.label]),
);

function orderOf(category: TranscriptCategory | null): number {
  return CATEGORY_ORDER.get(category) ?? TRANSCRIPT_CATEGORIES.length;
}

/** The printed course title: the official title, else the sheet title (TITLE_MISSING warns). */
export function printedTitle(
  course: Pick<TranscriptCourseInput, 'transcriptTitle' | 'sheetTitle'>,
) {
  return course.transcriptTitle?.trim() || course.sheetTitle.trim();
}

function rowOf(
  course: TranscriptCourseInput,
  bands: readonly GradeBandInput[] | null,
): TranscriptRow {
  const scored = course.visible && course.status === 'COMPLETE' && course.finalScoreExact !== null;
  return {
    offeringId: course.offeringId,
    title: printedTitle(course),
    credits: formatCredits(course.credits),
    score: scored ? transcriptScore(course.finalScoreExact) : null,
    grade: scored ? transcriptGrade(bands, course.finalScoreExact) : null,
  };
}

function buildTerm(
  number: number,
  courses: readonly TranscriptCourseInput[],
  bands: readonly GradeBandInput[] | null,
): TranscriptTerm {
  const sorted = courses.toSorted((a, b) => {
    const byCategory = orderOf(a.category) - orderOf(b.category);
    if (byCategory) return byCategory;
    const ta = printedTitle(a).toLowerCase();
    const tb = printedTitle(b).toLowerCase();
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.offeringId < b.offeringId ? -1 : a.offeringId > b.offeringId ? 1 : 0;
  });
  const groups: TranscriptGroup[] = [];
  let total = new GradeDecimal(0);
  for (const course of sorted) {
    let group = groups.at(-1);
    if (!group || group.category !== course.category) {
      group = {
        category: course.category,
        label: CATEGORY_LABEL.get(course.category) ?? '',
        rows: [],
      };
      groups.push(group);
    }
    group.rows.push(rowOf(course, bands));
    total = total.plus(tryDecimal(course.credits) ?? 0);
  }
  return { number, groups, total: sorted.length ? formatCredits(total) : null };
}

/** The whole transcript: all 5 terms in order, header fields, grade table and signer block. */
export function buildTranscript(input: TranscriptInput): TranscriptModel {
  const { student, generation, settings } = input;
  const byTerm = new Map<number, TranscriptCourseInput[]>();
  for (const course of input.courses) {
    const list = byTerm.get(course.termNumber) ?? [];
    list.push(course);
    byTerm.set(course.termNumber, list);
  }
  const year = generationYearOf(generation.code);
  return {
    firstName: (student.firstName ?? '').trim().toUpperCase(),
    lastName: (student.lastName ?? '').trim().toUpperCase(),
    academicPeriod: academicPeriodOf(generation.startDate, generation.endDate),
    batch: generation.batchNumber === null ? '' : String(generation.batchNumber),
    generationYear: year === null ? '' : String(year),
    terms: Array.from({ length: TRANSCRIPT_TERMS }, (_, i) =>
      buildTerm(i + 1, byTerm.get(i + 1) ?? [], input.bands),
    ),
    gradeScale: gradeScaleRows(input.bands),
    place: settings.place.trim(),
    date: formatIssueDate(input.issueDate),
    signerName: settings.signerName?.trim() ?? '',
    signerTitle: settings.signerTitle?.trim() ?? '',
  };
}
