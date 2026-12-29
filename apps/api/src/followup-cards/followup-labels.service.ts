import { ConflictException, Injectable } from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import {
  FOLLOWUP_CARD_LABELS_MAX,
  FOLLOWUP_LABELS_MAX,
  generationStatus,
  type CreateFollowupLabelBody,
  type FollowupLabel,
  type FollowupLabelItem,
} from '@ssrs/shared';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import { FOLLOWUP_TX, FollowupCardsService } from './followup-cards.service.js';
import { byLabelName, followupNotFound, LABEL_SELECT, toLabel } from './followup-view.js';

const labelLimit = (message: string) => new ConflictException({ code: 'LABEL_LIMIT', message });

/**
 * The labels of follow-up cards, one list for all boards. Lock order, always: the label, then the
 * generation, then the card. So a label is never put on a card while it is being deleted, and the
 * two never wait for each other. A name never reaches a log, the audit log or an error message.
 */
@Injectable()
export class FollowupLabelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cards: FollowupCardsService,
    private readonly audit: AuditService,
  ) {}

  async list(): Promise<FollowupLabelItem[]> {
    const [labels, uses] = await Promise.all([
      this.prisma.client.followupLabel.findMany({
        where: { deletedAt: null },
        select: LABEL_SELECT,
      }),
      this.prisma.client.$queryRaw<
        { label_id: string; status: 'ACTIVE' | 'ARCHIVED'; end_date: Date | null; cards: number }[]
      >`
        SELECT cl.label_id, g.status::text, g.end_date, count(*)::int AS cards
          FROM followup_card_labels cl
          JOIN followup_cards c ON c.id = cl.card_id
          JOIN students s ON s.id = c.student_id
          JOIN generations g ON g.id = s.generation_id
         GROUP BY cl.label_id, g.id`,
    ]);
    const now = new Date();
    const cards = new Map<string, number>();
    for (const use of uses) {
      if (generationStatus({ status: use.status, endDate: use.end_date }, now) !== 'ACTIVE')
        continue;
      cards.set(use.label_id, (cards.get(use.label_id) ?? 0) + use.cards);
    }
    return labels
      .map((l) => ({ ...toLabel(l), cards: cards.get(l.id) ?? 0 }))
      .toSorted(byLabelName);
  }

  async create(
    { name, color }: CreateFollowupLabelBody,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<FollowupLabel> {
    return this.prisma.client.$transaction(async (tx) => {
      // One creation at a time: the name and the number of labels are checked under this lock.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ssrs:followup-labels'))`;
      // lower() as in the unique index followup_labels_name_key.
      const [existing] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM followup_labels WHERE deleted_at IS NULL AND lower(name) = lower(${name})`;
      if (existing) {
        throw new ConflictException({
          code: 'LABEL_EXISTS',
          message: 'There is already a label with this name.',
          labelId: existing.id,
        });
      }
      if ((await tx.followupLabel.count({ where: { deletedAt: null } })) >= FOLLOWUP_LABELS_MAX) {
        throw labelLimit(`There can be at most ${FOLLOWUP_LABELS_MAX} labels.`);
      }
      const label = await tx.followupLabel.create({
        data: { name, color, createdBy: actor.userId },
        select: LABEL_SELECT,
      });
      await this.record(tx, 'followup.label.created', label.id, actor, meta);
      return toLabel(label);
    }, FOLLOWUP_TX);
  }

  /**
   * Off every card of a board that can still change; a read-only board keeps it. `seen` is the number
   * of those cards the user agreed to.
   */
  async delete(id: string, seen: number, actor: AuthUser, meta: RequestMeta): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const [label] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM followup_labels WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
      if (!label) throw followupNotFound('Label');
      const generations = await tx.$queryRaw<
        { id: string; status: 'ACTIVE' | 'ARCHIVED'; end_date: Date | null }[]
      >`
        SELECT g.id, g.status::text, g.end_date FROM generations g
         WHERE EXISTS (SELECT 1 FROM students s
                         JOIN followup_cards c ON c.student_id = s.id
                         JOIN followup_card_labels cl ON cl.card_id = c.id
                        WHERE s.generation_id = g.id AND cl.label_id = ${id}::uuid)
         ORDER BY g.id FOR KEY SHARE`;
      const now = new Date();
      const editable = generations
        .filter(
          (g) => generationStatus({ status: g.status, endDate: g.end_date }, now) === 'ACTIVE',
        )
        .map((g) => g.id);
      const cards = await tx.$queryRaw<{ id: string }[]>`
        SELECT c.id FROM followup_cards c
          JOIN students s ON s.id = c.student_id
          JOIN followup_card_labels cl ON cl.card_id = c.id
         WHERE cl.label_id = ${id}::uuid AND s.generation_id = ANY(${editable}::uuid[])
         ORDER BY c.id FOR UPDATE OF c`;
      const cardIds = cards.map((c) => c.id);
      if (cardIds.length !== seen) {
        throw new ConflictException({
          code: 'LABEL_CHANGED',
          message: 'The number of cards with this label has changed.',
        });
      }
      await tx.$executeRaw`
        DELETE FROM followup_card_labels
         WHERE label_id = ${id}::uuid AND card_id = ANY(${cardIds}::uuid[])`;
      await tx.followupCardEvent.createMany({
        data: cardIds.map((cardId) => ({
          cardId,
          actorId: actor.userId,
          type: 'LABEL_REMOVED' as const,
          labelId: id,
        })),
      });
      await tx.followupLabel.update({
        where: { id },
        data: { deletedAt: now, deletedBy: actor.userId },
      });
      await this.record(tx, 'followup.label.deleted', id, actor, meta, {
        cards: cardIds.length,
      });
    }, FOLLOWUP_TX);
  }

  async addToCard(
    cardId: string,
    labelId: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const label = await this.lockLabel(tx, labelId);
      if (label.deleted) throw followupNotFound('Label');
      const locked = await this.cards.lockCard(tx, cardId);
      const current = await tx.followupCardLabel.findMany({
        where: { cardId },
        select: { labelId: true },
      });
      if (current.some((l) => l.labelId === labelId)) return;
      if (current.length >= FOLLOWUP_CARD_LABELS_MAX) {
        throw labelLimit(`A card can have at most ${FOLLOWUP_CARD_LABELS_MAX} labels.`);
      }
      await tx.followupCardLabel.create({ data: { cardId, labelId, addedBy: actor.userId } });
      await this.cards.recordChange(tx, locked, actor, meta, {
        action: 'followup.card.label_added',
        event: { type: 'LABEL_ADDED', labelId },
        metadata: { labelId },
      });
    }, FOLLOWUP_TX);
  }

  /**
   * Also a deleted label: a card that was read-only when the label was deleted still has it, and its
   * generation can become active again.
   */
  async removeFromCard(
    cardId: string,
    labelId: string,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      await this.lockLabel(tx, labelId);
      const locked = await this.cards.lockCard(tx, cardId);
      const { count } = await tx.followupCardLabel.deleteMany({ where: { cardId, labelId } });
      if (count === 0) return;
      await this.cards.recordChange(tx, locked, actor, meta, {
        action: 'followup.card.label_removed',
        event: { type: 'LABEL_REMOVED', labelId },
        metadata: { labelId },
      });
    }, FOLLOWUP_TX);
  }

  /** Changes of several cards go on side by side; deleting the label waits for them, and they for it. */
  private async lockLabel(tx: Prisma.TransactionClient, id: string): Promise<{ deleted: boolean }> {
    const [label] = await tx.$queryRaw<{ deleted: boolean }[]>`
      SELECT deleted_at IS NOT NULL AS deleted FROM followup_labels
       WHERE id = ${id}::uuid FOR KEY SHARE`;
    if (!label) throw followupNotFound('Label');
    return label;
  }

  private async record(
    tx: Prisma.TransactionClient,
    action: string,
    labelId: string,
    actor: AuthUser,
    meta: RequestMeta,
    counts: { cards?: number } = {},
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        actorUserId: actor.userId,
        entityType: 'followup_label',
        entityId: labelId,
        metadata: { labelId, ...counts },
        context: meta,
      },
      tx,
    );
  }
}
