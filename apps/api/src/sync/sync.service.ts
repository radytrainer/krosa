import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { writableGenerationWhere, type Prisma, type SyncJob } from '@ssrs/database';
import { generationStatus, schoolToday } from '@ssrs/shared';
import { GENERATION_ARCHIVED, GENERATION_GRADUATED } from '../academic/academic-guard.service.js';
import { failJob, previewGate } from '@ssrs/sync';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { RateLimiter } from '../auth/login-rate-limiter.js';
import {
  paginated,
  skipTake,
  type Paginated,
  type PaginationQueryDto,
} from '../common/pagination.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { RateLimitedException } from '../common/rate-limited.exception.js';
import type { RequestMeta } from '../common/request-meta.js';
import { GroupChatService } from '../group-chat/group-chat.service.js';
import { PrismaService } from '../infra/prisma.service.js';
import {
  sourceReleaseViews,
  type SourceReleaseView,
} from '../sheets-sources/source-release.service.js';
import { SyncQueueService } from './sync-queue.service.js';
import type {
  ListSyncErrorsQueryDto,
  ListSyncJobsQueryDto,
  RequestSyncDto,
  SyncPlanQueryDto,
} from './sync.dto.js';

const SYNC_REQUEST_LIMIT = { limit: 10, windowSeconds: 60 };
const RETRYABLE = new Set(['FAILED', 'SUCCEEDED_WITH_ERRORS']);

const JOB_INCLUDE = {
  source: {
    select: {
      id: true,
      label: true,
      spreadsheetId: true,
      generation: { select: { id: true, code: true, name: true } },
      term: { select: { id: true, number: true, name: true } },
    },
  },
  generation: { select: { id: true, code: true, name: true } },
  requestedBy: { select: { id: true, username: true } },
  student: { select: { id: true, studentCode: true } },
} satisfies Prisma.SyncJobInclude;

type JobRow = Prisma.SyncJobGetPayload<{ include: typeof JOB_INCLUDE }>;

