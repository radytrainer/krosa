import { ForbiddenException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import type { FollowupComment, FollowupCommentVersion } from '@ssrs/shared';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import {
  paginated,
  skipTake,
  type Paginated,
  type PaginationQueryDto,
} from '../common/pagination.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import { FOLLOWUP_TX, FollowupCardsService, type LockedCard } from './followup-cards.service.js';
import { isAllowedMarkdown } from './followup-markdown.js';
import { FollowupViewAudit } from './followup-view-audit.js';
import { followupNotFound, PERSON_SELECT, toPerson } from './followup-view.js';

const COMMENT_INCLUDE = {
  author: { select: PERSON_SELECT },
} satisfies Prisma.FollowupCommentInclude;
type CommentRow = Prisma.FollowupCommentGetPayload<{ include: typeof COMMENT_INCLUDE }>;

const toComment = (c: CommentRow, viewer: AuthUser): FollowupComment => ({
  id: c.id,
  author: toPerson(c.author),
  body: c.body,
  createdAt: c.createdAt.toISOString(),
  editedAt: c.editedAt?.toISOString() ?? null,
  isOwn: c.authorId === viewer.userId,
});

function assertFormat(body: string): void {
  if (isAllowedMarkdown(body)) return;
  throw new UnprocessableEntityException({
    code: 'COMMENT_FORMAT_NOT_ALLOWED',
    message: 'Only bold, italic, lists and http, https or mailto links are allowed.',
  });
}

/**
 * Comments of a follow-up card. Only the author edits, and every earlier text is kept. The text
 * never reaches a log or the audit log.
 */
@Injectable()
export class FollowupCommentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cards: FollowupCardsService,
    private readonly audit: AuditService,
    private readonly views: FollowupViewAudit,
  ) {}

  async list(
    cardId: string,
    query: PaginationQueryDto,
    viewer: AuthUser,
    meta: RequestMeta,
  ): Promise<Paginated<FollowupComment>> {
    await this.views.record(cardId, viewer, meta);
    const where = { cardId };
    const [rows, total] = await Promise.all([
      this.prisma.client.followupComment.findMany({
        where,
        include: COMMENT_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...skipTake(query),
      }),
      this.prisma.client.followupComment.count({ where }),
    ]);
    return paginated(
      rows.map((c) => toComment(c, viewer)),
      total,
      query,
    );
  }

  /** The earlier texts, newest first. */
  async versions(
    id: string,
    viewer: AuthUser,
    meta: RequestMeta,
  ): Promise<FollowupCommentVersion[]> {
    const comment = await this.prisma.client.followupComment.findUnique({
      where: { id },
      select: { cardId: true },
    });
    if (!comment) throw followupNotFound('Comment');
    await this.views.record(comment.cardId, viewer, meta);
    const versions = await this.prisma.client.followupCommentVersion.findMany({
      where: { commentId: id },
      orderBy: [{ replacedAt: 'desc' }, { id: 'desc' }],
    });
    return versions.map((v) => ({
      id: v.id,
      body: v.body,
      replacedAt: v.replacedAt.toISOString(),
    }));
  }

  async add(
    cardId: string,
    body: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<FollowupComment> {
    assertFormat(body);
    return this.prisma.client.$transaction(async (tx) => {
      const locked = await this.cards.lockCard(tx, cardId);
      const comment = await tx.followupComment.create({
        data: { cardId, authorId: actor.userId, body },
        include: COMMENT_INCLUDE,
      });
      await this.record(tx, 'followup.comment.created', comment.id, locked, actor, meta);
      return toComment(comment, actor);
    }, FOLLOWUP_TX);
  }

  /** The author only. The same text again changes nothing. */
  async edit(
    id: string,
    body: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<FollowupComment> {
    assertFormat(body);
    return this.prisma.client.$transaction(async (tx) => {
      const found = await tx.followupComment.findUnique({
        where: { id },
        select: { cardId: true },
      });
      if (!found) throw followupNotFound('Comment');
      // The card's lock puts two edits one after the other: each keeps the text it replaces.
      const locked = await this.cards.lockCard(tx, found.cardId);
      const comment = await tx.followupComment.findUniqueOrThrow({
        where: { id },
        include: COMMENT_INCLUDE,
      });
      if (comment.authorId !== actor.userId) {
        throw new ForbiddenException({
          code: 'NOT_COMMENT_AUTHOR',
          message: 'Only the author can edit a comment.',
        });
      }
      if (comment.body === body) return toComment(comment, actor);
      const now = new Date();
      await tx.followupCommentVersion.create({
        data: { commentId: id, body: comment.body, replacedAt: now },
      });
      const updated = await tx.followupComment.update({
        where: { id },
        data: { body, editedAt: now },
        include: COMMENT_INCLUDE,
      });
      await this.record(tx, 'followup.comment.edited', id, locked, actor, meta);
      return toComment(updated, actor);
    }, FOLLOWUP_TX);
  }

  private async record(
    tx: Prisma.TransactionClient,
    action: string,
    commentId: string,
    { card, generationId }: LockedCard,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        actorUserId: actor.userId,
        entityType: 'followup_comment',
        entityId: commentId,
        metadata: { studentId: card.studentId, generationId, cardId: card.id },
        context: meta,
      },
      tx,
    );
  }
}
