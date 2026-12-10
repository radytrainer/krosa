import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@ssrs/database';
import { setTermVisibility, termReleaseFacts, type ReleaseState } from '@ssrs/sync';
import { AcademicGuardService } from '../academic/academic-guard.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import type { RequestMeta } from '../common/request-meta.js';
import { FollowupService } from '../followup/followup.service.js';
import { GroupChatService, type ReleaseNotice } from '../group-chat/group-chat.service.js';
import { groupActiveByGeneration, lockTermNotices } from '../group-chat/notices.js';
import { PrismaService } from '../infra/prisma.service.js';

/**
 * Reasons a notice was not queued for a term that could have been notified, reported as
 * NOT_SENT; other reasons answer null. Release: newly fully released with an active group, but
 * too soon (already released or an inactive group: null). Hide: a fully released term whose
 * group is not active, or a hide notice within the last 10 minutes (not fully released before:
 * null).
 */
const NOTIFIABLE_REASONS = {
  release: new Set(['NOTICE_TOO_SOON']),
  hide: new Set(['GROUP_NOT_ACTIVE', 'HIDE_NOTICE_TOO_SOON']),
};

/** One source's release state: its term's subjects, how many are released, who they reach. */
export interface SourceReleaseView {
  sourceId: string;
  label: string;
  status: 'ACTIVE' | 'PENDING' | 'DISABLED';
  generation: { id: string; name: string };
  term: { id: string; number: number; name: string };
  state: ReleaseState;
  subjects: number;
  visibleSubjects: number;
  students: number;
  /** The source's generation has an active Telegram group (a release can notify it). */
  groupActive: boolean;
}

export interface SourceReleaseResult {
  sourceId: string;
  termId: string;
  oldState: ReleaseState;
  newState: ReleaseState;
  subjects: number;
  students: number;
  /** QUEUED: a release notice was queued for the term; NOT_SENT: asked, not queued; null: not asked. */
  notice: ReleaseNotice;
}

const SOURCE_SELECT = {
  id: true,
  label: true,
  status: true,
  generation: { select: { id: true, name: true, status: true } },
  term: { select: { id: true, number: true, name: true } },
} satisfies Prisma.GoogleSheetSourceSelect;

/** Release state of the given sources, in the given order (decisions.md R1–R3). */
export async function sourceReleaseViews(
  db: Pick<PrismaClient, 'googleSheetSource' | 'courseOffering' | 'enrollment' | 'generationChat'>,
  where: Prisma.GoogleSheetSourceWhereInput,
  options: { botConfigured: boolean; order?: readonly string[] },
): Promise<SourceReleaseView[]> {
  const { order } = options;
  const sources = await db.googleSheetSource.findMany({
    where,
    select: SOURCE_SELECT,
    orderBy: { createdAt: 'asc' },
  });
  const active = await groupActiveByGeneration(
    db,
    sources.map((s) => s.generation.id),
    options.botConfigured,
  );
  const facts = new Map<string, Awaited<ReturnType<typeof termReleaseFacts>>>();
  const views: SourceReleaseView[] = [];
  for (const s of sources) {
    const f = facts.get(s.term.id) ?? (await termReleaseFacts(db, s.term.id));
    facts.set(s.term.id, f);
    views.push({
      sourceId: s.id,
      label: s.label,
      status: s.status,
      generation: { id: s.generation.id, name: s.generation.name },
      term: s.term,
      state: f.state,
      subjects: f.subjects,
      visibleSubjects: f.visibleSubjects,
      students: f.students,
      groupActive: active.get(s.generation.id) ?? false,
    });
  }
  if (!order) return views;
  const rank = new Map(order.map((id, i) => [id, i]));
  return views.toSorted((a, b) => (rank.get(a.sourceId) ?? 0) - (rank.get(b.sourceId) ?? 0));
}

/**
 * Hide and Release from the Sync Center's per-source list. A source is one term's workbook, so
 * each action acts on the whole term, exactly like the term button (setTermVisibility).
 */
/** A release (and its Follow-up queuing) may take longer than Prisma's 5 s default. */
const RELEASE_TX = { maxWait: 10_000, timeout: 30_000 } as const;

