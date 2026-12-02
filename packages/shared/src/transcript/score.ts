import { GradeDecimal, tryDecimal, type DecimalInput } from '../grading/decimal.js';
import { gradeFor, type GradeBandInput } from '../grading/letters.js';
import { TRANSCRIPT_GRADE_FROM, TRANSCRIPT_SCORE_DP } from './config.js';

/**
 * The score printed on a transcript: rounded once, half up, from the exact score
 * (config.ts). Null when there is no exact score.
 */
export function transcriptScore(finalScoreExact: DecimalInput | null): string | null {
  if (finalScoreExact === null) return null;
  const exact = tryDecimal(finalScoreExact);
  if (!exact) return null;
  return exact
    .toDecimalPlaces(TRANSCRIPT_SCORE_DP, GradeDecimal.ROUND_HALF_UP)
    .toFixed(TRANSCRIPT_SCORE_DP);
}

/** The printed letter (config.ts TRANSCRIPT_GRADE_FROM). Null without a score or usable bands. */
export function transcriptGrade(
  bands: readonly GradeBandInput[] | null,
  finalScoreExact: DecimalInput | null,
): string | null {
  if (finalScoreExact === null) return null;
  if (TRANSCRIPT_GRADE_FROM === 'EXACT') {
    // As students see it: gradeFor compares the score at 2 dp, half up.
    return gradeFor(bands, finalScoreExact);
  }
  return gradeFor(bands, transcriptScore(finalScoreExact));
}

/** Credits as printed: `1`, `1.5`, `25` (no trailing zeros). */
export function formatCredits(value: DecimalInput): string {
  const d = tryDecimal(value);
  return d ? d.toDecimalPlaces(1, GradeDecimal.ROUND_HALF_UP).toString() : '';
}
