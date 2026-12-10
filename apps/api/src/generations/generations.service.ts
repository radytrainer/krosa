import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  applyGradeDefaults,
  applyTermDefaults,
  graduatedGenerationWhere,
  writableGenerationWhere,
  type Generation,
  type Prisma,
  type Term,
} from '@ssrs/database';
import {
  generationStatus,
  schoolToday,
  TERMS_PER_GENERATION,
  type ChatNotificationKind,
  type CodeChangeCheck,
  type GenerationLifecycle,
} from '@ssrs/shared';
import { readTermMeta, sameGeneration, TERM_META_TAB, type SheetsReader } from '@ssrs/sheets';
import { setTermVisibility } from '@ssrs/sync';
import {
  AcademicGuardService,
  GENERATION_ARCHIVED,
  GENERATION_GRADUATED,
} from '../academic/academic-guard.service.js';
import { RateLimiter } from '../auth/login-rate-limiter.js';
import { RateLimitedException } from '../common/rate-limited.exception.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { formatDateOnly, parseDateOnly } from '../common/dates.js';
import { FollowupService } from '../followup/followup.service.js';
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
import { SHEETS_READER } from '../sheets-sources/sheets-reader.provider.js';
import type {
  CreateGenerationDto,
  ListGenerationsQueryDto,
  UpdateGenerationDto,
  UpdateTermDto,
} from './generations.dto.js';
import { GENERATION_CODE_PATTERN } from './generations.dto.js';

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
  /** Computed: GRADUATED = ACTIVE with an end date before today (Phnom Penh). */
  status: GenerationLifecycle;
  /** No end date: the generation never graduates by itself (warning). */
  endDateMissing: boolean;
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

/** The code-change check reads Google: cache each sheet's _meta code briefly, limit per admin. */
const META_CACHE_MS = 60_000;
const META_CACHE_MAX = 500;
const CODE_CHANGE_LIMIT = { limit: 20, windowSeconds: 60 };

export function toTermView(t: Term): TermView {
  return {
    id: t.id,
    number: t.number,
    name: t.name,
    startDate: formatDateOnly(t.startDate),
    endDate: formatDateOnly(t.endDate),
  };
}

