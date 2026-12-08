import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import { generationStatus } from '@ssrs/shared';
import { PrismaService } from '../infra/prisma.service.js';

type Db = Pick<Prisma.TransactionClient, 'generation'>;

export const GENERATION_ARCHIVED = {
  code: 'GENERATION_ARCHIVED',
  message: 'This generation is archived and cannot be modified',
} as const;

export const GENERATION_GRADUATED = {
  code: 'GENERATION_GRADUATED',
  message: 'This generation has graduated. Move its end date forward to change it.',
} as const;

/**
 * Shared lookups that enforce ACAD-06: archived generations are read-only for configuration
 * (terms, workbooks, mappings). Graduated generations (end date before today in Phnom Penh,
 * docs/decisions.md GL) are read-only too, except the few corrections that use
 * `assertGenerationNotArchived`.
 */
@Injectable()
export class AcademicGuardService {
  constructor(private readonly prisma: PrismaService) {}

  /** Refuses ARCHIVED (409 GENERATION_ARCHIVED) and GRADUATED (409 GENERATION_GRADUATED). */
  async assertGenerationEditable(
    generationId: string,
    db: Db = this.prisma.client,
    now: Date = new Date(),
  ): Promise<void> {
    const generation = await db.generation.findUnique({
      where: { id: generationId },
      select: { status: true, endDate: true },
    });
    if (!generation)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    const status = generationStatus(generation, now);
    if (status === 'ARCHIVED') throw new ConflictException(GENERATION_ARCHIVED);
    if (status === 'GRADUATED') throw new ConflictException(GENERATION_GRADUATED);
  }

  /** Refuses ARCHIVED only: for the corrections a graduated generation still allows. */
  async assertGenerationNotArchived(
    generationId: string,
    db: Db = this.prisma.client,
  ): Promise<void> {
    const generation = await db.generation.findUnique({
      where: { id: generationId },
      select: { status: true },
    });
    if (!generation)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    if (generation.status === 'ARCHIVED') throw new ConflictException(GENERATION_ARCHIVED);
  }

  /** Invalidates cached results for a generation (see docs/architecture.md §6). */
  async bumpCacheVersion(
    generationId: string,
    db: Pick<Prisma.TransactionClient, 'generation'> = this.prisma.client,
  ) {
    await db.generation.update({
      where: { id: generationId },
      data: { cacheVersion: { increment: 1 } },
    });
  }
}
