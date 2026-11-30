import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { GenerationChat, Prisma } from '@ssrs/database';
import {
  HIDE_NOTICE_MIN_INTERVAL_MS,
  LINK_CODE_TTL_MS,
  type ChatLinkStatus,
  type ChatNotificationKind,
  type ChatNotificationStatus,
} from '@ssrs/shared';
import { generateLinkCode, hashLinkCode } from '@ssrs/shared/node';
import { termReleaseFacts } from '@ssrs/sync';
import { AcademicGuardService } from '../academic/academic-guard.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import type { RequestMeta } from '../common/request-meta.js';
import { API_ENV, type ApiEnv } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import {
  LIVE_NOTICE_STATUSES,
  isGroupActive,
  lockTermNotices,
  oneTermNoticeFacts,
} from './notices.js';
import { NotifyQueueService } from './notify-queue.service.js';

type Tx = Prisma.TransactionClient;

export const NOTICE_PAGE_SIZE = 5;

export interface GroupChatView {
  botConfigured: boolean;
  botUsername: string | null;
  link: null | {
    status: ChatLinkStatus;
    brokenReason: string | null;
    enabled: boolean;
    verifiedAt: string | null;
    linkedAt: string;
    lastSentAt: string | null;
    lastErrorCode: string | null;
    lastErrorAt: string | null;
  };
  /** Newest unused, unrevoked, unexpired code (the code itself is never shown again). */
  pendingCode: null | { expiresAt: string };
  /** botConfigured && LINKED && verified && enabled. */
  active: boolean;
  /** The link every notice ends with (`${WEB_ORIGIN}/student/results`), for previews. */
  resultsUrl: string;
  lastTest: null | { status: ChatNotificationStatus; reason: string | null; createdAt: string };
}

export interface LinkCodeResult {
  /** Shown once; only its hash is stored. */
  code: string;
  /** What to type in the group, e.g. `/link@krosa_bot ABCDEFGH23`. */
  command: string;
  expiresAt: string;
}

export interface NoticeView {
  id: string;
  kind: ChatNotificationKind;
  status: ChatNotificationStatus;
  reason: string | null;
  termNumber: number | null;
  createdAt: string;
  sentAt: string | null;
}

export interface NoticePage {
  items: NoticeView[];
  page: number;
  pageSize: number;
  total: number;
}

/** What a release did about the group notice: null when no notice was asked for. */
export type ReleaseNotice = 'QUEUED' | 'NOT_SENT' | null;

export interface ReleaseNoticeOutcome {
  notice: ReleaseNotice;
  /** Set when a row was inserted; enqueue it after commit. */
  notificationId: string | null;
  /** Why no notice was queued (audit metadata only). */
  reason: string | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * A generation's Telegram group (docs/plan-group-chat-notifications.md). Admin routes only; the
 * API never talks to Telegram, it writes rows and queues them for the worker.
 */
@Injectable()
export class GroupChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly guard: AcademicGuardService,
    private readonly queue: NotifyQueueService,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

  get botUsername(): string | null {
    return this.env.TELEGRAM_BOT_USERNAME ?? null;
  }

  get botConfigured(): boolean {
    return this.botUsername !== null;
  }

