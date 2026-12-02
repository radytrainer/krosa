import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  applyGradeDefaults,
  applyTermDefaults,
  type Generation,
  type Prisma,
  type Term,
} from '@ssrs/database';
import { TERMS_PER_GENERATION, type ChatNotificationKind } from '@ssrs/shared';
import { setTermVisibility } from '@ssrs/sync';
import { AcademicGuardService } from '../academic/academic-guard.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { formatDateOnly, parseDateOnly } from '../common/dates.js';
import { GroupChatService, type ReleaseNotice } from '../group-chat/group-chat.service.js';
import {
  groupActiveByGeneration,
  lockTermNotices,
  termNoticeFacts,
} from '../group-chat/notices.js';
import { paginated, skipTake, type Paginated } from '../common/pagination.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import type {
  CreateGenerationDto,
  ListGenerationsQueryDto,
  UpdateGenerationDto,
  UpdateTermDto,
} from './generations.dto.js';

export interface TermView {
  id: string;
  number: number;
  name: string;
  startDate: string | null;
  endDate: string | null;
}

export interface GenerationView {
  id: string;
  code: string;
  name: string;
  startDate: string;
  endDate: string | null;
  /** Printed on transcripts; null = not set (warning). */
  batchNumber: number | null;
  status: 'ACTIVE' | 'ARCHIVED';
  createdAt: string;
  updatedAt: string;
}

export interface TermDetailView extends TermView {
  /** Subjects synced into this term, and how many of them students can see. */
  subjects: number;
  visibleSubjects: number;
  /** Group notices for this term (docs/plan-group-chat-notifications.md). */
  notice: {
    lastAt: string | null;
    lastKind: ChatNotificationKind | null;
    /** When the next notice is allowed (one per term per hour); null = now. */
    nextAllowedAt: string | null;
    /** A release notice was sent: the term button sends an update notice. */
    releaseNoticeSent: boolean;
  };
}

export interface GenerationDetailView extends GenerationView {
  terms: TermDetailView[];
  counts: { students: number; offerings: number; sources: number };
  /** The generation's Telegram group is configured, linked, verified and on. */
  groupActive: boolean;
}

export interface TermReleaseResult {
  termId: string;
  visible: boolean;
  subjects: number;
  /** QUEUED: a release notice was queued; NOT_SENT: asked but not queued; null: not asked. */
  notice: ReleaseNotice;
}

export function toTermView(t: Term): TermView {
  return {
    id: t.id,
    number: t.number,
    name: t.name,
    startDate: formatDateOnly(t.startDate),
    endDate: formatDateOnly(t.endDate),
  };
}

function toView(g: Generation): GenerationView {
  return {
    id: g.id,
    code: g.code,
    name: g.name,
    startDate: formatDateOnly(g.startDate),
    endDate: formatDateOnly(g.endDate),
    batchNumber: g.batchNumber,
    status: g.status,
    createdAt: g.createdAt.toISOString(),
    updatedAt: g.updatedAt.toISOString(),
  };
}

function assertDateRange(start: Date | null, end: Date | null): void {
  if (start && end && end < start) {
    throw new UnprocessableEntityException({
      code: 'INVALID_DATE_RANGE',
      message: 'End date must not be before start date',
    });
  }
}

