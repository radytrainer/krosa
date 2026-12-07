import { describe, expect, it } from 'vitest';
import {
  graduatedGenerationWhere,
  ownerFunctionErrorCode,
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
