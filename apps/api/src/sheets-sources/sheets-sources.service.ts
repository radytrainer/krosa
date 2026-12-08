import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { writableGenerationWhere, type Prisma } from '@ssrs/database';
import { schoolToday } from '@ssrs/shared';
import {
  checkTermWorkbook,
  capMetaValue,
  isMetaIssueCode,
  parseSpreadsheetUrl,
  type SheetsReader,
  type TermWorkbookCheck,
} from '@ssrs/sheets';
import { AcademicGuardService } from '../academic/academic-guard.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import { toHttpError } from './sheets-errors.js';
import { SHEETS_READER } from './sheets-reader.provider.js';
import type {
  ChangeSheetDto,
  CheckSheetDto,
  CreateTermSourceDto,
  UpdateSourceDto,
} from './sheets-sources.dto.js';

/** Issues returned by tab detection are capped to keep responses bounded. */
export const DETECT_ISSUE_LIMIT = 500;

/** Audit action for a sheet refused because its `_meta` is missing or names another term. */
export const CONNECT_BLOCKED_ACTION = 'source.connect.blocked';
/**
 * A /change or connect refused for the same reason as the same admin's last /check of that sheet
 * (same term, spreadsheet, code and `_meta` values) within this window is the same attempt and is
 * not audited again. Repeated /check, /change or connect requests each record an entry.
 */
export const CONNECT_BLOCKED_DEDUP_MS = 10 * 60 * 1000;

/** Which route tried to use a sheet; recorded with a blocked attempt. */
export type ConnectRoute = 'connect' | 'check' | 'change';

interface ConnectAttempt {
  route: ConnectRoute;
  actor: AuthUser;
  meta: RequestMeta;
}

/** The parts of a `source.connect.blocked` entry compared for de-duplication. */
interface BlockedMetadata {
  route?: unknown;
  spreadsheetId?: unknown;
  code?: unknown;
  found?: { generationCode?: unknown; term?: unknown } | null;
}

interface CheckedTerm {
  id: string;
  number: number;
  generationId: string;
  generation: { id: string; code: string; name: string };
}

const SOURCE_INCLUDE = {
  generation: { select: { id: true, code: true, name: true } },
  term: { select: { id: true, number: true, name: true } },
  createdBy: { select: { id: true, username: true } },
  _count: { select: { offerings: { where: { status: 'ACTIVE' } } } },
} satisfies Prisma.GoogleSheetSourceInclude;

type SourceRow = Prisma.GoogleSheetSourceGetPayload<{ include: typeof SOURCE_INCLUDE }>;

export interface SourceView {
  id: string;
  generation: { id: string; code: string; name: string };
  term: { id: string; number: number; name: string };
  rosterTab: string;
  spreadsheetId: string;
  spreadsheetUrl: string;
  label: string;
  spreadsheetTitle: string | null;
  status: 'ACTIVE' | 'PENDING' | 'DISABLED';
  lastSyncedAt: string | null;
  lastSyncJobId: string | null;
  ownedOfferings: number;
  createdBy: { id: string; username: string };
  createdAt: string;
}

export interface SheetCheck {
  spreadsheetId: string;
  spreadsheetTitle: string;
  tabs: string[];
}

export interface TermWorkbooksView {
  generation: { id: string; code: string; name: string };
  term: { id: string; number: number; name: string };
  active: SourceView | null;
  pending: (SourceView & { previewState: 'NONE' | 'NOT_CONFIRMED' | 'CONFIRMED' }) | null;
  /** Earlier sheets of this term, newest first. */
  history: SourceView[];
  /** The sync queued or running for this term, if any. */
  runningJobId: string | null;
}

const SHEET_ID_IN_USE = {
  code: 'SOURCE_EXISTS',
  message: 'This spreadsheet is connected to another term.',
};

const SAME_SHEET = {
  code: 'SAME_SHEET',
  message: 'This sheet is already the active sheet of this term.',
};

