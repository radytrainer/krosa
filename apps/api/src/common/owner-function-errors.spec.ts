import { mapOwnerFunctionError, studentRefusal } from './owner-function-errors.js';

const body = (err: unknown) => (err as { getResponse(): unknown }).getResponse();

describe('student deletion refusals for a term without a sheet', () => {
  it('names the term, or says "a term" when it is unknown', () => {
    expect(body(studentRefusal('TERM_SHEET_REMOVED', 2))).toEqual({
      code: 'STUDENT_PROTECTED',
      reason: 'TERM_SHEET_REMOVED',
      termNumber: 2,
      message:
        'This student has data in Term 2, whose sheet was removed. Connect the correct sheet and sync, or use the Withdrawn status.',
    });
    expect(body(studentRefusal('TERM_NO_SHEET', null))).toEqual({
      code: 'STUDENT_PROTECTED',
      reason: 'TERM_NO_SHEET',
      termNumber: null,
      message:
        'This student has data in a term, which has no connected sheet. Connect the correct sheet and sync, or use the Withdrawn status.',
    });
  });

  it('maps SSRS:TERM_NO_SHEET:<n> from the owner function', () => {
    const err = mapOwnerFunctionError({ message: 'SSRS:TERM_NO_SHEET:3' }, 'Student not found');
    expect(body(err)).toMatchObject({ reason: 'TERM_NO_SHEET', termNumber: 3 });
  });
});
