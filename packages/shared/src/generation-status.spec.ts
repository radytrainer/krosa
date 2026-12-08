import { describe, expect, it } from 'vitest';
import { dateOnly, generationStatus, schoolToday } from './generation-status.js';

describe('schoolToday', () => {
  it('uses Phnom Penh (UTC+7): 23:30 UTC is already the next day', () => {
    expect(schoolToday(new Date('2027-03-31T23:30:00Z'))).toBe('2027-04-01');
    expect(schoolToday(new Date('2027-03-31T16:59:59Z'))).toBe('2027-03-31');
    expect(schoolToday(new Date('2027-03-31T17:00:00Z'))).toBe('2027-04-01');
  });
});

describe('dateOnly', () => {
  it('reads a Prisma date (UTC midnight) and a string', () => {
    expect(dateOnly(new Date('2027-03-31T00:00:00Z'))).toBe('2027-03-31');
    expect(dateOnly('2027-03-31')).toBe('2027-03-31');
    expect(dateOnly('2027-03-31T00:00:00.000Z')).toBe('2027-03-31');
  });
});

describe('generationStatus', () => {
  const end = new Date('2027-03-31T00:00:00Z');

  it('archived wins over any end date', () => {
    expect(generationStatus({ status: 'ARCHIVED', endDate: null }, new Date())).toBe('ARCHIVED');
    expect(generationStatus({ status: 'ARCHIVED', endDate: end }, new Date('2030-01-01'))).toBe(
      'ARCHIVED',
    );
  });

  it('no end date is active', () => {
    expect(generationStatus({ status: 'ACTIVE', endDate: null }, new Date('2099-01-01'))).toBe(
      'ACTIVE',
    );
  });

  it('end date today (Phnom Penh) is still active', () => {
    expect(
      generationStatus({ status: 'ACTIVE', endDate: end }, new Date('2027-03-31T10:00:00Z')),
    ).toBe('ACTIVE');
    // 16:59 UTC = 23:59 in Phnom Penh, still the end date.
    expect(
      generationStatus({ status: 'ACTIVE', endDate: end }, new Date('2027-03-31T16:59:00Z')),
    ).toBe('ACTIVE');
  });

  it('graduates the day after the end date in Phnom Penh, even while UTC is still on it', () => {
    // 23:30 UTC on the end date = 06:30 the next day in Phnom Penh.
    expect(
      generationStatus({ status: 'ACTIVE', endDate: end }, new Date('2027-03-31T23:30:00Z')),
    ).toBe('GRADUATED');
    expect(
      generationStatus(
        { status: 'ACTIVE', endDate: '2027-03-31' },
        new Date('2027-04-02T00:00:00Z'),
      ),
    ).toBe('GRADUATED');
  });

  it('end date in the future is active', () => {
    expect(
      generationStatus({ status: 'ACTIVE', endDate: end }, new Date('2027-03-30T23:30:00Z')),
    ).toBe('ACTIVE');
  });
});