export function toView(g: Generation, now: Date = new Date()): GenerationView {
  return {
    id: g.id,
    code: g.code,
    name: g.name,
    startDate: formatDateOnly(g.startDate),
    endDate: formatDateOnly(g.endDate),
    batchNumber: g.batchNumber,
    status: generationStatus(g, now),
    endDateMissing: g.endDate === null,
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

/** A release (and its Follow-up queuing) may take longer than Prisma's 5 s default. */
const RELEASE_TX = { maxWait: 10_000, timeout: 30_000 } as const;

@Injectable()
export class GenerationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly guard: AcademicGuardService,
    private readonly groupChat: GroupChatService,
    @Inject(SHEETS_READER) private readonly reader: SheetsReader,
    private readonly limiter: RateLimiter,
    private readonly followup: FollowupService,
  ) {}

  private readonly metaCache = new Map<string, { value: string | null; expiresAt: number }>();

  /**
   * What changing the code to `code` would do (Active generations only). Reads only the _meta
   * tab of each ACTIVE / PENDING sheet, cached per generation for a minute so typing does not
   * call Google on every keystroke; rate-limited per admin. A sheet that cannot be read never
   * blocks the change.
   */
  async checkCodeChange(id: string, code: string, actor: AuthUser): Promise<CodeChangeCheck> {
    const limit = await this.limiter.hit('code-change', actor.userId, CODE_CHANGE_LIMIT);
    if (!limit.allowed) {
      throw new RateLimitedException(
        limit.retryAfterSeconds,
        'RATE_LIMITED',
        'Too many checks. Try again in a moment.',
      );
    }
    const generation = await this.prisma.client.generation.findUnique({
      where: { id },
      select: { code: true },
    });
    if (!generation)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    await this.guard.assertGenerationEditable(id);
    const valid = GENERATION_CODE_PATTERN.test(code);
    const taken = valid
      ? await this.prisma.client.generation.findFirst({
          where: { code: { equals: code, mode: 'insensitive' }, id: { not: id } },
          select: { id: true },
        })
      : null;
    const sources = await this.prisma.client.googleSheetSource.findMany({
      where: { generationId: id, status: { in: ['ACTIVE', 'PENDING'] } },
      select: { spreadsheetId: true },
    });
    const sheets = {
      total: sources.length,
      willMismatch: 0,
      alreadyNew: 0,
      other: 0,
      unreadable: 0,
    };
    if (!valid) return { code, valid, taken: false, sheets };
    const found = await Promise.all(sources.map((s) => this.cachedMetaCode(id, s.spreadsheetId)));
    for (const value of found) {
      if (value === null) sheets.unreadable += 1;
      else if (sameGeneration(value, code)) sheets.alreadyNew += 1;
      else if (sameGeneration(value, generation.code)) sheets.willMismatch += 1;
      else sheets.other += 1;
    }
    return { code, valid, taken: taken !== null, sheets };
  }

  /** `metaGenerationCode`, remembered per generation and sheet for META_CACHE_MS. */
  private async cachedMetaCode(generationId: string, spreadsheetId: string) {
    const key = `${generationId}:${spreadsheetId}`;
    const now = Date.now();
    const hit = this.metaCache.get(key);
    if (hit && hit.expiresAt > now) return hit.value;
    const value = await this.metaGenerationCode(spreadsheetId);
    if (this.metaCache.size >= META_CACHE_MAX) {
      for (const [k, v] of this.metaCache) if (v.expiresAt <= now) this.metaCache.delete(k);
      if (this.metaCache.size >= META_CACHE_MAX) this.metaCache.clear();
    }
    this.metaCache.set(key, { value, expiresAt: now + META_CACHE_MS });
    return value;
  }

  /** The _meta generation_code of a spreadsheet; null when unreadable, missing or blank. */
  private async metaGenerationCode(spreadsheetId: string): Promise<string | null> {
    try {
      const metadata = await this.reader.getMetadata(spreadsheetId);
      const tab = metadata.tabs.find(
        (t) => t.title.trim().toLowerCase() === TERM_META_TAB.toLowerCase(),
      );
      if (!tab) return null;
      const [grid] = await this.reader.readTabs(spreadsheetId, [tab.title]);
      const value = readTermMeta(grid ?? []).found.generationCode;
      return value === null || value.trim() === '' ? null : value;
    } catch {
      return null;
    }
  }

  /** Changes the code of an Active generation (unique, same rule as create). */
  async updateCode(
    id: string,
    code: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<GenerationDetailView> {
    const existing = await this.prisma.client.generation.findUnique({
      where: { id },
      select: { code: true },
    });
    if (!existing)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    await this.guard.assertGenerationEditable(id);
    if (existing.code === code) {
      throw new UnprocessableEntityException({
        code: 'CODE_UNCHANGED',
        message: 'The new code is the same as the current one.',
      });
    }
    try {
      await this.prisma.client.$transaction(async (tx) => {
        await this.guard.assertGenerationEditable(id, tx);
        await tx.generation.update({ where: { id }, data: { code } });
        // The integration's student object carries the generation code: every student of the
        // generation changed for an incremental sync (S2). Not a returned column, so by hand.
        await tx.$executeRaw`UPDATE students SET profile_updated_at = clock_timestamp() WHERE generation_id = ${id}::uuid`;
        await this.guard.bumpCacheVersion(id, tx);
        await this.audit.record(
          {
            action: 'generation.code_changed',
            actorUserId: actor.userId,
            entityType: 'generation',
            entityId: id,
            metadata: { from: existing.code, to: code },
            context: meta,
          },
          tx,
        );
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException({
          code: 'GENERATION_CODE_EXISTS',
          message: `A generation with code "${code}" already exists`,
        });
      }
      throw err;
    }
    return this.get(id);
  }

  async list(query: ListGenerationsQueryDto): Promise<Paginated<GenerationView>> {
    const today = schoolToday(new Date());
    const statusWhere: Prisma.GenerationWhereInput =
      query.status === 'ACTIVE'
        ? writableGenerationWhere(today)
        : query.status === 'GRADUATED'
          ? graduatedGenerationWhere(today)
          : query.status === 'ARCHIVED'
            ? { status: 'ARCHIVED' }
            : {};
    const where: Prisma.GenerationWhereInput = {
      AND: [statusWhere],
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
    return paginated(
      rows.map((g) => toView(g)),
      total,
      query,
    );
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
    const { subjects, outcome, followup } = await this.prisma.client.$transaction(async (tx) => {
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
      // Follow-up posts on every release action, even of a released term (FU15); never on hide.
      const queued = visible
        ? await this.followup.queueInRelease(tx, {
            termId,
            trigger: 'TERM',
            actorUserId: actor.userId,
          })
        : null;
      return { subjects: change.subjects, outcome: notice, followup: queued };
    }, RELEASE_TX);
    await this.groupChat.enqueueAfterCommit([outcome.notificationId]);
    await this.followup.enqueueAfterCommit([followup]);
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
    const now = new Date();
    await this.prisma.client.$transaction(async (tx) => {
      // Decide on the locked row, so an archive or another edit cannot slip in between.
      await tx.$queryRaw`SELECT id FROM generations WHERE id = ${id}::uuid FOR UPDATE`;
      const existing = await tx.generation.findUnique({ where: { id } });
      if (!existing)
        throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
      // A graduated generation still takes its end date, name and batch number (decisions GL);
      // the start date stays read-only like every other change.
      const statusBefore = generationStatus(existing, now);
      if (statusBefore === 'ARCHIVED') throw new ConflictException(GENERATION_ARCHIVED);
      if (statusBefore === 'GRADUATED' && dto.startDate !== undefined)
        throw new ConflictException(GENERATION_GRADUATED);

      const startDate = dto.startDate ? parseDateOnly(dto.startDate) : existing.startDate;
      const endDate =
        dto.endDate === undefined
          ? existing.endDate
          : dto.endDate === null
            ? null
            : parseDateOnly(dto.endDate);
      assertDateRange(startDate, endDate);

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
      const { endDate: _endDate, ...others } = dto;
      const from = formatDateOnly(existing.endDate);
      const to = formatDateOnly(endDate);
      const endDateChanged = dto.endDate !== undefined && from !== to;
      // Every PATCH is audited: a changed end date on its own entry, everything else (an
      // unchanged end date included) as generation.updated.
      if (!endDateChanged || Object.keys(others).length > 0) {
        await this.audit.record(
          {
            action: 'generation.updated',
            actorUserId: actor.userId,
            entityType: 'generation',
            entityId: id,
            metadata: { changes: endDateChanged ? others : dto },
            context: meta,
          },
          tx,
        );
      }
      if (endDateChanged) {
        await this.audit.record(
          {
            action: 'generation.end_date_changed',
            actorUserId: actor.userId,
            entityType: 'generation',
            entityId: id,
            metadata: {
              from,
              to,
              statusBefore,
              statusAfter: generationStatus({ status: existing.status, endDate }, now),
            },
            context: meta,
          },
          tx,
        );
      }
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
      select: { status: true, endDate: true },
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
            // Unarchiving stores ACTIVE; the end date decides whether it is Active or Graduated.
            ...(status === 'ACTIVE'
              ? {
                  metadata: {
                    resultingStatus: generationStatus(
                      { status, endDate: existing.endDate },
                      new Date(),
                    ),
                  },
                }
              : {}),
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