@Injectable()
export class GenerationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly guard: AcademicGuardService,
    private readonly groupChat: GroupChatService,
  ) {}

  async list(query: ListGenerationsQueryDto): Promise<Paginated<GenerationView>> {
    const where: Prisma.GenerationWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.q
        ? {
            OR: [
              { code: { contains: query.q, mode: 'insensitive' } },
              { name: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.generation.findMany({
        where,
        orderBy: [{ startDate: 'desc' }, { code: 'asc' }],
        ...skipTake(query),
      }),
      this.prisma.client.generation.count({ where }),
    ]);
    return paginated(rows.map(toView), total, query);
  }

  async get(id: string): Promise<GenerationDetailView> {
    const generation = await this.prisma.client.generation.findUnique({
      where: { id },
      include: {
        terms: {
          orderBy: { number: 'asc' },
          include: { offerings: { where: { status: 'ACTIVE' }, select: { visibility: true } } },
        },
        _count: {
          select: {
            students: true,
            offerings: { where: { status: 'ACTIVE' } },
            sources: true,
          },
        },
      },
    });
    if (!generation)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    const [notices, active] = await Promise.all([
      termNoticeFacts(
        this.prisma.client,
        generation.terms.map((t) => t.id),
      ),
      groupActiveByGeneration(this.prisma.client, [id], this.groupChat.botConfigured),
    ]);
    return {
      ...toView(generation),
      terms: generation.terms.map((t) => {
        const n = notices.get(t.id);
        return {
          ...toTermView(t),
          subjects: t.offerings.length,
          visibleSubjects: t.offerings.filter((o) => o.visibility === 'VISIBLE').length,
          notice: {
            lastAt: n?.lastAt?.toISOString() ?? null,
            lastKind: n?.lastKind ?? null,
            nextAllowedAt: n?.nextAllowedAt?.toISOString() ?? null,
            releaseNoticeSent: n?.releaseNoticeSent ?? false,
          },
        };
      }),
      counts: generation._count,
      groupActive: active.get(id) ?? false,
    };
  }

  /** Shows or hides every subject of a term to students, in one step. */
  async setTermRelease(
    termId: string,
    visible: boolean,
    actor: AuthUser,
    meta: RequestMeta,
    notifyGroup = false,
  ): Promise<TermReleaseResult> {
    const term = await this.prisma.client.term.findUnique({ where: { id: termId } });
    if (!term) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Term not found' });
    await this.guard.assertGenerationEditable(term.generationId);

    // Same logic as Hide / Release on the Sync Center's per-source list (setTermVisibility).
    const { subjects, outcome } = await this.prisma.client.$transaction(async (tx) => {
      // The notice lock before any row lock, in the same order as the notice route.
      if (notifyGroup) await lockTermNotices(tx, termId);
      const change = await setTermVisibility(tx, termId, visible);
      if (!change) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_RELEASE',
          message: 'This term has no synced subjects yet.',
        });
      }
      // Only the notice row is part of the release or hide; the worker sends it.
      const notice = await this.groupChat.queueVisibilityNotice(tx, {
        notifyGroup,
        visible,
        generationId: term.generationId,
        termId,
        oldState: change.oldState,
        newState: change.newState,
        actorUserId: actor.userId,
      });
      await this.audit.record(
        {
          action: visible ? 'term.released' : 'term.hidden',
          actorUserId: actor.userId,
          entityType: 'term',
          entityId: termId,
          metadata: {
            termNumber: term.number,
            subjects: change.subjects,
            oldState: change.oldState,
            newState: change.newState,
            students: change.students,
            ...(notice.notice
              ? {
                  notice: notice.notice,
                  notificationId: notice.notificationId,
                  noticeReason: notice.reason,
                }
              : {}),
          },
          context: meta,
        },
        tx,
      );
      return { subjects: change.subjects, outcome: notice };
    });
    await this.groupChat.enqueueAfterCommit([outcome.notificationId]);
    return { termId, visible, subjects, notice: outcome.notice };
  }

  /** Creates the generation and its five terms atomically. */
  async create(
    dto: CreateGenerationDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<GenerationDetailView> {
    const startDate = parseDateOnly(dto.startDate);
    const endDate = dto.endDate ? parseDateOnly(dto.endDate) : null;
    assertDateRange(startDate, endDate);

    try {
      const created = await this.prisma.client.$transaction(async (tx) => {
        const generation = await tx.generation.create({
          data: {
            code: dto.code,
            name: dto.name,
            startDate,
            endDate,
            terms: {
              create: Array.from({ length: TERMS_PER_GENERATION }, (_, i) => ({
                number: i + 1,
                name: `Term ${i + 1}`,
              })),
            },
          },
        });
        await applyTermDefaults(tx, generation.id);
        await applyGradeDefaults(tx, generation.id);
        await this.audit.record(
          {
            action: 'generation.created',
            actorUserId: actor.userId,
            entityType: 'generation',
            entityId: generation.id,
            metadata: { code: generation.code, name: generation.name },
            context: meta,
          },
          tx,
        );
        return generation;
      });
      return this.get(created.id);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException({
          code: 'GENERATION_CODE_EXISTS',
          message: `A generation with code "${dto.code}" already exists`,
        });
      }
      throw err;
    }
  }

  async update(
    id: string,
    dto: UpdateGenerationDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<GenerationDetailView> {
    const existing = await this.prisma.client.generation.findUnique({ where: { id } });
    if (!existing)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    await this.guard.assertGenerationEditable(id);

    const startDate = dto.startDate ? parseDateOnly(dto.startDate) : existing.startDate;
    const endDate =
      dto.endDate === undefined
        ? existing.endDate
        : dto.endDate === null
          ? null
          : parseDateOnly(dto.endDate);
    assertDateRange(startDate, endDate);

    await this.prisma.client.$transaction(async (tx) => {
      await tx.generation.update({
        where: { id },
        data: {
          name: dto.name ?? existing.name,
          startDate,
          endDate,
          ...(dto.batchNumber === undefined ? {} : { batchNumber: dto.batchNumber }),
        },
      });
      // The generation name is part of every cached student view.
      await this.guard.bumpCacheVersion(id, tx);
      await this.audit.record(
        {
          action: 'generation.updated',
          actorUserId: actor.userId,
          entityType: 'generation',
          entityId: id,
          metadata: { changes: dto },
          context: meta,
        },
        tx,
      );
    });
    return this.get(id);
  }

  async setStatus(
    id: string,
    status: 'ACTIVE' | 'ARCHIVED',
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<GenerationDetailView> {
    const existing = await this.prisma.client.generation.findUnique({
      where: { id },
      select: { status: true },
    });
    if (!existing)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    if (existing.status !== status) {
      await this.prisma.client.$transaction(async (tx) => {
        await tx.generation.update({ where: { id }, data: { status } });
        await this.audit.record(
          {
            action: status === 'ARCHIVED' ? 'generation.archived' : 'generation.activated',
            actorUserId: actor.userId,
            entityType: 'generation',
            entityId: id,
            context: meta,
          },
          tx,
        );
      });
    }
    return this.get(id);
  }

  async listTerms(generationId: string): Promise<TermView[]> {
    const generation = await this.prisma.client.generation.findUnique({
      where: { id: generationId },
      include: { terms: { orderBy: { number: 'asc' } } },
    });
    if (!generation)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    return generation.terms.map(toTermView);
  }

  async updateTerm(
    id: string,
    dto: UpdateTermDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<TermView> {
    const term = await this.prisma.client.term.findUnique({ where: { id } });
    if (!term) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Term not found' });
    await this.guard.assertGenerationEditable(term.generationId);

    const startDate =
      dto.startDate === undefined
        ? term.startDate
        : dto.startDate === null
          ? null
          : parseDateOnly(dto.startDate);
    const endDate =
      dto.endDate === undefined
        ? term.endDate
        : dto.endDate === null
          ? null
          : parseDateOnly(dto.endDate);
    assertDateRange(startDate, endDate);

    const updated = await this.prisma.client.$transaction(async (tx) => {
      const t = await tx.term.update({
        where: { id },
        data: { name: dto.name ?? term.name, startDate, endDate },
      });
      await this.guard.bumpCacheVersion(term.generationId, tx);
      await this.audit.record(
        {
          action: 'term.updated',
          actorUserId: actor.userId,
          entityType: 'term',
          entityId: id,
          metadata: { changes: dto },
          context: meta,
        },
        tx,
      );
      return t;
    });
    return toTermView(updated);
  }
}