export interface SyncJobView {
  id: string;
  scope: SyncJob['scope'];
  status: SyncJob['status'];
  phase: string | null;
  progress: { current: number; total: number };
  counts: unknown;
  errorCount: number;
  warningCount: number;
  failureCode: string | null;
  failureMessage: string | null;
  source: {
    id: string;
    label: string;
    spreadsheetId: string;
    generation: { id: string; code: string; name: string };
    term: { id: string; number: number; name: string };
  } | null;
  generation: { id: string; code: string; name: string } | null;
  /** Scope ALL only: the term number this run was limited to. */
  termNumber: number | null;
  /** "Release scores after sync" was ticked: a successful run releases the term. */
  releaseAfterSync: boolean;
  requestedBy: { id: string; username: string };
  /** A student sync (decisions.md SS1): labelled "Student <ID>". Null: a full sync. */
  student: { id: string; studentCode: string } | null;
  parentId: string | null;
  retryOfId: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

function toView(j: JobRow): SyncJobView {
  return {
    id: j.id,
    scope: j.scope,
    status: j.status,
    phase: j.phase,
    progress: { current: j.progressCurrent, total: j.progressTotal },
    counts: j.counts,
    errorCount: j.errorCount,
    warningCount: j.warningCount,
    failureCode: j.failureCode,
    failureMessage: j.failureMessage,
    source: j.source,
    generation: j.generation,
    termNumber: j.termNumber,
    releaseAfterSync: j.releaseAfterSync,
    requestedBy: j.requestedBy,
    student: j.student,
    parentId: j.parentId,
    retryOfId: j.retryOfId,
    queuedAt: j.queuedAt.toISOString(),
    startedAt: j.startedAt?.toISOString() ?? null,
    finishedAt: j.finishedAt?.toISOString() ?? null,
  };
}

interface Target {
  scope: 'SOURCE' | 'GENERATION' | 'ALL';
  sourceId?: string | null;
  generationId?: string | null;
  termNumber?: number | null;
  previewId?: string | null;
  releaseAfterSync?: boolean;
}

export interface SyncTargetOption {
  id: string;
  code: string;
  name: string;
  terms: { id: string; number: number; name: string }[];
}

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: SyncQueueService,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiter,
    private readonly groupChat: GroupChatService,
  ) {}

  async request(
    dto: RequestSyncDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<{ jobId: string }> {
    const limit = await this.limiter.hit('sync:request', actor.userId, SYNC_REQUEST_LIMIT);
    if (!limit.allowed) throw new RateLimitedException(limit.retryAfterSeconds);
    if (dto.scope === 'TERM') {
      const sourceId = await this.termSource(dto.generationId ?? '', dto.termId ?? '');
      return this.start(
        { scope: 'SOURCE', sourceId, releaseAfterSync: dto.releaseAfterSync ?? false },
        actor,
        meta,
        null,
      );
    }
    return this.start(
      {
        scope: dto.scope,
        sourceId: dto.sourceId,
        generationId: dto.generationId,
        termNumber: dto.scope === 'ALL' ? dto.termNumber : null,
        previewId: dto.previewId,
        releaseAfterSync: dto.releaseAfterSync ?? false,
      },
      actor,
      meta,
      null,
    );
  }

  /** Resolves a Generation + Term pair to that term's active workbook. */
  private async termSource(generationId: string, termId: string): Promise<string> {
    const generation = await this.prisma.client.generation.findUnique({
      where: { id: generationId },
    });
    if (!generation)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    const term = await this.prisma.client.term.findFirst({ where: { id: termId, generationId } });
    if (!term) {
      throw new UnprocessableEntityException({
        code: 'TERM_NOT_IN_GENERATION',
        message: `This term does not belong to ${generation.name}.`,
      });
    }
    const source = await this.prisma.client.googleSheetSource.findFirst({
      where: { termId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (!source) {
      throw new UnprocessableEntityException({
        code: 'NO_WORKBOOK_FOR_TERM',
        message: `${generation.name}, ${term.name} has no active workbook.`,
      });
    }
    return source.id;
  }

  /**
   * The workbooks a Sync Center sync would cover, with each one's release state, so the
   * confirmation can say what students will see. Same selection as `start`. Changes nothing.
   */
  async plan(query: SyncPlanQueryDto): Promise<SourceReleaseView[]> {
    if (query.scope === 'TERM') {
      const sourceId = await this.termSource(query.generationId ?? '', query.termId ?? '');
      return sourceReleaseViews(
        this.prisma.client,
        { id: sourceId },
        { botConfigured: this.groupChat.botConfigured },
      );
    }
    return sourceReleaseViews(
      this.prisma.client,
      multiSourceWhere({
        scope: query.scope,
        generationId: query.generationId,
        termNumber: query.scope === 'ALL' ? query.termNumber : null,
      }),
      { botConfigured: this.groupChat.botConfigured },
    );
  }

  /** Generation and Term options for the sync form: active generations with their terms. */
  async targets(): Promise<SyncTargetOption[]> {
    return this.prisma.client.generation.findMany({
      where: writableGenerationWhere(schoolToday(new Date())),
      orderBy: [{ startDate: 'desc' }, { code: 'asc' }],
      select: {
        id: true,
        code: true,
        name: true,
        terms: { orderBy: { number: 'asc' }, select: { id: true, number: true, name: true } },
      },
    });
  }

  async retry(jobId: string, actor: AuthUser, meta: RequestMeta): Promise<{ jobId: string }> {
    const limit = await this.limiter.hit('sync:request', actor.userId, SYNC_REQUEST_LIMIT);
    if (!limit.allowed) throw new RateLimitedException(limit.retryAfterSeconds);
    const job = await this.prisma.client.syncJob.findUnique({ where: { id: jobId } });
    if (!job) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Sync job not found' });
    if (job.studentId || job.studentChangeHash) {
      // The confirmed changes were those of one preview: a retry needs a new one.
      throw new ConflictException({
        code: 'STUDENT_SYNC_RETRY',
        message: 'Run the preview again.',
      });
    }
    if (!RETRYABLE.has(job.status)) {
      throw new ConflictException({
        code: 'JOB_NOT_RETRYABLE',
        message: 'Only failed or partially failed jobs can be retried.',
      });
    }
    // A preview authorizes one sync. A retry of an active sheet archives nothing, and releases
    // nothing: release is asked for at the confirmation, which a retry skips.
    return this.start({ ...job, previewId: null, releaseAfterSync: false }, actor, meta, job.id);
  }

  /** The confirmed preview a job applies. It decides which subjects the job may archive. */
  private async boundPreview(sourceId: string, previewId: string | null | undefined) {
    const preview = await this.prisma.client.sheetPreview.findFirst({
      where: {
        sourceId,
        invalidatedAt: null,
        confirmedAt: { not: null },
        ...(previewId ? { id: previewId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!preview) {
      throw new UnprocessableEntityException({
        code: 'PREVIEW_STALE',
        message: 'This preview is out of date. Run a new one.',
      });
    }
    return preview.id;
  }

  /** Creates the job rows, then enqueues per-source jobs (after commit, so the worker sees them). */
  private async start(
    target: Target,
    actor: AuthUser,
    meta: RequestMeta,
    retryOfId: string | null,
  ): Promise<{ jobId: string }> {
    const db = this.prisma.client;
    if (target.scope === 'SOURCE') {
      const source = await db.googleSheetSource.findUnique({
        where: { id: target.sourceId ?? '' },
        include: { generation: { select: { status: true, endDate: true } } },
      });
      if (!source)
        throw new NotFoundException({ code: 'NOT_FOUND', message: 'Spreadsheet source not found' });
      if (source.status === 'DISABLED') {
        throw new ConflictException({
          code: 'SOURCE_DISABLED',
          message: 'This spreadsheet source is disabled.',
        });
      }
      const lifecycle = generationStatus(source.generation, new Date());
      if (lifecycle === 'ARCHIVED') throw new ConflictException(GENERATION_ARCHIVED);
      if (lifecycle === 'GRADUATED') throw new ConflictException(GENERATION_GRADUATED);
      const confirmed = await db.sheetTabMapping.count({
        where: { sourceId: source.id, status: 'CONFIRMED' },
      });
      if (confirmed === 0) {
        throw new UnprocessableEntityException({
          code: 'NO_CONFIRMED_TABS',
          message: 'Confirm at least one subject tab before syncing this workbook.',
        });
      }
      if (source.status === 'PENDING') {
        const gate = await previewGate(db, source.id, null);
        if (gate) throw new UnprocessableEntityException(gate);
      }
      const previewId =
        source.status === 'PENDING' || target.previewId
          ? await this.boundPreview(source.id, target.previewId)
          : null;
      const job = await this.createSourceJob(
        source,
        actor.userId,
        null,
        retryOfId,
        previewId,
        target.releaseAfterSync ?? false,
      );
      if (!job.ok) {
        throw new ConflictException({
          code: 'SYNC_IN_PROGRESS',
          message: 'A sync of this term is already queued or running.',
          jobId: job.activeJobId,
        });
      }
      await this.recordRequest(job.id, target, actor, meta, retryOfId);
      await this.enqueueOrFail([job.id]);
      return { jobId: job.id };
    }

    if (target.scope === 'GENERATION') {
      const generation = await db.generation.findUnique({
        where: { id: target.generationId ?? '' },
      });
      if (!generation)
        throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
      const lifecycle = generationStatus(generation, new Date());
      if (lifecycle === 'ARCHIVED') throw new ConflictException(GENERATION_ARCHIVED);
      if (lifecycle === 'GRADUATED') throw new ConflictException(GENERATION_GRADUATED);
    }
    const sources = await db.googleSheetSource.findMany({
      where: multiSourceWhere(target),
      select: { id: true, label: true, termId: true },
      orderBy: { createdAt: 'asc' },
    });
    if (sources.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NO_SOURCES',
        message: 'There are no active spreadsheets to synchronize.',
      });
    }

    // Each child is committed independently (SYNC-06); busy sources are skipped and reported.
    const parent = await db.syncJob.create({
      data: {
        scope: target.scope,
        generationId: target.scope === 'GENERATION' ? target.generationId : null,
        termNumber: target.scope === 'ALL' ? (target.termNumber ?? null) : null,
        requestedById: actor.userId,
        retryOfId,
        progressTotal: sources.length,
        releaseAfterSync: target.releaseAfterSync ?? false,
      },
    });
    const childIds: string[] = [];
    const busy: { id: string; label: string; activeJobId: string | null }[] = [];
    for (const source of sources) {
      const child = await this.createSourceJob(
        source,
        actor.userId,
        parent.id,
        null,
        null,
        target.releaseAfterSync ?? false,
      );
      if (child.ok) childIds.push(child.id);
      else busy.push({ id: source.id, label: source.label, activeJobId: child.activeJobId });
    }
    if (childIds.length === 0) {
      await db.syncJob.delete({ where: { id: parent.id } });
      throw new ConflictException({
        code: 'SYNC_IN_PROGRESS',
        message: 'Every spreadsheet already has a sync queued or running.',
      });
    }
    if (busy.length > 0) {
      await db.syncError.createMany({
        data: busy.map((b) => ({
          jobId: parent.id,
          severity: 'WARNING' as const,
          code: 'SOURCE_BUSY',
          message: `Spreadsheet "${b.label}" was skipped because a sync of it is already queued or running.`,
        })),
      });
    }
    await db.syncJob.update({
      where: { id: parent.id },
      data: { progressTotal: childIds.length, warningCount: busy.length },
    });
    await this.recordRequest(parent.id, target, actor, meta, retryOfId, {
      sources: childIds.length,
      skipped: busy.length,
    });
    await this.enqueueOrFail(childIds);
    return { jobId: parent.id };
  }

  private async createSourceJob(
    source: { id: string; termId: string },
    requestedById: string,
    parentId: string | null,
    retryOfId: string | null,
    previewId: string | null = null,
    releaseAfterSync = false,
  ): Promise<{ ok: true; id: string } | { ok: false; activeJobId: string | null }> {
    try {
      const job = await this.prisma.client.syncJob.create({
        data: {
          scope: 'SOURCE',
          sourceId: source.id,
          termId: source.termId,
          requestedById,
          parentId,
          retryOfId,
          previewId,
          releaseAfterSync,
        },
      });
      return { ok: true, id: job.id };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const active = await this.prisma.client.syncJob.findFirst({
        where: { scope: 'SOURCE', termId: source.termId, finishedAt: null },
        select: { id: true },
      });
      return { ok: false, activeJobId: active?.id ?? null };
    }
  }

  private async recordRequest(
    jobId: string,
    target: Target,
    actor: AuthUser,
    meta: RequestMeta,
    retryOfId: string | null,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await this.audit.record({
      action: retryOfId ? 'sync.retried' : 'sync.requested',
      actorUserId: actor.userId,
      entityType: 'sync_job',
      entityId: jobId,
      metadata: {
        scope: target.scope,
        sourceId: target.sourceId ?? null,
        generationId: target.generationId ?? null,
        termNumber: target.termNumber ?? null,
        retryOfId,
        releaseAfterSync: target.releaseAfterSync ?? false,
        ...extra,
      },
      context: meta,
    });
  }

  /** A job that cannot be queued must not stay QUEUED forever (it would also block its source). */
  private async enqueueOrFail(jobIds: string[]): Promise<void> {
    const failed: string[] = [];
    for (const id of jobIds) {
      try {
        await this.queue.enqueue(id);
      } catch (err) {
        this.logger.error(
          `Failed to enqueue sync job ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        await failJob(
          this.prisma.client,
          id,
          'ENQUEUE_FAILED',
          'The job queue is unavailable. Try again later.',
        );
        failed.push(id);
      }
    }
    if (failed.length === jobIds.length) {
      throw new ServiceUnavailableException({
        code: 'QUEUE_UNAVAILABLE',
        message: 'The job queue is unavailable. Try again later.',
      });
    }
  }

  async list(query: ListSyncJobsQueryDto): Promise<Paginated<SyncJobView>> {
    const where: Prisma.SyncJobWhereInput = {
      ...(query.includeChildren ? {} : { parentId: null }),
      ...(query.status ? { status: query.status } : {}),
      ...(query.scope ? { scope: query.scope } : {}),
      ...(query.sourceId ? { sourceId: query.sourceId } : {}),
      ...(query.generationId
        ? {
            OR: [
              { generationId: query.generationId },
              { source: { generationId: query.generationId } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.syncJob.findMany({
        where,
        include: JOB_INCLUDE,
        orderBy: { queuedAt: 'desc' },
        ...skipTake(query),
      }),
      this.prisma.client.syncJob.count({ where }),
    ]);
    return paginated(rows.map(toView), total, query);
  }

  async get(id: string): Promise<SyncJobView & { children: SyncJobView[] }> {
    const job = await this.prisma.client.syncJob.findUnique({
      where: { id },
      include: { ...JOB_INCLUDE, children: { include: JOB_INCLUDE, orderBy: { queuedAt: 'asc' } } },
    });
    if (!job) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Sync job not found' });
    return { ...toView(job), children: job.children.map(toView) };
  }

  /**
   * Issues of a job. Issues are stored on the per-source job that found them, so a parent job
   * reads its children's rows as well as its own (job-level warnings). Nothing is copied.
   */
  async errors(id: string, query: ListSyncErrorsQueryDto) {
    const totals = await this.prisma.client.syncJob.findUnique({
      where: { id },
      select: { errorCount: true, warningCount: true },
    });
    if (!totals) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Sync job not found' });
    const ofJob: Prisma.SyncErrorWhereInput = { OR: [{ jobId: id }, { job: { parentId: id } }] };
    const where: Prisma.SyncErrorWhereInput = {
      ...ofJob,
      ...(query.severity ? { severity: query.severity } : {}),
      ...(query.code ? { code: query.code } : {}),
      ...(query.sheetTab ? { sheetTab: query.sheetTab } : {}),
      ...(query.sourceId ? { job: { sourceId: query.sourceId } } : {}),
    };
    const [rows, total, stored, tabs] = await Promise.all([
      this.prisma.client.syncError.findMany({
        where,
        include: { job: { select: { source: { select: { id: true, label: true } } } } },
        orderBy: [
          { severity: 'asc' },
          { sheetTab: 'asc' },
          { rowNumber: 'asc' },
          { createdAt: 'asc' },
          { id: 'asc' },
        ],
        ...skipTake(query),
      }),
      this.prisma.client.syncError.count({ where }),
      this.prisma.client.syncError.count({ where: ofJob }),
      this.prisma.client.syncError.findMany({
        where: { ...ofJob, sheetTab: { not: null } },
        distinct: ['sheetTab'],
        select: { sheetTab: true },
        orderBy: { sheetTab: 'asc' },
      }),
    ]);
    return {
      ...paginated(
        rows.map(({ jobId: _jobId, job, ...e }) => ({
          ...e,
          source: job.source,
          createdAt: e.createdAt.toISOString(),
        })),
        total,
        query,
      ),
      /** Every tab with issues in this job, for the filter (not limited by the filters). */
      tabs: tabs.flatMap((t) => (t.sheetTab ? [t.sheetTab] : [])),
      /** Issues counted on the job but past the per-job storage cap, so not listed. */
      notListed: Math.max(0, totals.errorCount + totals.warningCount - stored),
    };
  }

  async sourceHistory(
    sourceId: string,
    query: PaginationQueryDto,
  ): Promise<Paginated<SyncJobView>> {
    const source = await this.prisma.client.googleSheetSource.findUnique({
      where: { id: sourceId },
      select: { id: true },
    });
    if (!source)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Spreadsheet source not found' });
    const listQuery: ListSyncJobsQueryDto = {
      page: query.page,
      pageSize: query.pageSize,
      sourceId,
      includeChildren: true,
    };
    return this.list(listQuery);
  }
}

/** The active, confirmed workbooks a GENERATION or ALL sync covers. */
function multiSourceWhere(target: Target): Prisma.GoogleSheetSourceWhereInput {
  return {
    status: 'ACTIVE',
    tabMappings: { some: { status: 'CONFIRMED' } },
    // Archived and graduated generations never sync.
    generation: writableGenerationWhere(schoolToday(new Date())),
    ...(target.scope === 'GENERATION' ? { generationId: target.generationId ?? '' } : {}),
    ...(target.termNumber ? { term: { number: target.termNumber } } : {}),
  };
}
