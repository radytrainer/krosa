import type { GradeBandInput } from '../grading/letters.js';
import {
  generationYearOf,
  type TranscriptGenerationInput,
  type TranscriptSettingsInput,
} from './build.js';
import type { TranscriptCategory, TranscriptWarning, TranscriptWarningCode } from './types.js';

/** What an offering needs for a transcript (also used for a whole generation's offerings). */
export interface TranscriptOfferingInput {
  offeringId: string;
  termNumber: number;
  sheetTitle: string;
  transcriptTitle: string | null;
  creditsConfirmed: boolean;
  category: TranscriptCategory | null;
}

/** Missing official title, unconfirmed credits, category not set. `NONE` is not a warning. */
export function offeringWarnings(
  offerings: readonly TranscriptOfferingInput[],
): TranscriptWarning[] {
  const warnings: TranscriptWarning[] = [];
  const ordered = offerings.toSorted(
    (a, b) => a.termNumber - b.termNumber || a.sheetTitle.localeCompare(b.sheetTitle),
  );
  for (const o of ordered) {
    const offering = { id: o.offeringId, termNumber: o.termNumber, title: o.sheetTitle };
    if (!o.transcriptTitle?.trim()) warnings.push({ code: 'TITLE_MISSING', offering });
    if (!o.creditsConfirmed) warnings.push({ code: 'CREDITS_UNCONFIRMED', offering });
    if (o.category === null) warnings.push({ code: 'CATEGORY_MISSING', offering });
  }
  return warnings;
}

/** Generation-level warnings: batch, end date, year, grade scale, signer and signature. */
export function generationWarnings(
  generation: TranscriptGenerationInput,
  bands: readonly GradeBandInput[] | null,
  settings: TranscriptSettingsInput,
): TranscriptWarning[] {
  const codes: TranscriptWarningCode[] = [];
  if (generation.batchNumber === null) codes.push('BATCH_MISSING');
  if (!generation.endDate) codes.push('END_DATE_MISSING');
  const year = generationYearOf(generation.code);
  if (year === null) codes.push('GENERATION_YEAR_MISSING');
  else if (generation.endDate && Number(generation.endDate.slice(0, 4)) !== year) {
    codes.push('GENERATION_YEAR_MISMATCH');
  }
  if (!bands) codes.push('GRADE_SCALE_UNCONFIRMED');
  if (!settings.signerName?.trim() || !settings.signerTitle?.trim()) codes.push('SIGNER_MISSING');
  if (!settings.hasSignature) codes.push('SIGNATURE_MISSING');
  return codes.map((code) => ({ code }));
}

/** Generation warnings first, then offering warnings; duplicates (same code and offering) once. */
export function transcriptWarnings(
  generation: TranscriptGenerationInput,
  bands: readonly GradeBandInput[] | null,
  settings: TranscriptSettingsInput,
  offerings: readonly TranscriptOfferingInput[],
): TranscriptWarning[] {
  const seen = new Set<string>();
  return [
    ...generationWarnings(generation, bands, settings),
    ...offeringWarnings(offerings),
  ].filter((w) => {
    const key = `${w.code}:${w.offering?.id ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
