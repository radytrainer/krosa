import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { FollowupCard as CardRow, Prisma } from '@ssrs/database';
import {
  FOLLOWUP_MOVE_EVENTS,
  FOLLOWUP_REASON_DOC_LIMITS,
  FOLLOWUP_REASON_MAX,
  generationStatus,
  type FollowupBoard,
  type FollowupBoardItem,
  type FollowupCard,
  type FollowupCardEvent,
  type FollowupCardStatus,
  type FollowupTutor,
} from '@ssrs/shared';
import { latestStudentTerms } from '@ssrs/sync';
import { isUUID } from 'class-validator';
import { AcademicGuardService } from '../academic/academic-guard.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { paginated, skipTake, type Paginated } from '../common/pagination.js';
import { isLockTimeout, isUniqueViolation } from '../common/prisma-errors.js';
import type { RequestMeta } from '../common/request-meta.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { FollowupEventsQueryDto } from './followup-cards.dto.js';
import { storedDoc, toRichText } from './followup-rich-text.js';
import { FollowupViewAudit } from './followup-view-audit.js';
import {
  CARD_LABELS,
  followupNotFound,
  isReadOnly,
  LABEL_SELECT,
  PERSON_SELECT,
  STUDENT_SELECT,
  toLabel,
  toLabels,
  toPerson,
  toStudent,
  toTutor,
  TUTOR_SELECT,
} from './followup-view.js';

/** Room for a change that waits for another change of the same card. */
export const FOLLOWUP_TX = { maxWait: 5_000, timeout: 30_000 } as const;

/** How long adding a card waits for a sheet replacement or a deletion that holds the student. */
const CREATE_LOCK_TIMEOUT = '5s';

const cardExists = (cardId: string | undefined) =>
  new ConflictException({
    code: 'CARD_EXISTS',
    message: 'This student already has a follow-up card.',
    cardId,
  });

/**
 * The body of a new card or a new reason: the document, and only the other `keys`. An unknown key is
 * a validation error as on every route; a missing document is refused as a format.
 */
function toReason(body: unknown, keys: readonly string[] = []) {
  const given: { doc?: unknown } = typeof body === 'object' && body !== null ? body : {};
  if (Object.keys(given).some((key) => key !== 'doc' && !keys.includes(key))) {
    throw new BadRequestException(['the body has a property that should not exist']);
  }
  const reason = toRichText(given.doc, {
    name: 'reason',
    max: FOLLOWUP_REASON_MAX,
    limits: FOLLOWUP_REASON_DOC_LIMITS,
  });
  return { reason: reason.text, richReason: reason.doc };
}

const GENERATION_SELECT = {
  id: true,
  code: true,
  name: true,
  status: true,
  endDate: true,
} satisfies Prisma.GenerationSelect;
type GenerationRow = Prisma.GenerationGetPayload<{ select: typeof GENERATION_SELECT }>;

const byClass = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

function toBoardItem(
  g: GenerationRow,
  counts: { open: number; movedOut: number },
): FollowupBoardItem {
  const status = generationStatus(g, new Date());
  return {
    generationId: g.id,
    code: g.code,
    name: g.name,
    status,
    readOnly: status !== 'ACTIVE',
    ...counts,
  };
}

/** A card locked for a change, and the generation the audit entry names. */
export interface LockedCard {
  card: CardRow;
  generationId: string;
}

/**
 * Follow-up boards and cards (docs/plan-student-followup.md, decisions.md SF1–SF14). Every change
 * locks the card and writes its history and audit entry in the same transaction. The reason never
 * reaches a log or the audit log.
 */
