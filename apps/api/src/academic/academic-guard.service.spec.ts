import { ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { AcademicGuardService } from './academic-guard.service.js';
import type { PrismaService } from '../infra/prisma.service.js';

function guardWith(row: { status: 'ACTIVE' | 'ARCHIVED'; endDate: Date | null } | null) {
  const db = { generation: { findUnique: async () => row } };
  return { guard: new AcademicGuardService({ client: db } as unknown as PrismaService), db };
}

async function codeOf(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (err) {
    if (err instanceof ConflictException || err instanceof NotFoundException)
      return (err.getResponse() as { code: string }).code;
    throw err;
  }
}

const END = new Date('2027-03-31T00:00:00Z');

describe('AcademicGuardService', () => {
  it('editable: active with the end date today (Phnom Penh)', async () => {
    const { guard } = guardWith({ status: 'ACTIVE', endDate: END });
    expect(
      await codeOf(
        guard.assertGenerationEditable('g', undefined, new Date('2027-03-31T16:00:00Z')),
      ),
    ).toBeNull();
  });

  it('refuses graduated (the day after the end date in Phnom Penh)', async () => {
    const { guard } = guardWith({ status: 'ACTIVE', endDate: END });
    expect(
      await codeOf(
        guard.assertGenerationEditable('g', undefined, new Date('2027-03-31T23:30:00Z')),
      ),
    ).toBe('GENERATION_GRADUATED');
    expect(await codeOf(guard.assertGenerationNotArchived('g'))).toBeNull();
  });

  it('refuses archived in both checks, and a missing generation', async () => {
    const { guard } = guardWith({ status: 'ARCHIVED', endDate: null });
    expect(await codeOf(guard.assertGenerationEditable('g'))).toBe('GENERATION_ARCHIVED');
    expect(await codeOf(guard.assertGenerationNotArchived('g'))).toBe('GENERATION_ARCHIVED');
    expect(await codeOf(guardWith(null).guard.assertGenerationEditable('g'))).toBe('NOT_FOUND');
  });
});
