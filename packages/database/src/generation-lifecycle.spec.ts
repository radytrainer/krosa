import { describe, expect, it } from 'vitest';
import {
  graduatedGenerationWhere,
  ownerFunctionError,
  ownerFunctionErrorCode,
  parseDeletionReason,
  writableGenerationWhere,
} from './generation-lifecycle.js';

describe('generation lifecycle filters', () => {
  it('writable: ACTIVE with no end date or an end date from today on', () => {
    expect(writableGenerationWhere('2027-04-01')).toEqual({
      status: 'ACTIVE',
      OR: [{ endDate: null }, { endDate: { gte: new Date('2027-04-01T00:00:00.000Z') } }],
    });
  });
  it('graduated: ACTIVE with an end date before today', () => {
    expect(graduatedGenerationWhere('2027-04-01')).toEqual({
      status: 'ACTIVE',
      endDate: { lt: new Date('2027-04-01T00:00:00.000Z') },
    });
  });
  it('refuses a malformed date', () => {
    expect(() => writableGenerationWhere('2027-4-1')).toThrow('invalid date');
  });
});

describe('ownerFunctionErrorCode', () => {
  it('finds the code in a nested driver error', () => {
    const err = Object.assign(new Error('Raw query failed'), {
      cause: { originalMessage: 'SSRS:GENERATION_BUSY', originalCode: 'P0001' },
    });
    expect(ownerFunctionErrorCode(err)).toBe('GENERATION_BUSY');
  });
  it('null for other errors', () => {
    expect(ownerFunctionErrorCode(new Error('boom'))).toBeNull();
    expect(ownerFunctionErrorCode(null)).toBeNull();
  });
});

describe('ownerFunctionError / parseDeletionReason', () => {
  it('reads the term number of TERM_SHEET_REMOVED', () => {
    expect(parseDeletionReason('TERM_SHEET_REMOVED:3')).toEqual({
      code: 'TERM_SHEET_REMOVED',
      termNumber: 3,
    });
    expect(parseDeletionReason('TERM_NO_SHEET:2')).toEqual({
      code: 'TERM_NO_SHEET',
      termNumber: 2,
    });
    expect(parseDeletionReason('SIGNED_IN')).toEqual({ code: 'SIGNED_IN', termNumber: null });
    const err = { cause: { originalMessage: 'SSRS:TERM_SHEET_REMOVED:2' } };
    expect(ownerFunctionError(err)).toEqual({ code: 'TERM_SHEET_REMOVED', termNumber: 2 });
    expect(ownerFunctionErrorCode(err)).toBe('TERM_SHEET_REMOVED');
  });
});