function toView(s: SourceRow): SourceView {
  return {
    id: s.id,
    generation: s.generation,
    term: s.term,
    rosterTab: s.rosterTab,
    spreadsheetId: s.spreadsheetId,
    spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${s.spreadsheetId}/edit`,
    label: s.label,
    spreadsheetTitle: s.spreadsheetTitle,
    status: s.status,
    lastSyncedAt: s.lastSyncedAt?.toISOString() ?? null,
    lastSyncJobId: s.lastSyncJobId,
    ownedOfferings: s._count.offerings,
    createdBy: s.createdBy,
    createdAt: s.createdAt.toISOString(),
  };
}

@Injectable()
export class SheetsSourcesService {
  private readonly logger = new Logger(SheetsSourcesService.name);

  constructor(
    @Inject(SHEETS_READER) private readonly reader: SheetsReader,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly guard: AcademicGuardService,
  ) {}

  serviceAccount(): { configured: boolean; email: string | null } {
    return {
      configured: this.reader.serviceAccountEmail !== null,
      email: this.reader.serviceAccountEmail,
    };
  }

  async list(generationId: string): Promise<SourceView[]> {
    const generation = await this.prisma.client.generation.findUnique({
      where: { id: generationId },
      select: { id: true },
    });
    if (!generation)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
    const rows = await this.prisma.client.googleSheetSource.findMany({
      where: { generationId },
      include: SOURCE_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(toView);
  }

  async get(id: string): Promise<SourceView> {
    const row = await this.prisma.client.googleSheetSource.findUnique({
      where: { id },
      include: SOURCE_INCLUDE,
    });
    if (!row)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Spreadsheet source not found' });
    return toView(row);
  }

  /** Every term of the active generations with its current, pending and earlier sheets. */
  async byTerm(): Promise<TermWorkbooksView[]> {
    const db = this.prisma.client;
    // Graduated generations are read-only: hidden here like archived ones.
    const writable = writableGenerationWhere(schoolToday(new Date()));
    const [terms, sources, previews, jobs] = await Promise.all([
      db.term.findMany({
        where: { generation: writable },
        include: { generation: { select: { id: true, code: true, name: true } } },
        orderBy: [{ generation: { startDate: 'desc' } }, { number: 'asc' }],
      }),
      db.googleSheetSource.findMany({
        where: { generation: writable },
        include: SOURCE_INCLUDE,
        orderBy: { updatedAt: 'desc' },
      }),
      db.sheetPreview.findMany({
        where: { invalidatedAt: null, source: { status: 'PENDING' } },
        orderBy: { createdAt: 'desc' },
        distinct: ['sourceId'],
      }),
      db.syncJob.findMany({
        where: { scope: 'SOURCE', finishedAt: null, termId: { not: null } },
        select: { id: true, termId: true },
      }),
    ]);
    const previewBySource = new Map(previews.map((p) => [p.sourceId, p]));
    return terms.map((term) => {
      const own = sources.filter((s) => s.termId === term.id);
      const active = own.find((s) => s.status === 'ACTIVE');
      const pending = own.find((s) => s.status === 'PENDING');
      const preview = pending && previewBySource.get(pending.id);
      return {
        generation: term.generation,
        term: { id: term.id, number: term.number, name: term.name },
        active: active ? toView(active) : null,
        pending: pending
          ? {
              ...toView(pending),
              previewState: preview
                ? preview.confirmedAt
                  ? ('CONFIRMED' as const)
                  : ('NOT_CONFIRMED' as const)
                : ('NONE' as const),
            }
          : null,
        history: own.filter((s) => s.status === 'DISABLED').map(toView),
        runningJobId: jobs.find((j) => j.termId === term.id)?.id ?? null,
      };
    });
  }

  /** Valid link, existing term, editable generation. Reads nothing from Google. */
  private async resolveTerm(termId: string, url: string) {
    const parsed = parseSpreadsheetUrl(url);
    if (!parsed.ok)
      throw new UnprocessableEntityException({ code: parsed.code, message: parsed.message });
    const term = await this.prisma.client.term.findUnique({
      where: { id: termId },
      include: { generation: { select: { id: true, code: true, name: true } } },
    });
    if (!term) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Term not found' });
    await this.guard.assertGenerationEditable(term.generationId);
    return { spreadsheetId: parsed.spreadsheetId, term };
  }

  /**
   * Reads the workbook's metadata and `_meta` and refuses it (422) unless it is a term workbook
   * of exactly this generation and term. Each route calls it once per request, so a refusal
   * caused by `_meta` is audited at most once per request.
   */
  private async verifyWorkbook(
    term: CheckedTerm,
    spreadsheetId: string,
    rosterTab: string,
    attempt: ConnectAttempt,
  ): Promise<TermWorkbookCheck> {
    let check;
    try {
      check = await checkTermWorkbook(this.reader, spreadsheetId, {
        generationCode: term.generation.code,
        termNumber: term.number,
        rosterTab,
      });
    } catch (err) {
      throw toHttpError(err);
    }
    if (!check.ok) {
      await this.recordBlocked(term, spreadsheetId, check, attempt);
      // A `_meta` refusal is the one to fix first: it means this is not the term's workbook.
      const first =
        check.issues.find((i) => i.severity === 'ERROR' && isMetaIssueCode(i.code)) ??
        check.issues.find((i) => i.severity === 'ERROR');
      throw new UnprocessableEntityException({
        code: first?.code ?? 'TEMPLATE_INVALID',
        message: first?.message ?? 'The spreadsheet cannot be used as a term workbook.',
        details: check.issues.map((i) => ({ field: i.sheetTab, message: i.message })),
      });
    }
    return check;
  }

  /**
   * Audits a sheet refused because of `_meta`, outside any transaction (the request fails). At
   * most once per request; a /change or connect that repeats the admin's last /check is skipped.
   */
  private async recordBlocked(
    term: CheckedTerm,
    spreadsheetId: string,
    check: TermWorkbookCheck,
    attempt: ConnectAttempt,
  ): Promise<void> {
    const issue = check.issues.find(
      (i) => i.severity === 'ERROR' && i.scope === 'FILE' && isMetaIssueCode(i.code),
    );
    if (!issue) return;
    const found = {
      generationCode: capMetaValue(check.metaFound.generationCode),
      term: capMetaValue(check.metaFound.term),
    };
    try {
      await this.recordBlockedOnce(term, spreadsheetId, issue.code, found, attempt);
    } catch (err) {
      // Auditing never turns the refusal into a server error.
      this.logger.error(
        `Failed to audit ${CONNECT_BLOCKED_ACTION}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async recordBlockedOnce(
    term: CheckedTerm,
    spreadsheetId: string,
    code: string,
    found: { generationCode: string | null; term: string | null },
    attempt: ConnectAttempt,
  ): Promise<void> {
    // A /check always records. A /change or connect right after the admin's /check of the same
    // refused sheet is that same attempt. Two exactly simultaneous identical requests may both
    // record: there is deliberately no lock, a rare extra entry is harmless.
    if (attempt.route !== 'check') {
      const recent = await this.prisma.client.auditLog.findMany({
        where: {
          action: CONNECT_BLOCKED_ACTION,
          actorUserId: attempt.actor.userId,
          entityType: 'term',
          entityId: term.id,
          createdAt: { gte: new Date(Date.now() - CONNECT_BLOCKED_DEDUP_MS) },
        },
        select: { metadata: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
      });
      const latest = recent
        .map(({ metadata }) => metadata as BlockedMetadata | null)
        .find(
          (m) =>
            m?.spreadsheetId === spreadsheetId &&
            m.code === code &&
            (m.found?.generationCode ?? null) === found.generationCode &&
            (m.found?.term ?? null) === found.term,
        );
      if (latest?.route === 'check') return;
    }
    await this.audit.record({
      action: CONNECT_BLOCKED_ACTION,
      actorUserId: attempt.actor.userId,
      entityType: 'term',
      entityId: term.id,
      metadata: {
        route: attempt.route,
        generationCode: term.generation.code,
        termNumber: term.number,
        found,
        code,
        spreadsheetId,
      },
      context: attempt.meta,
    });
  }

  private async sheetCheck(
    termId: string,
    url: string,
    rosterTab: string,
    attempt: ConnectAttempt,
  ) {
    const { spreadsheetId, term } = await this.resolveTerm(termId, url);
    const check = await this.verifyWorkbook(term, spreadsheetId, rosterTab, attempt);
    return { spreadsheetId, term, check };
  }

  /** Validates a new sheet for a term and shows what it holds. Changes nothing. */
  async checkSheet(
    termId: string,
    dto: CheckSheetDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<SheetCheck> {
    const { spreadsheetId, check } = await this.sheetCheck(
      termId,
      dto.url,
      dto.rosterTab ?? 'ALL',
      {
        route: 'check',
        actor,
        meta,
      },
    );
    const known = await this.prisma.client.googleSheetSource.findUnique({
      where: { spreadsheetId },
      select: { termId: true, status: true },
    });
    if (known && known.termId !== termId) throw new ConflictException(SHEET_ID_IN_USE);
    if (known?.status === 'ACTIVE') throw new ConflictException(SAME_SHEET);
    return { spreadsheetId, spreadsheetTitle: check.spreadsheetTitle, tabs: check.tabs };
  }

  private async assertTermIdle(termId: string): Promise<void> {
    const running = await this.prisma.client.syncJob.findFirst({
      where: { termId, finishedAt: null },
      select: { id: true },
    });
    if (running) {
      throw new ConflictException({
        code: 'SYNC_IN_PROGRESS',
        message: 'A sync of this term is queued or running. Wait until it finishes.',
        jobId: running.id,
      });
    }
  }

  /**
   * Connects a different sheet to a term as PENDING. Nothing that students see changes: scores
   * only move when a reviewed sync of this sheet completes, which also makes it active. Going
   * back to an earlier sheet takes the same path, reusing that sheet's record.
   */
  async changeSheet(
    termId: string,
    dto: ChangeSheetDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<SourceView> {
    const rosterTab = dto.rosterTab ?? 'ALL';
    const { spreadsheetId, term, check } = await this.sheetCheck(termId, dto.url, rosterTab, {
      route: 'change',
      actor,
      meta,
    });
    await this.assertTermIdle(termId);
    const db = this.prisma.client;
    const known = await db.googleSheetSource.findUnique({ where: { spreadsheetId } });
    if (known && known.termId !== termId) throw new ConflictException(SHEET_ID_IN_USE);
    if (known?.status === 'ACTIVE') throw new ConflictException(SAME_SHEET);
    const active = await db.googleSheetSource.findFirst({
      where: { termId, status: 'ACTIVE' },
      select: { spreadsheetId: true },
    });

    const sourceId = await db.$transaction(async (tx) => {
      // A sheet that was pending until now goes back to the history.
      await tx.googleSheetSource.updateMany({
        where: { termId, status: 'PENDING', id: { not: known?.id } },
        data: { status: 'DISABLED' },
      });
      const source = known
        ? await tx.googleSheetSource.update({
            where: { id: known.id },
            data: { status: 'PENDING', label: dto.label, rosterTab },
          })
        : await tx.googleSheetSource.create({
            data: {
              generationId: term.generationId,
              termId,
              rosterTab,
              spreadsheetId,
              label: dto.label,
              spreadsheetTitle: check.spreadsheetTitle || null,
              status: 'PENDING',
              createdById: actor.userId,
            },
          });
      // Every earlier review of this sheet is void: it must be reviewed again.
      await tx.sheetPreview.updateMany({
        where: { sourceId: source.id, invalidatedAt: null },
        data: { invalidatedAt: new Date() },
      });
      await tx.sheetTabMapping.updateMany({
        where: { sourceId: source.id, status: 'CONFIRMED' },
        data: { status: 'DRAFT' },
      });
      await this.audit.record(
        {
          action: 'source.switched',
          actorUserId: actor.userId,
          entityType: 'source',
          entityId: source.id,
          metadata: {
            termId,
            generationCode: term.generation.code,
            termNumber: term.number,
            oldSpreadsheetId: active?.spreadsheetId ?? null,
            newSpreadsheetId: spreadsheetId,
          },
          context: meta,
        },
        tx,
      );
      return source.id;
    });
    return this.get(sourceId);
  }

  /** Gives up on a pending sheet. It joins the term's history; nothing else changes. */
  async discardPending(id: string, actor: AuthUser, meta: RequestMeta): Promise<SourceView> {
    const source = await this.prisma.client.googleSheetSource.findUnique({ where: { id } });
    if (!source)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Spreadsheet source not found' });
    await this.guard.assertGenerationEditable(source.generationId);
    if (source.status !== 'PENDING') {
      throw new ConflictException({ code: 'NOT_PENDING', message: 'This sheet is not pending.' });
    }
    await this.assertTermIdle(source.termId);
    await this.prisma.client.$transaction(async (tx) => {
      await tx.googleSheetSource.update({ where: { id }, data: { status: 'DISABLED' } });
      await tx.sheetPreview.updateMany({
        where: { sourceId: id, invalidatedAt: null },
        data: { invalidatedAt: new Date() },
      });
      await this.audit.record(
        {
          action: 'source.pending.discarded',
          actorUserId: actor.userId,
          entityType: 'source',
          entityId: id,
          metadata: { termId: source.termId, spreadsheetId: source.spreadsheetId },
          context: meta,
        },
        tx,
      );
    });
    return this.get(id);
  }

  /**
   * Connects a term workbook (one spreadsheet per term, one tab per subject): valid URL,
   * readable, roster tab present, `_meta` naming this generation and term. One
   * active workbook per term. Subject tabs are mapped afterwards (`POST /sources/:id/detect`).
   */
  async createForTerm(
    termId: string,
    dto: CreateTermSourceDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<SourceView> {
    // Conflicts are checked before Google is read.
    const { spreadsheetId, term } = await this.resolveTerm(termId, dto.url);
    const existing = await this.prisma.client.googleSheetSource.findUnique({
      where: { spreadsheetId },
      include: { generation: { select: { code: true } } },
    });
    // A sheet removed from this same term can come back; its record is reused below.
    if (existing && (existing.termId !== termId || existing.status !== 'DISABLED')) {
      throw new ConflictException({
        code: 'SOURCE_EXISTS',
        message: `This spreadsheet is already connected to generation ${existing.generation.code}.`,
      });
    }
    await this.assertNeverSynced(termId);
    const termSource = await this.prisma.client.googleSheetSource.findFirst({
      where: { termId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (termSource) {
      throw new ConflictException({
        code: 'TERM_SOURCE_EXISTS',
        message: 'This term already has an active workbook. Disable it before connecting another.',
        sourceId: termSource.id,
      });
    }

    const rosterTab = dto.rosterTab ?? 'ALL';
    const check = await this.verifyWorkbook(term, spreadsheetId, rosterTab, {
      route: 'connect',
      actor,
      meta,
    });

    try {
      const created = await this.prisma.client.$transaction(async (tx) => {
        const source = existing
          ? await tx.googleSheetSource.update({
              where: { id: existing.id },
              data: { status: 'ACTIVE', label: dto.label, rosterTab },
            })
          : await tx.googleSheetSource.create({
              data: {
                generationId: term.generationId,
                termId,
                rosterTab,
                spreadsheetId,
                label: dto.label,
                spreadsheetTitle: check.spreadsheetTitle || null,
                createdById: actor.userId,
              },
            });
        await this.audit.record(
          {
            action: 'source.created',
            actorUserId: actor.userId,
            entityType: 'source',
            entityId: source.id,
            metadata: {
              generationCode: term.generation.code,
              termNumber: term.number,
              spreadsheetId: source.spreadsheetId,
              label: source.label,
            },
            context: meta,
          },
          tx,
        );
        return source;
      });
      return this.get(created.id);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException({
          code: 'SOURCE_EXISTS',
          message: 'This spreadsheet or term already has a connected workbook.',
        });
      }
      throw err;
    }
  }

  /** A term with synced scores changes sheets only through the reviewed path. */
  private async assertNeverSynced(termId: string): Promise<void> {
    const synced = await this.prisma.client.googleSheetSource.count({
      where: { termId, lastSyncedAt: { not: null } },
    });
    if (synced > 0) {
      throw new ConflictException({
        code: 'USE_CHANGE_SHEET',
        message: 'This term already has synced scores. Connect a new sheet from Edit term.',
      });
    }
  }

  /** Removing a sheet disconnects it: synced scores stay, and students keep seeing them. */
  private async assertRemovable(termId: string): Promise<void> {
    await this.assertTermIdle(termId);
    const pending = await this.prisma.client.googleSheetSource.count({
      where: { termId, status: 'PENDING' },
    });
    if (pending > 0) {
      throw new ConflictException({
        code: 'PENDING_SHEET_EXISTS',
        message: 'This term has a new sheet waiting. Discard it or sync it first.',
      });
    }
  }

  async update(
    id: string,
    dto: UpdateSourceDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<SourceView> {
    const source = await this.prisma.client.googleSheetSource.findUnique({ where: { id } });
    if (!source)
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Spreadsheet source not found' });
    await this.guard.assertGenerationEditable(source.generationId);
    if (dto.status !== undefined && dto.status !== source.status) {
      if (source.status === 'PENDING') {
        throw new ConflictException({
          code: 'NOT_PENDING',
          message: 'A pending sheet becomes active through its sync, or can be discarded.',
        });
      }
      if (dto.status === 'ACTIVE') await this.assertNeverSynced(source.termId);
      else await this.assertRemovable(source.termId);
    }
    await this.prisma.client.$transaction(async (tx) => {
      try {
        await tx.googleSheetSource.update({
          where: { id },
          data: {
            ...(dto.label !== undefined ? { label: dto.label } : {}),
            ...(dto.status !== undefined ? { status: dto.status } : {}),
          },
        });
      } catch (err) {
        // google_sheet_sources_one_active_per_term
        if (isUniqueViolation(err)) {
          throw new ConflictException({
            code: 'TERM_SOURCE_EXISTS',
            message: 'This term already has an active workbook. Disable it first.',
          });
        }
        throw err;
      }
      await this.audit.record(
        {
          action:
            dto.status && dto.status !== source.status
              ? `source.${dto.status === 'DISABLED' ? 'disabled' : 'enabled'}`
              : 'source.updated',
          actorUserId: actor.userId,
          entityType: 'source',
          entityId: id,
          metadata: { changes: dto },
          context: meta,
        },
        tx,
      );
    });
    return this.get(id);
  }
}
