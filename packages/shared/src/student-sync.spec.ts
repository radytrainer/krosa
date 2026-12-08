import { countStudentChanges, type StudentChange } from './student-sync.js';

const at = { courseKey: 'T1-ENG', subject: 'ENG', sheetTab: 'ENG' };

describe('countStudentChanges', () => {
  it('counts each kind of change', () => {
    const changes: StudentChange[] = [
      { kind: 'ENROLLMENT_NEW', ...at, old: null, new: null },
      { kind: 'ENROLLMENT_MISSING', ...at, old: null, new: null },
      { kind: 'ENROLLMENT_RELISTED', ...at, old: null, new: null },
      { kind: 'COMMENT', ...at, old: 'a', new: 'b' },
      { kind: 'COMMENT', ...at, old: 'a', new: null },
      { kind: 'MARK', ...at, old: null, new: { status: 'RECORDED', mark: '1' } },
      {
        kind: 'MARK',
        ...at,
        old: { status: 'RECORDED', mark: '1' },
        new: { status: 'RECORDED', mark: '2' },
      },
      {
        kind: 'MARK',
        ...at,
        old: { status: 'RECORDED', mark: '1' },
        new: { status: 'CLEARED', mark: null },
      },
    ];
    expect(countStudentChanges(changes)).toEqual({
      marksNew: 1,
      marksChanged: 1,
      marksCleared: 1,
      commentsChanged: 1,
      commentsCleared: 1,
      enrollmentsNew: 1,
      enrollmentsMissing: 1,
      enrollmentsRelisted: 1,
      unchanged: 0,
    });
  });
});
