import { FOLLOWUP_COMMENT_MAX, type FollowupFailedSubject } from '@ssrs/shared';
import { checkFollowupDoc, followupPlainText } from '@ssrs/sync';
import { systemComment, systemReason } from './system-comment.js';

const failed = (subjectName: string, finalScore = '36.00'): FollowupFailedSubject => ({
  subjectCode: 'SUB1',
  subjectName,
  finalScore,
  grade: 'E',
});
const textOf = (name: string) => systemComment([failed(name)]).body;
const item = (text: string) => ({
  type: 'listItem',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

describe('systemComment', () => {
  it('is one list with an item per subject, and its plain text', () => {
    const { body, richBody } = systemComment([failed('Algebra'), failed('Logic', '49.50')]);
    expect(body).toBe('- Algebra: 36.00\n- Logic: 49.50');
    expect(richBody).toEqual({
      type: 'doc',
      content: [{ type: 'bulletList', content: [item('Algebra: 36.00'), item('Logic: 49.50')] }],
    });
    expect(followupPlainText(checkFollowupDoc(richBody))).toBe(body);
  });

  it('keeps a name from a sheet as one line of plain text', () => {
    expect(textOf('<b>**x**</b> [a](javascript:1)')).toBe(
      '- <b>**x**</b> [a](javascript:1): 36.00',
    );
    expect(textOf(' Web\r\n\tDesign  II ')).toBe('- Web Design II: 36.00');
    expect(textOf('គណិតវិទ្យា')).toBe('- គណិតវិទ្យា: 36.00');
    expect(textOf(' \n ')).toBe('- SUB1: 36.00');
    expect(textOf('x'.repeat(300))).toBe(`- ${'x'.repeat(199)}…: 36.00`);
  });

  it('drops direction controls, and keeps the zero-width characters of Khmer', () => {
    expect(textOf('\u202eWeb\u202c \u2066Design\u2069')).toBe('- Web Design: 36.00');
    expect(textOf('\u202d\u2067')).toBe('- SUB1: 36.00');
    const khmer = 'គណិត\u200bវិទ្យា\u200c\u200d';
    expect(textOf(khmer)).toBe(`- ${khmer}: 36.00`);
  });

  it('refuses what a person could not write either', () => {
    expect(() => systemComment([])).toThrow('not allowed');
    const many = Array.from({ length: FOLLOWUP_COMMENT_MAX / 100 }, () => failed('x'.repeat(200)));
    expect(() => systemComment(many)).toThrow('Too many subjects');
  });
});

it('systemReason counts the subjects', () => {
  expect(systemReason(1, 2)).toBe('Failed 1 subject in Term 2');
  expect(systemReason(3, 1)).toBe('Failed 3 subjects in Term 1');
});