@Injectable()
export class SourceReleaseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly guard: AcademicGuardService,
    private readonly groupChat: GroupChatService,
    private readonly followup: FollowupService,
  ) {}

  status(sourceIds: readonly string[]): Promise<SourceReleaseView[]> {
    return sourceReleaseViews(
      this.prisma.client,
      { id: { in: [...sourceIds] } },
      { botConfigured: this.groupChat.botConfigured, order: sourceIds },
    );
  }

  /**
   * Releases or hides the terms of the given sources in one transaction, with one audit entry
   * per source: admin, source, term, old and new state, subjects and students; time is the
   * entry's own. A term listed twice (its active and pending sheet) changes once.
   */
  async setReleased(
    sourceIds: readonly string[],
    visible: boolean,
    actor: AuthUser,
    meta: RequestMeta,
    notifyGroup = false,
  ): Promise<SourceReleaseResult[]> {
    const ids = [...new Set(sourceIds)];
    const rows = await this.prisma.client.googleSheetSource.findMany({
      where: { id: { in: ids } },
      select: SOURCE_SELECT,
    });
    const sources = new Map(rows.map((s) => [s.id, s]));
    if (sources.size !== ids.length) {
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Spreadsheet source not found' });
    }
    for (const generationId of new Set(rows.map((s) => s.generation.id))) {
      await this.guard.assertGenerationEditable(generationId);
    }

    const notificationIds: (string | null)[] = [];
    const followups: Awaited<ReturnType<FollowupService['queueInRelease']>>[] = [];
    const released = await this.prisma.client.$transaction(async (tx) => {
      // Every term's notice lock first, in one order, so concurrent multi-source releases (and
      // the notice route) cannot deadlock.
      if (notifyGroup) {
        const termIds = [...new Set(rows.map((s) => s.term.id))].toSorted();
        for (const termId of termIds) await lockTermNotices(tx, termId);
      }
      const results: SourceReleaseResult[] = [];
      const done = new Map<string, SourceReleaseResult>();
      for (const source of ids.flatMap((id) => sources.get(id) ?? [])) {
        const already = done.get(source.term.id);
        const change = already ?? (await setTermVisibility(tx, source.term.id, visible));
        if (!change) {
          throw new UnprocessableEntityException({
            code: 'NOTHING_TO_RELEASE',
            message: `${source.generation.name}, ${source.term.name} has no synced subjects yet.`,
          });
        }
        // One notice decision per term, carried by its first source only (the active and the
        // pending sheet of one term may both be listed); the others get null.
        let notice: ReleaseNotice = null;
        let noticeMeta: Record<string, unknown> = {};
        if (!already) {
          const outcome = await this.groupChat.queueVisibilityNotice(tx, {
            notifyGroup,
            visible,
            generationId: source.generation.id,
            termId: source.term.id,
            oldState: change.oldState,
            newState: change.newState,
            actorUserId: actor.userId,
          });
          // NOT_SENT only for terms that could have been notified; the rest of the list is null.
          notice =
            outcome.reason &&
            !NOTIFIABLE_REASONS[visible ? 'release' : 'hide'].has(outcome.reason)
              ? null
              : outcome.notice;
          notificationIds.push(outcome.notificationId);
          // Follow-up posts once per term on every release action (FU15); never on hide.
          if (visible) {
            followups.push(
              await this.followup.queueInRelease(tx, {
                termId: source.term.id,
                trigger: 'SOURCE',
                actorUserId: actor.userId,
                auditMetadata: { sourceId: source.id },
              }),
            );
          }
          if (outcome.notice) {
            noticeMeta = {
              notice: outcome.notice,
              notificationId: outcome.notificationId,
              noticeReason: outcome.reason,
            };
          }
        }
        const result: SourceReleaseResult = {
          sourceId: source.id,
          termId: change.termId,
          oldState: change.oldState,
          newState: change.newState,
          subjects: change.subjects,
          students: change.students,
          notice,
        };
        done.set(source.term.id, result);
        results.push(result);
        await this.audit.record(
          {
            action: visible ? 'source.released' : 'source.hidden',
            actorUserId: actor.userId,
            entityType: 'source',
            entityId: source.id,
            metadata: {
              sourceId: source.id,
              termId: source.term.id,
              termNumber: source.term.number,
              generationId: source.generation.id,
              oldState: change.oldState,
              newState: change.newState,
              subjects: change.subjects,
              students: change.students,
              ...noticeMeta,
            },
            context: meta,
          },
          tx,
        );
      }
      return results;
    }, RELEASE_TX);
    await this.groupChat.enqueueAfterCommit(notificationIds);
    await this.followup.enqueueAfterCommit(followups);
    return released;
  }
}
