import type { StudentChange } from '@ssrs/shared';
import { diffCriteria } from './apply-course.js';
import { changeHash } from './student-sync.js';
import type { SyncIssue } from './types.js';

const mark = (criterionKey: string, from: string | null, to: string): StudentChange => ({
  kind: 'MARK',
  courseKey: 'T1-ENG',
  subject: 'ENG',
  sheetTab: 'ENG',
  criterionKey,
  criterionLabel: criterionKey,
  old: from === null ? null : { status: 'RECORDED', mark: from },
  new: { status: 'RECORDED', mark: to },
});
const warning = (code: string, sheetTab?: string): SyncIssue => ({
  severity: 'WARNING',
  scope: 'ROW',
  code,
  message: `message of ${code}`,
  ...(sheetTab ? { sheetTab } : {}),
});

const SCOPE = { studentId: 's1', termId: 't1', sourceId: 'src1' };

describe('changeHash', () => {
  it('depends on the student, term and sheet', () => {
    const changes = [mark('QUIZ', '10', '12')];
    const base = changeHash(SCOPE, changes, [], []);
    expect(changeHash({ ...SCOPE, studentId: 's2' }, changes, [], [])).not.toBe(base);
    expect(changeHash({ ...SCOPE, termId: 't2' }, changes, [], [])).not.toBe(base);
    expect(changeHash({ ...SCOPE, sourceId: 'src2' }, changes, [], [])).not.toBe(base);
  });

  it('is stable, and ignores warning messages and order', () => {
    const changes = [mark('QUIZ', '10', '12')];
    const a = changeHash(SCOPE, changes, [], [warning('A', 'ENG'), warning('B')]);
    const b = changeHash(
      SCOPE,
      changes,
      [],
      [{ ...warning('B'), message: 'other' }, warning('A', 'ENG')],
    );
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it('changes with any mark, skipped tab or warning code', () => {
    const base = changeHash(SCOPE, [mark('QUIZ', '10', '12')], [], []);
    expect(changeHash(SCOPE, [mark('QUIZ', '10', '13')], [], [])).not.toBe(base);
    expect(changeHash(SCOPE, [mark('QUIZ', null, '12')], [], [])).not.toBe(base);
    expect(
      changeHash(SCOPE, [mark('QUIZ', '10', '12')], [warning('SUBJECT_NEEDS_FULL_SYNC', 'PL')], []),
    ).not.toBe(base);
    expect(
      changeHash(SCOPE, [mark('QUIZ', '10', '12')], [], [warning('STUDENT_PROFILE_DIFFERS')]),
    ).not.toBe(base);
  });
});

const stored = (key: string, order: number, isActive = true) => ({
  id: `id-${key}`,
  key,
  name: key,
  category: 'EXAM' as const,
  displayOrder: order,
  isActive,
});
const parsed = (key: string, order: number, name = key) => ({
  key,
  name,
  category: 'EXAM' as const,
  maxMark: '100',
  weight: '50',
  order,
});

describe('diffCriteria', () => {
  it('finds nothing to change when the sheet matches', () => {
    const diff = diffCriteria(
      [stored('QUIZ', 1), stored('FINAL', 2)],
      [parsed('quiz', 1, 'QUIZ'), parsed('FINAL', 2)],
    );
    expect(diff).toMatchObject({ create: [], update: [], removed: [], unchanged: 2 });
    expect([...diff.ids]).toEqual([
      ['QUIZ', 'id-QUIZ'],
      ['FINAL', 'id-FINAL'],
    ]);
  });

  it('reports new, renamed and removed criteria (inactive ones are not removed again)', () => {
    const diff = diffCriteria(
      [stored('QUIZ', 1), stored('FINAL', 2), stored('OLD', 3, false)],
      [parsed('QUIZ', 1, 'Quiz 1'), parsed('MIDTERM', 2)],
    );
    expect(diff.create.map((c) => c.key)).toEqual(['MIDTERM']);
    expect(diff.update).toEqual([{ id: 'id-QUIZ', data: { name: 'Quiz 1' } }]);
    expect(diff.removed.map((c) => c.key)).toEqual(['FINAL']);
  });
});
