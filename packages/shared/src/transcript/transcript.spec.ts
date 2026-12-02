import { describe, expect, it } from 'vitest';
import { OFFICIAL_GRADE_BANDS } from '../grading/letters.js';
import {
  buildTranscript,
  formatIssueDate,
  generationYearOf,
  gradeScaleRows,
  transcriptFileName,
  transcriptGrade,
  transcriptScore,
  transcriptSkipReason,
  transcriptToday,
  transcriptWarnings,
  type TranscriptCourseInput,
  type TranscriptInput,
} from './index.js';

const bands = OFFICIAL_GRADE_BANDS.map((b) => ({ letter: b.letter, minTotal: b.minTotal }));

function course(over: Partial<TranscriptCourseInput>): TranscriptCourseInput {
  return {
    offeringId: over.offeringId ?? 'o1',
    termNumber: 1,
    sheetTitle: 'Sheet title',
    transcriptTitle: 'Official',
    credits: '2.0',
    creditsConfirmed: true,
    category: 'IT_TRAINING',
    visible: true,
    status: 'COMPLETE',
    finalScoreExact: '90',
    ...over,
  };
}

function input(over: Partial<TranscriptInput> = {}): TranscriptInput {
  return {
    student: {
      studentCode: 'PNC2027-001',
      firstName: 'Sokha',
      lastName: 'Testname',
      studyStatus: 'ACTIVE',
    },
    generation: {
      code: 'GEN2027',
      startDate: '2025-01-06',
      endDate: '2027-07-31',
      batchNumber: 20,
    },
    bands,
    courses: [],
    settings: {
      signerName: 'Signer',
      signerTitle: 'Title',
      place: 'Phnom Penh',
      hasSignature: true,
    },
    issueDate: '2026-12-01',
    ...over,
  };
}

describe('transcriptScore / transcriptGrade', () => {
  it.each([
    ['84.5', '85', 'A'],
    ['84.49', '84', 'B+'],
    ['49.5', '50', 'D'],
    ['49.49', '49', 'E'],
    ['84.495', '84', 'B+'],
    ['100', '100', 'A'],
    ['0', '0', 'E'],
  ])('%s → %s %s (rounded once from the exact score)', (exact, score, grade) => {
    expect(transcriptScore(exact)).toBe(score);
    expect(transcriptGrade(bands, exact)).toBe(grade);
  });

  it('gives nothing without a score or usable bands', () => {
    expect(transcriptScore(null)).toBeNull();
    expect(transcriptGrade(bands, null)).toBeNull();
    expect(transcriptGrade(null, '90')).toBeNull();
  });
});

describe('buildTranscript', () => {
  it('always has five terms in order; an empty term has no groups and no total', () => {
    const model = buildTranscript(input({ courses: [course({ termNumber: 3 })] }));
    expect(model.terms.map((t) => t.number)).toEqual([1, 2, 3, 4, 5]);
    expect(model.terms[0]).toEqual({ number: 1, groups: [], total: null });
    expect(model.terms[2]!.total).toBe('2');
  });

  it('groups by category in config order, then title ignoring case; NONE and unset last', () => {
    const model = buildTranscript(
      input({
        courses: [
          course({ offeringId: 'a', category: null, transcriptTitle: 'Zeta' }),
          course({ offeringId: 'b', category: 'NONE', transcriptTitle: 'Internship' }),
          course({ offeringId: 'c', category: 'GENERAL_TRAINING', transcriptTitle: 'english' }),
          course({ offeringId: 'd', category: 'IT_TRAINING', transcriptTitle: 'web' }),
          course({ offeringId: 'e', category: 'IT_TRAINING', transcriptTitle: 'Algorithms' }),
        ],
      }),
    );
    const groups = model.terms[0]!.groups;
    expect(groups.map((g) => [g.category, g.label])).toEqual([
      ['IT_TRAINING', 'IT Training'],
      ['GENERAL_TRAINING', 'General Training'],
      ['NONE', ''],
      [null, ''],
    ]);
    expect(groups[0]!.rows.map((r) => r.offeringId)).toEqual(['e', 'd']);
  });

  it('prints credits but no score or grade for incomplete or hidden courses; totals 0.5 credits', () => {
    const model = buildTranscript(
      input({
        courses: [
          course({ offeringId: 'a', status: 'INCOMPLETE', finalScoreExact: null, credits: '1.5' }),
          course({ offeringId: 'b', visible: false, credits: '1.0' }),
          course({ offeringId: 'c', status: 'NEEDS_REVIEW', finalScoreExact: null, credits: '22' }),
        ],
      }),
    );
    const rows = model.terms[0]!.groups[0]!.rows;
    expect(rows.every((r) => r.score === null && r.grade === null)).toBe(true);
    expect(rows.map((r) => r.credits).toSorted()).toEqual(['1', '1.5', '22']);
    expect(model.terms[0]!.total).toBe('24.5');
  });

  it('falls back to the sheet title when there is no official title', () => {
    const model = buildTranscript(input({ courses: [course({ transcriptTitle: null })] }));
    expect(model.terms[0]!.groups[0]!.rows[0]!.title).toBe('Sheet title');
  });

  it('fills the header fields', () => {
    const model = buildTranscript(input());
    expect(model).toMatchObject({
      firstName: 'SOKHA',
      lastName: 'TESTNAME',
      academicPeriod: '2025 - 2027',
      batch: '20',
      generationYear: '2027',
      date: '01 December 2026',
      place: 'Phnom Penh',
    });
    const open = buildTranscript(
      input({
        generation: { code: 'G', startDate: '2025-01-06', endDate: null, batchNumber: null },
      }),
    );
    expect([open.academicPeriod, open.batch, open.generationYear]).toEqual(['2025 - ', '', '']);
  });
});