@Injectable()
export class FollowupCardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly guard: AcademicGuardService,
    private readonly audit: AuditService,
    private readonly views: FollowupViewAudit,
  ) {}

  async boards(): Promise<FollowupBoardItem[]> {
    const [generations, counts] = await Promise.all([
      this.prisma.client.generation.findMany({
        select: GENERATION_SELECT,
        orderBy: [{ startDate: 'desc' }, { code: 'asc' }],
      }),
      this.prisma.client.$queryRaw<{ generation_id: string; open: number; moved_out: number }[]>`
        SELECT s.generation_id,
               (count(*) FILTER (WHERE c.status = 'OPEN'))::int AS open,
               (count(*) FILTER (WHERE c.status = 'MOVED_OUT'))::int AS moved_out
          FROM followup_cards c JOIN students s ON s.id = c.student_id
         GROUP BY s.generation_id`,
    ]);
    const byGeneration = new Map(counts.map((c) => [c.generation_id, c]));
    return generations.map((g) => {
      const c = byGeneration.get(g.id);
      return toBoardItem(g, { open: c?.open ?? 0, movedOut: c?.moved_out ?? 0 });
    });
  }

  async board(generationId: string): Promise<FollowupBoard> {
    const db = this.prisma.client;
    const generation = await db.generation.findUnique({
      where: { id: generationId },
      select: GENERATION_SELECT,
    });
    if (!generation) throw followupNotFound('Generation');
    const [students, activity] = await Promise.all([
      db.student.findMany({
        where: { generationId },
        select: {
          ...STUDENT_SELECT,
          followupCard: {
            include: {
              tutor: { select: TUTOR_SELECT },
              labels: CARD_LABELS,
              files: {
                where: { kind: 'PHOTO', status: 'CLEAN', deletedAt: null },
                select: { id: true },
              },
            },
          },
        },
        orderBy: { studentCode: 'asc' },
      }),
      db.followupComment.groupBy({
        by: ['cardId'],
        where: { card: { student: { generationId } } },
        _count: true,
        _max: { createdAt: true },
      }),
    ]);
    const latest = await latestStudentTerms(
      db,
      students.map((s) => s.id),
    );
    const activityOf = new Map(activity.map((a) => [a.cardId, a]));
    const cards = students
      .flatMap((s) => {
        const card = s.followupCard;
        if (!card) return [];
        const comments = activityOf.get(card.id);
        return [
          {
            id: card.id,
            student: toStudent(s, latest.get(s.id)),
            status: card.status,
            reason: card.reason,
            reasonDoc: storedDoc(card.richReason, card.reason),
            tutor: card.tutor && toTutor(card.tutor),
            comments: comments?._count ?? 0,
            lastActivityAt: (comments?._max.createdAt ?? card.createdAt).toISOString(),
            labels: toLabels(card.labels),
            photoId: card.files[0]?.id ?? null,
          },
        ];
      })
      // Stable: within a class the student ID order of the query stays. No class: last.
      .toSorted((a, b) => {
        const [x, y] = [a.student.className, b.student.className];
        if (x === null || y === null) return Number(x === null) - Number(y === null);
        return byClass(x, y);
      });
    const open = cards.filter((c) => c.status === 'OPEN').length;
    return {
      ...toBoardItem(generation, { open, movedOut: cards.length - open }),
      classes: [...new Set([...latest.values()].map((t) => t.className))].toSorted(byClass),
      cards,
    };
  }

  /** The card page. */
  async open(id: string, actor: AuthUser, meta: RequestMeta): Promise<FollowupCard> {
    await this.views.record(id, actor, meta);
    return this.card(id);
  }

  private async card(id: string): Promise<FollowupCard> {
    const row = await this.prisma.client.followupCard.findUnique({
      where: { id },
      include: {
        student: { select: STUDENT_SELECT },
        tutor: { select: TUTOR_SELECT },
        creator: { select: PERSON_SELECT },
        labels: CARD_LABELS,
      },
    });
    if (!row) throw followupNotFound('Card');
    const latest = await latestStudentTerms(this.prisma.client, [row.studentId]);
    return {
      id: row.id,
      student: toStudent(row.student, latest.get(row.studentId)),
      status: row.status,
      reason: row.reason,
      reasonDoc: storedDoc(row.richReason, row.reason),
      tutor: row.tutor && toTutor(row.tutor),
      createdBy: row.creator && toPerson(row.creator),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      readOnly: isReadOnly(row.student.generation),
      labels: toLabels(row.labels),
    };
  }

  async events(
    id: string,
    query: FollowupEventsQueryDto,
    actor: AuthUser,
    meta: RequestMeta,
  ): Promise<Paginated<FollowupCardEvent>> {
    await this.views.record(id, actor, meta);
    const where: Prisma.FollowupCardEventWhereInput = {
      cardId: id,
      ...(query.moves === 'true' && { type: { in: [...FOLLOWUP_MOVE_EVENTS] } }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.followupCardEvent.findMany({
        where,
        include: {
          actor: { select: PERSON_SELECT },
          oldTutor: { select: PERSON_SELECT },
          newTutor: { select: PERSON_SELECT },
          attachment: { select: { id: true, kind: true, fileName: true } },
          label: { select: LABEL_SELECT },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...skipTake(query),
      }),
      this.prisma.client.followupCardEvent.count({ where }),
    ]);
    return paginated(
      rows.map((e) => ({
        id: e.id,
        type: e.type,
        actor: e.actor && toPerson(e.actor),
        oldReason: e.oldReason,
        oldReasonDoc: storedDoc(e.oldRichReason, e.oldReason),
        oldTutor: e.oldTutor && toPerson(e.oldTutor),
        newTutor: e.newTutor && toPerson(e.newTutor),
        file: e.attachment && {
          id: e.attachment.id,
          kind: e.attachment.kind,
          name: e.attachment.fileName,
        },
        label: e.label && toLabel(e.label),
        createdAt: e.createdAt.toISOString(),
      })),
      total,
      query,
    );
  }

  /** Who may be assigned: active accounts with the role Trainer, by name. */
  async tutors(): Promise<FollowupTutor[]> {
    const users = await this.prisma.client.user.findMany({
      where: { status: 'ACTIVE', staffRole: { roleCode: 'TRAINER' } },
      select: TUTOR_SELECT,
    });
    return users.map(toTutor).toSorted((a, b) => a.name.localeCompare(b.name));
  }

  async create(body: unknown, actor: AuthUser, meta: RequestMeta): Promise<FollowupCard> {
    const { studentId } = Object(body) as { studentId?: unknown };
    if (typeof studentId !== 'string' || !isUUID(studentId)) {
      throw new BadRequestException(['studentId must be a UUID']);
    }
    const reason = toReason(body, ['studentId']);
    let cardId: string;
    try {
      cardId = await this.prisma.client.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('lock_timeout', ${CREATE_LOCK_TIMEOUT}, true)`;
        const student = await tx.student.findUnique({
          where: { id: studentId },
          select: { generationId: true },
        });
        if (!student) throw followupNotFound('Student');
        const { generationId } = student;
        await this.lockGeneration(tx, generationId);
        // Waits for a deletion or a sheet replacement that holds the student; gone after it: 404.
        const [locked] = await tx.$queryRaw<{ study_status: string }[]>`
          SELECT study_status::text FROM students WHERE id = ${studentId}::uuid FOR KEY SHARE`;
        if (!locked) throw followupNotFound('Student');
        const existing = await tx.followupCard.findUnique({
          where: { studentId },
          select: { id: true },
        });
        if (existing) throw cardExists(existing.id);
        if (locked.study_status !== 'ACTIVE') {
          throw new UnprocessableEntityException({
            code: 'STUDENT_NOT_ACTIVE',
            message: 'Only a student who is studying can be added to follow-up.',
          });
        }
        const card = await tx.followupCard.create({
          data: { studentId, ...reason, createdBy: actor.userId },
        });
        await this.recordChange(tx, { card, generationId }, actor, meta, {
          action: 'followup.card.created',
          event: { type: 'ADDED' },
        });
        return card.id;
      }, FOLLOWUP_TX);
    } catch (err) {
      if (isLockTimeout(err)) {
        throw new ConflictException({
          code: 'STUDENT_BUSY',
          message: "This student's sheet is being synced. Try again in a few minutes.",
        });
      }
      if (!isUniqueViolation(err)) throw err;
      // Added by someone else at the same moment.
      const card = await this.prisma.client.followupCard.findUnique({
        where: { studentId },
        select: { id: true },
      });
      throw cardExists(card?.id);
    }
    return this.card(cardId);
  }

  // The three changes below answer with the card and its reason. A change writes its own audit entry;
  // without one the answer is only a read, so it is recorded as a view.

  /** The same document again changes nothing; another format of the same text is a change. */
  async updateReason(id: string, body: unknown, actor: AuthUser, meta: RequestMeta) {
    const reason = toReason(body);
    const changed = await this.prisma.client.$transaction(async (tx) => {
      const locked = await this.lockCard(tx, id);
      if (isDeepStrictEqual(locked.card.richReason, reason.richReason)) return false;
      await tx.followupCard.update({ where: { id }, data: reason });
      await this.recordChange(tx, locked, actor, meta, {
        action: 'followup.card.updated',
        event: {
          type: 'REASON_CHANGED',
          oldReason: locked.card.reason,
          oldRichReason: locked.card.richReason ?? undefined,
        },
      });
      return true;
    }, FOLLOWUP_TX);
    if (!changed) await this.views.record(id, actor, meta);
    return this.card(id);
  }

  async move(id: string, to: FollowupCardStatus, actor: AuthUser, meta: RequestMeta) {
    const changed = await this.prisma.client.$transaction(async (tx) => {
      const locked = await this.lockCard(tx, id);
      if (locked.card.status === to) return false;
      await tx.followupCard.update({ where: { id }, data: { status: to } });
      await this.recordChange(tx, locked, actor, meta, {
        action: 'followup.card.moved',
        event: { type: to === 'MOVED_OUT' ? 'MOVED_OUT' : 'MOVED_BACK' },
        metadata: { to },
      });
      return true;
    }, FOLLOWUP_TX);
    if (!changed) await this.views.record(id, actor, meta);
    return this.card(id);
  }

  async assignTutor(id: string, tutorId: string | null, actor: AuthUser, meta: RequestMeta) {
    const changed = await this.prisma.client.$transaction(async (tx) => {
      const locked = await this.lockCard(tx, id);
      const from = locked.card.tutorId;
      if (from === tutorId) return false;
      if (tutorId !== null) {
        const user = await tx.user.findUnique({ where: { id: tutorId }, select: TUTOR_SELECT });
        if (!user || !toTutor(user).active) {
          throw new UnprocessableEntityException({
            code: 'TUTOR_NOT_AVAILABLE',
            message: 'The tutor must be an active account with the role Trainer.',
          });
        }
      }
      await tx.followupCard.update({ where: { id }, data: { tutorId } });
      await this.recordChange(tx, locked, actor, meta, {
        action: 'followup.card.tutor_assigned',
        event: { type: 'TUTOR_CHANGED', oldTutorId: from, newTutorId: tutorId },
        metadata: { from, to: tutorId },
      });
      return true;
    }, FOLLOWUP_TX);
    if (!changed) await this.views.record(id, actor, meta);
    return this.card(id);
  }

  /**
   * The card, locked until the transaction ends, so changes of one card and its comments run one
   * after another. Refuses a graduated or archived generation.
   */
  async lockCard(tx: Prisma.TransactionClient, id: string): Promise<LockedCard> {
    const student = await tx.student.findFirst({
      where: { followupCard: { id } },
      select: { generationId: true },
    });
    if (!student) throw followupNotFound('Card');
    await this.lockGeneration(tx, student.generationId);
    await tx.$queryRaw`SELECT id FROM followup_cards WHERE id = ${id}::uuid FOR UPDATE`;
    const card = await tx.followupCard.findUnique({ where: { id } });
    if (!card) throw followupNotFound('Card');
    return { card, generationId: student.generationId };
  }

  /** Deleting the generation waits for this change; a sync (which only updates it) does not. */
  private async lockGeneration(tx: Prisma.TransactionClient, id: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM generations WHERE id = ${id}::uuid FOR KEY SHARE`;
    await this.guard.assertGenerationEditable(id, tx);
  }

  /** The history row and the audit entry of one card change. */
  async recordChange(
    tx: Prisma.TransactionClient,
    { card, generationId }: LockedCard,
    actor: AuthUser,
    meta: RequestMeta,
    change: {
      action: string;
      event: Omit<Prisma.FollowupCardEventUncheckedCreateInput, 'cardId' | 'actorId'>;
      metadata?: Record<string, string | null>;
    },
  ): Promise<void> {
    await tx.followupCardEvent.create({
      data: { ...change.event, cardId: card.id, actorId: actor.userId },
    });
    await this.audit.record(
      {
        action: change.action,
        actorUserId: actor.userId,
        entityType: 'followup_card',
        entityId: card.id,
        metadata: {
          studentId: card.studentId,
          generationId,
          cardId: card.id,
          ...change.metadata,
        },
        context: meta,
      },
      tx,
    );
  }
}
