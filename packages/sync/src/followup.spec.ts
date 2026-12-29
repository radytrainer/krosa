import { describe, expect, it } from 'vitest';
import { computeStudentFailures, computeTermFailures } from './followup.js';

type Db = Parameters<typeof computeTermFailures>[0];

const BANDS = [
  { letter: 'A', minTotal: '80', level: 'PASS' },
  { letter: 'F', minTotal: '0', level: 'FAIL' },
];

/** A fake read-only client: the term, its offerings, enrollments and scores. Writes throw. */
function fakeDb(opts: { confirmed?: boolean; offerings?: unknown[] }) {
  const reads: string[] = [];
  const db = {
    term: {
      findUniqueOrThrow: () => {
        reads.push('term');
        return Promise.resolve({
          number: 2,
          generationId: 'g1',
          generation: { gradeScale: { confirmed: opts.confirmed ?? true, bands: BANDS } },
        });
      },
    },
    courseOffering: {
      findMany: () => {
        reads.push('offerings');
        return Promise.resolve(opts.offerings ?? []);
      },
    },
    enrollment: {
      findMany: () => {
        reads.push('enrollments');
        return Promise.resolve([
          { id: 'e1', offeringId: 'o1', student: { studentCode: 'TEST-0002' } },
          { id: 'e2', offeringId: 'o1', student: { studentCode: 'TEST-0001' } },
        ]);
      },
    },
    assessmentScore: {
      findMany: () => {
        reads.push('scores');
        return Promise.resolve([
          { enrollmentId: 'e1', criterionId: 'c1', status: 'RECORDED', mark: '20' },
          { enrollmentId: 'e2', criterionId: 'c1', status: 'RECORDED', mark: '95' },
        ]);
      },
    },
  };
  return { db: db as unknown as Db, reads };
}

const offering = {
  id: 'o1',
  title: 'Subject One',
  course: { code: 'SUB1' },
  schemes: [{ items: [{ criterionId: 'c1', maxMark: '100', weight: '100' }] }],
};

describe('computeTermFailures', () => {
  it('reports no grade scale without reading offerings', async () => {
    const { db, reads } = fakeDb({ confirmed: false });
    expect(await computeTermFailures(db, 't1')).toEqual({
      generationId: 'g1',
      termNumber: 2,
      noGradeScale: true,
      students: [],
    });
    expect(reads).toEqual(['term']);
  });

  it('returns nobody when no released subject has a published scheme', async () => {
    const { db, reads } = fakeDb({ offerings: [{ ...offering, schemes: [] }] });
    expect((await computeTermFailures(db, 't1')).students).toEqual([]);
    expect(reads).toEqual(['term', 'offerings', 'enrollments', 'scores']);
  });

  it('lists only students with a COMPLETE subject in a FAIL band', async () => {
    const { db } = fakeDb({ offerings: [offering] });
    const result = await computeTermFailures(db, 't1');
    expect(result.students.map((s) => s.studentCode)).toEqual(['TEST-0002']);
    expect(result.students[0]?.failedSubjects).toEqual([
      { subjectCode: 'SUB1', subjectName: 'Subject One', finalScore: '20.00', grade: 'F' },
    ]);
  });

  it('per student: released subjects and the ones that still fail, computed now', async () => {
    const { db } = fakeDb({ offerings: [offering] });
    expect(await computeStudentFailures(db, 't1', 's1', ['SUB1'])).toEqual({
      noGradeScale: false,
      // The fake returns both enrollments; the real query filters by student id.
      releasedSubjectCodes: ['SUB1', 'SUB1'],
      failedSubjects: [
        { subjectCode: 'SUB1', subjectName: 'Subject One', finalScore: '20.00', grade: 'F' },
      ],
    });
    const none = fakeDb({ offerings: [] });
    expect(await computeStudentFailures(none.db, 't1', 's1', ['SUB1'])).toEqual({
      noGradeScale: false,
      releasedSubjectCodes: [],
      failedSubjects: [],
    });
    expect((await computeStudentFailures(none.db, 't1', 's1', [])).failedSubjects).toEqual([]);
  });
});