describe('header helpers', () => {
  it('reads the generation year from the code', () => {
    expect(generationYearOf('GEN2027')).toBe(2027);
    expect(generationYearOf('GEN')).toBeNull();
    expect(generationYearOf('2024-2026')).toBeNull();
    expect(generationYearOf('GEN20271')).toBeNull();
  });

  it('formats the issue date with English months', () => {
    expect(formatIssueDate('2026-12-01')).toBe('01 December 2026');
    expect(formatIssueDate('2026-07-08')).toBe('08 July 2026');
    expect(() => formatIssueDate('2026-02-30')).toThrow('issue date must be yyyy-mm-dd');
    expect(transcriptToday(new Date('2026-11-30T18:00:00Z'))).toBe('2026-12-01');
  });

  it('builds the grade-scale rows from the bands', () => {
    expect(gradeScaleRows(bands)).toEqual([
      { range: '100 - 85', letter: 'A' },
      { range: '85 - 80', letter: 'B+' },
      { range: '80 - 70', letter: 'B' },
      { range: '70 - 65', letter: 'C+' },
      { range: '65 - 60', letter: 'C' },
      { range: '60 - 50', letter: 'D' },
      { range: '< 50', letter: 'E' },
    ]);
    expect(
      gradeScaleRows([
        { letter: 'A', minTotal: '85.00' },
        { letter: 'F', minTotal: '0.00' },
      ]),
    ).toEqual([
      { range: '100 - 85', letter: 'A' },
      { range: '< 85', letter: 'F' },
    ]);
    expect(gradeScaleRows(null)).toEqual([]);
  });

  it('skips students who are not ACTIVE or whose name is not split', () => {
    const s = input().student;
    expect(transcriptSkipReason(s)).toBeNull();
    expect(transcriptSkipReason({ ...s, studyStatus: 'WITHDRAWN' })).toBe('WITHDRAWN');
    expect(transcriptSkipReason({ ...s, studyStatus: 'DROPPED_OUT' })).toBe('DROPPED_OUT');
    expect(transcriptSkipReason({ ...s, firstName: ' ' })).toBe('NAME_NOT_SPLIT');
    expect(transcriptSkipReason({ ...s, lastName: null })).toBe('NAME_NOT_SPLIT');
  });
});

describe('transcriptFileName', () => {
  it('keeps letters of any script, digits and dashes', () => {
    expect(transcriptFileName('pnc2027-001', 'Test name', 'Sok', 'DOCX')).toBe(
      'PNC2027-001_TEST-NAME_SOK.docx',
    );
    expect(transcriptFileName('X1', 'សុខ', 'ក', 'PDF')).toBe('X1_សុខ_ក.pdf');
  });

  it('never yields path separators or dot-dot, and limits each part to 60 characters', () => {
    const name = transcriptFileName('A1', '../..\\evil/..', 'x'.repeat(80), 'PDF');
    expect(name).not.toMatch(/\.\.|\/|\\/);
    expect(name).toBe(`A1_EVIL_${'X'.repeat(60)}.pdf`);
  });
});

describe('transcriptWarnings', () => {
  const gen = input().generation;
  const settings = input().settings;

  it('reports missing offering data but not a NONE category', () => {
    const warnings = transcriptWarnings(gen, bands, settings, [
      {
        offeringId: 'o1',
        termNumber: 1,
        sheetTitle: 'S',
        transcriptTitle: null,
        creditsConfirmed: false,
        category: null,
      },
      {
        offeringId: 'o2',
        termNumber: 5,
        sheetTitle: 'I',
        transcriptTitle: 'Intern',
        creditsConfirmed: true,
        category: 'NONE',
      },
    ]);
    expect(warnings.map((w) => [w.code, w.offering?.id])).toEqual([
      ['TITLE_MISSING', 'o1'],
      ['CREDITS_UNCONFIRMED', 'o1'],
      ['CATEGORY_MISSING', 'o1'],
    ]);
  });

  it('reports generation-level gaps', () => {
    const codes = transcriptWarnings(
      { code: 'GEN2027', startDate: '2025-01-01', endDate: '2026-07-01', batchNumber: null },
      null,
      { signerName: null, signerTitle: 'T', place: 'Phnom Penh', hasSignature: false },
      [],
    ).map((w) => w.code);
    expect(codes).toEqual([
      'BATCH_MISSING',
      'GENERATION_YEAR_MISMATCH',
      'GRADE_SCALE_UNCONFIRMED',
      'SIGNER_MISSING',
      'SIGNATURE_MISSING',
    ]);
    expect(
      transcriptWarnings({ ...gen, code: 'X', endDate: null }, bands, settings, []).map(
        (w) => w.code,
      ),
    ).toEqual(['END_DATE_MISSING', 'GENERATION_YEAR_MISSING']);
  });
});