  async view(generationId: string): Promise<GroupChatView> {
    await this.findGeneration(generationId);
    const db = this.prisma.client;
    const [chat, code, lastTest] = await Promise.all([
      db.generationChat.findUnique({ where: { generationId } }),
      db.chatLinkCode.findFirst({
        where: { generationId, usedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
        select: { expiresAt: true },
      }),
      db.chatNotification.findFirst({
        where: { generationId, kind: 'TEST' },
        orderBy: { createdAt: 'desc' },
        select: { status: true, reason: true, createdAt: true },
      }),
    ]);
    return {
      botConfigured: this.botConfigured,
      botUsername: this.botUsername,
      link: chat ? toLinkView(chat) : null,
      pendingCode: code ? { expiresAt: code.expiresAt.toISOString() } : null,
      active: isGroupActive(chat, this.botConfigured),
      resultsUrl: `${this.env.WEB_ORIGIN}/student/results`,
      lastTest: lastTest
        ? {
            status: lastTest.status,
            reason: lastTest.reason,
            createdAt: lastTest.createdAt.toISOString(),
          }
        : null,
    };
  }

  /** A new one-time code; earlier unused codes of the generation are revoked. */
  async createLinkCode(
    generationId: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<LinkCodeResult> {
    const bot = this.requireBot();
    await this.guard.assertGenerationEditable(generationId);
    const code = generateLinkCode();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + LINK_CODE_TTL_MS);
    await this.prisma.client.$transaction(async (tx) => {
      // Two requests at once: the second waits, then revokes the first one's code.
      const key = `ssrs:link-code:${generationId}`;
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))) AS l`;
      const revoked = await tx.chatLinkCode.updateMany({
        where: { generationId, usedAt: null, revokedAt: null },
        data: { revokedAt: now },
      });
      const row = await tx.chatLinkCode.create({
        data: {
          generationId,
          codeHash: hashLinkCode(code),
          expiresAt,
          createdById: actor.userId,
          createdAt: now,
        },
        select: { id: true },
      });
      // Never the code (nor its hash) in the audit entry.
      await this.audit.record(
        {
          action: 'group_chat.code_created',
          actorUserId: actor.userId,
          entityType: 'generation',
          entityId: generationId,
          metadata: {
            generationId,
            codeId: row.id,
            expiresAt: expiresAt.toISOString(),
            revokedCodes: revoked.count,
          },
          context: meta,
        },
        tx,
      );
    });
    return { code, command: `/link@${bot} ${code}`, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Removes the link (configuration) and revokes the generation's unused codes. Notices and
   * codes stay as history.
   */
  async unlink(generationId: string, actor: AuthUser, meta: RequestMeta): Promise<GroupChatView> {
    await this.findGeneration(generationId);
    await this.prisma.client.$transaction(async (tx) => {
      const revoked = await tx.chatLinkCode.updateMany({
        where: { generationId, usedAt: null, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      const chat = await tx.generationChat.findUnique({ where: { generationId } });
      if (!chat) return;
      await tx.generationChat.delete({ where: { id: chat.id } });
      await this.audit.record(
        {
          action: 'group_chat.unlinked',
          actorUserId: actor.userId,
          entityType: 'generation',
          entityId: generationId,
          metadata: {
            generationId,
            linkId: chat.id,
            status: chat.status,
            enabled: chat.enabled,
            revokedCodes: revoked.count,
          },
          context: meta,
        },
        tx,
      );
    });
    return this.view(generationId);
  }

  /** Turns notices on or off. Turning on needs a LINKED group verified by a test message. */
  async setEnabled(
    generationId: string,
    enabled: boolean,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<GroupChatView> {
    // Turning off always works, also for an archived generation.
    if (enabled) await this.guard.assertGenerationEditable(generationId);
    else await this.findGeneration(generationId);
    await this.prisma.client.$transaction(async (tx) => {
      const chat = await tx.generationChat.findUnique({ where: { generationId } });
      if (!chat) throw notLinked();
      if (enabled && (chat.status !== 'LINKED' || chat.verifiedAt === null)) {
        throw new UnprocessableEntityException({
          code: 'GROUP_NOT_VERIFIED',
          message: 'Send a test message that succeeds before turning notices on.',
        });
      }
      if (chat.enabled === enabled) return;
      await tx.generationChat.update({ where: { id: chat.id }, data: { enabled } });
      await this.audit.record(
        {
          action: enabled ? 'group_chat.enabled' : 'group_chat.disabled',
          actorUserId: actor.userId,
          entityType: 'generation',
          entityId: generationId,
          metadata: { generationId, linkId: chat.id },
          context: meta,
        },
        tx,
      );
    });
    return this.view(generationId);
  }

  /** Queues a test message; a success verifies the group (the worker sets verified_at). */
  async requestTest(
    generationId: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<{ notificationId: string }> {
    this.requireBot();
    await this.guard.assertGenerationEditable(generationId);
    const notificationId = await this.prisma.client.$transaction(async (tx) => {
      const chat = await tx.generationChat.findUnique({ where: { generationId } });
      if (!chat || chat.status !== 'LINKED') throw notLinked();
      const row = await tx.chatNotification.create({
        data: {
          generationId,
          kind: 'TEST',
          dedupeKey: `test:${generationId}:${randomUUID()}`,
          requestedById: actor.userId,
        },
        select: { id: true },
      });
      await this.audit.record(
        {
          action: 'group_chat.test_requested',
          actorUserId: actor.userId,
          entityType: 'generation',
          entityId: generationId,
          metadata: { generationId, notificationId: row.id, kind: 'TEST' },
          context: meta,
        },
        tx,
      );
      return row.id;
    });
    await this.queue.enqueueQuietly([notificationId]);
    return { notificationId };
  }

  async listNotices(generationId: string, page: number): Promise<NoticePage> {
    await this.findGeneration(generationId);
    const where = { generationId } satisfies Prisma.ChatNotificationWhereInput;
    const [rows, total] = await Promise.all([
      this.prisma.client.chatNotification.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * NOTICE_PAGE_SIZE,
        take: NOTICE_PAGE_SIZE,
        select: {
          id: true,
          kind: true,
          status: true,
          reason: true,
          createdAt: true,
          sentAt: true,
          term: { select: { number: true } },
        },
      }),
      this.prisma.client.chatNotification.count({ where }),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        status: r.status,
        reason: r.reason,
        termNumber: r.term?.number ?? null,
        createdAt: r.createdAt.toISOString(),
        sentAt: iso(r.sentAt),
      })),
      page,
      pageSize: NOTICE_PAGE_SIZE,
      total,
    };
  }

  /**
   * "Send release notice" / "Send update notice" for a fully released term. Kind: an update when
   * a release notice for the term was already sent. At most one per term per hour, decided under
   * a per-term transaction lock.
   */
  async requestTermNotice(
    termId: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<{ notificationId: string; kind: ChatNotificationKind }> {
    const term = await this.prisma.client.term.findUnique({
      where: { id: termId },
      select: { id: true, number: true, generationId: true },
    });
    if (!term) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Term not found' });
    await this.guard.assertGenerationEditable(term.generationId);

    const result = await this.prisma.client.$transaction(async (tx) => {
      await lockTermNotices(tx, termId);
      const facts = await termReleaseFacts(tx, termId);
      if (facts.state !== 'RELEASED') {
        throw new UnprocessableEntityException({
          code: 'TERM_NOT_FULLY_RELEASED',
          message: 'Release every subject of this term before sending a notice.',
        });
      }
      const chat = await tx.generationChat.findUnique({
        where: { generationId: term.generationId },
      });
      if (!isGroupActive(chat, this.botConfigured)) {
        throw new UnprocessableEntityException({
          code: 'GROUP_NOT_ACTIVE',
          message: "This generation's Telegram group is not linked, verified and turned on.",
        });
      }
      const notice = await oneTermNoticeFacts(tx, termId);
      if (notice.nextAllowedAt) {
        throw new ConflictException({
          code: 'NOTICE_TOO_SOON',
          message: 'A notice for this term was sent less than an hour ago.',
          retryAt: notice.nextAllowedAt.toISOString(),
        });
      }
      const kind: ChatNotificationKind = notice.releaseNoticeSent
        ? 'TERM_UPDATED'
        : 'TERM_RELEASED';
      const row = await tx.chatNotification.create({
        data: {
          generationId: term.generationId,
          termId,
          kind,
          dedupeKey: `notice:${termId}:${randomUUID()}`,
          requestedById: actor.userId,
        },
        select: { id: true },
      });
      await this.audit.record(
        {
          action: 'term.notice_requested',
          actorUserId: actor.userId,
          entityType: 'term',
          entityId: termId,
          metadata: {
            generationId: term.generationId,
            termId,
            termNumber: term.number,
            notificationId: row.id,
            kind,
          },
          context: meta,
        },
        tx,
      );
      return { notificationId: row.id, kind };
    });
    await this.queue.enqueueQuietly([result.notificationId]);
    return result;
  }

  /**
   * Inside a release transaction, after setTermVisibility: inserts a TERM_RELEASED row when the
   * admin asked for it, the release made the whole term RELEASED (it was not before), the group
   * is active and the one-per-hour guard allows it. The caller enqueues after commit.
   */
  async queueReleaseNotice(
    tx: Tx,
    input: {
      notifyGroup: boolean;
      visible: boolean;
      generationId: string;
      termId: string;
      oldState: string;
      newState: string;
      actorUserId: string;
    },
  ): Promise<ReleaseNoticeOutcome> {
    if (!input.notifyGroup) return { notice: null, notificationId: null, reason: null };
    if (!input.visible || input.newState !== 'RELEASED') return notSent('NOT_FULLY_RELEASED');
    if (input.oldState === 'RELEASED') return notSent('ALREADY_RELEASED');
    await lockTermNotices(tx, input.termId);
    const chat = await tx.generationChat.findUnique({
      where: { generationId: input.generationId },
    });
    if (!isGroupActive(chat, this.botConfigured)) return notSent('GROUP_NOT_ACTIVE');
    const facts = await oneTermNoticeFacts(tx, input.termId);
    if (facts.nextAllowedAt) return notSent('NOTICE_TOO_SOON');
    const row = await tx.chatNotification.create({
      data: {
        generationId: input.generationId,
        termId: input.termId,
        kind: 'TERM_RELEASED',
        dedupeKey: `released:${input.termId}:${randomUUID()}`,
        requestedById: input.actorUserId,
      },
      select: { id: true },
    });
    return { notice: 'QUEUED', notificationId: row.id, reason: null };
  }

  /**
   * Inside a hide transaction, after setTermVisibility: inserts a TERM_HIDDEN row when the
   * admin asked for it, the hide made a fully RELEASED term no longer fully released and the
   * group is active. Not limited by, and not counted for, the one-per-hour guard (lead
   * decision: a fast fix and re-release can still announce). Its own guard: at most one live
   * (pending, sending or sent) hide notice per term per HIDE_NOTICE_MIN_INTERVAL_MS (owner
   * decision). The hide itself always happens. The caller enqueues after commit.
   */
  async queueHideNotice(
    tx: Tx,
    input: {
      notifyGroup: boolean;
      generationId: string;
      termId: string;
      oldState: string;
      newState: string;
      actorUserId: string;
    },
  ): Promise<ReleaseNoticeOutcome> {
    if (!input.notifyGroup) return { notice: null, notificationId: null, reason: null };
    if (input.oldState !== 'RELEASED' || input.newState === 'RELEASED') {
      return notSent('NOT_RELEASED_BEFORE');
    }
    await lockTermNotices(tx, input.termId);
    const chat = await tx.generationChat.findUnique({
      where: { generationId: input.generationId },
    });
    if (!isGroupActive(chat, this.botConfigured)) return notSent('GROUP_NOT_ACTIVE');
    const recent = await tx.chatNotification.findFirst({
      where: {
        termId: input.termId,
        kind: 'TERM_HIDDEN',
        status: { in: [...LIVE_NOTICE_STATUSES] },
        createdAt: { gt: new Date(Date.now() - HIDE_NOTICE_MIN_INTERVAL_MS) },
      },
      select: { id: true },
    });
    if (recent) return notSent('HIDE_NOTICE_TOO_SOON');
    const row = await tx.chatNotification.create({
      data: {
        generationId: input.generationId,
        termId: input.termId,
        kind: 'TERM_HIDDEN',
        // One idempotency key per hide action.
        dedupeKey: `hidden:${input.termId}:${randomUUID()}`,
        requestedById: input.actorUserId,
      },
      select: { id: true },
    });
    return { notice: 'QUEUED', notificationId: row.id, reason: null };
  }

  /** The notice decision of a release (visible) or a hide, for one term. */
  queueVisibilityNotice(
    tx: Tx,
    input: {
      notifyGroup: boolean;
      visible: boolean;
      generationId: string;
      termId: string;
      oldState: string;
      newState: string;
      actorUserId: string;
    },
  ): Promise<ReleaseNoticeOutcome> {
    return input.visible ? this.queueReleaseNotice(tx, input) : this.queueHideNotice(tx, input);
  }

  /** Enqueues notices created by a committed release or hide (failures are left to the sweep). */
  enqueueAfterCommit(notificationIds: readonly (string | null)[]): Promise<void> {
    return this.queue.enqueueQuietly(notificationIds.filter((id): id is string => !!id));
  }

  private requireBot(): string {
    const bot = this.botUsername;
    if (!bot) {
      throw new UnprocessableEntityException({
        code: 'BOT_NOT_CONFIGURED',
        message: 'The Telegram bot is not configured on this server.',
      });
    }
    return bot;
  }

  private async findGeneration(generationId: string): Promise<void> {
    const found = await this.prisma.client.generation.findUnique({
      where: { id: generationId },
      select: { id: true },
    });
    if (!found) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Generation not found' });
  }
}

function notSent(reason: string): ReleaseNoticeOutcome {
  return { notice: 'NOT_SENT', notificationId: null, reason };
}

function notLinked(): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'GROUP_NOT_LINKED',
    message: 'Link a Telegram group to this generation first.',
  });
}

function toLinkView(chat: GenerationChat): NonNullable<GroupChatView['link']> {
  return {
    status: chat.status,
    brokenReason: chat.brokenReason,
    enabled: chat.enabled,
    verifiedAt: iso(chat.verifiedAt),
    linkedAt: chat.linkedAt.toISOString(),
    lastSentAt: iso(chat.lastSentAt),
    lastErrorCode: chat.lastErrorCode,
    lastErrorAt: iso(chat.lastErrorAt),
  };
}
