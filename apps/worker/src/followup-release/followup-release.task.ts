import { isDeepStrictEqual } from 'node:util';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { isLockTimeout, isUniqueViolation, Prisma, type FollowupReleaseRun } from '@ssrs/database';
import { generationStatus } from '@ssrs/shared';
import { computeStudentFailures, computeTermFailures } from '@ssrs/sync';
import { PrismaService } from '../infra/prisma.service.js';
import { systemComment, systemReason } from './system-comment.js';

const INTERVAL_MS = 15_000;
const MINUTE_MS = 60_000;
/** After each failed attempt; the attempt after the last wait is the last. */
const WAITS_MS = [MINUTE_MS, 5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS];
export const MAX_ATTEMPTS = WAITS_MS.length + 1;
/** Runs taken at once; the rest waits for the next time. */
const BATCH = 50;
const STUDENT_TX = { maxWait: 10_000, timeout: 30_000 } as const;
/** A sheet replacement or a deletion may hold the student: then the run is tried again. */
const LOCK_TIMEOUT = '5s';
/** So many locked students one after another end the attempt: later runs do not wait for them all. */
const MAX_LOCKED = 3;

type Outcome = 'ADDED' | 'MOVED_BACK' | 'COMMENTED' | 'NOTHING';

/** The kind only: a message can quote a value. */
const errorKind = (err: unknown) => {
  if (isLockTimeout(err)) return 'LOCK_TIMEOUT';
  if (err instanceof Prisma.PrismaClientKnownRequestError) return err.code;
  return err instanceof Error ? err.name : 'Error';
};

/**
 * Follow-up after a release (docs/plan-student-followup.md §8): takes the runs that releases left in
 * the database and gives every student who failed a subject a card or a comment by System. Needs
 * neither Redis nor the posts to the outside system. Every step can run twice: the rows are locked,
 * and a card has at most one comment per run. Logs and audit: ids and counts.
 */
@Injectable()
export class FollowupReleaseTask implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(FollowupReleaseTask.name);
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopping = false;
  /** When a failed run is tried again. Only in memory: after a restart it is tried at once. */
  private readonly notBefore = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.run(), INTERVAL_MS);
    this.timer.unref();
  }

  /** Nest ends this before PrismaService, which it depends on: the connection is still there. */
  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    // Only the student at hand is finished; the run stays and goes on after the next start.
    this.stopping = true;
    await this.running;
  }

  /** One at a time: a call during a run waits for that run. Never rejects. */
  run(): Promise<void> {
    this.running ??= this.takeRuns().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async takeRuns(): Promise<void> {
    try {
      const now = Date.now();
      const waiting = [...this.notBefore].flatMap(([id, at]) => (at > now ? [id] : []));
      const runs = await this.prisma.client.followupReleaseRun.findMany({
        where: { status: 'PENDING', id: { notIn: waiting } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: BATCH,
      });
      for (const run of runs) {
        if (this.stopping) return;
        await this.takeRun(run);
      }
    } catch (err) {
      this.logger.warn(`Follow-up release runs failed: ${errorKind(err)}`);
    }
  }

  /** One run. Its failure is counted and never reaches the runs after it. */
  private async takeRun(run: FollowupReleaseRun): Promise<void> {
    const counts = { ADDED: 0, MOVED_BACK: 0, COMMENTED: 0, NOTHING: 0 };
    const errors: string[] = [];
    let noGradeScale = false;
    try {
      const failures = await computeTermFailures(this.prisma.client, run.termId);
      const { students, termNumber } = failures;
      noGradeScale = failures.noGradeScale;
      let locked = 0;
      for (const { studentCode } of students) {
        if (this.stopping) return;
        try {
          counts[await this.addStudent(run, termNumber, studentCode)]++;
          locked = 0;
        } catch (err) {
          errors.push(errorKind(err));
          locked = isLockTimeout(err) ? locked + 1 : 0;
          if (locked === MAX_LOCKED) break;
        }
      }
    } catch (err) {
      errors.push(errorKind(err));
    }
    try {
      if (errors.length > 0) await this.failed(run, errors);
      else await this.done(run, counts, noGradeScale);
    } catch (err) {
      // The run is still PENDING and comes again.
      this.logger.warn(`Follow-up release run ${run.id} was not updated: ${errorKind(err)}`);
    }
  }

  private async done(
    run: FollowupReleaseRun,
    counts: Record<Outcome, number>,
    noGradeScale: boolean,
  ): Promise<void> {
    this.notBefore.delete(run.id);
    const { count } = await this.prisma.client.followupReleaseRun.updateMany({
      where: { id: run.id, status: 'PENDING' },
      data: { status: 'DONE', finishedAt: new Date() },
    });
    if (count === 0) return;
    if (noGradeScale) {
      // Nobody can have failed yet. Once the scale is confirmed the term has to be released again.
      this.logger.warn({
        msg: 'Follow-up release run added nobody: the grade scale is not confirmed',
        runId: run.id,
        termId: run.termId,
        noGradeScale,
      });
      return;
    }
    this.logger.log({
      msg: 'Follow-up release run done',
      runId: run.id,
      termId: run.termId,
      added: counts.ADDED,
      movedBack: counts.MOVED_BACK,
      commented: counts.COMMENTED,
      unchanged: counts.NOTHING,
    });
  }

  private async failed(run: FollowupReleaseRun, errors: string[]): Promise<void> {
    const attempts = run.attempts + 1;
    const last = attempts >= MAX_ATTEMPTS;
    const metadata = { termId: run.termId, runId: run.id, attempts, errors: errors.length };
    const counted = await this.prisma.client.$transaction(async (tx) => {
      // The attempts as they were read: two workers do not count one attempt twice.
      const { count } = await tx.followupReleaseRun.updateMany({
        where: { id: run.id, status: 'PENDING', attempts: run.attempts },
        data: { attempts, ...(last && { status: 'FAILED', finishedAt: new Date() }) },
      });
      if (count > 0 && last) {
        await tx.auditLog.create({
          data: {
            actorType: 'SYSTEM',
            action: 'followup.run.failed',
            entityType: 'term',
            entityId: run.termId,
            metadata,
          },
        });
      }
      return count > 0;
    });
    const wait = WAITS_MS[attempts - 1];
    if (counted && wait !== undefined) this.notBefore.set(run.id, Date.now() + wait);
    else this.notBefore.delete(run.id);
    // Gone with its generation, or counted by another worker.
    if (!counted) return;
    const kinds = [...new Set(errors)];
    if (last) this.logger.error({ msg: 'Follow-up release run failed', ...metadata, kinds });
    else this.logger.warn({ msg: 'Follow-up release run will be tried again', ...metadata, kinds });
  }

  private async addStudent(
    run: FollowupReleaseRun,
    termNumber: number,
    studentCode: string,
  ): Promise<Outcome> {
    const add = () =>
      this.prisma.client.$transaction(
        (tx) => this.addInside(tx, run, termNumber, studentCode),
        STUDENT_TX,
      );
    try {
      return await add();
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A person or another worker added the card at the same moment: now it is there.
      return add();
    }
  }

  /** Locks like a person's change (FollowupCardsService): generation, student, card. */
  private async addInside(
    tx: Prisma.TransactionClient,
    run: FollowupReleaseRun,
    termNumber: number,
    studentCode: string,
  ): Promise<Outcome> {
    await tx.$queryRaw`SELECT set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`;
    const student = await tx.student.findUnique({
      where: { studentCode },
      select: { id: true, generationId: true },
    });
    if (!student) return 'NOTHING';
    const { id: studentId, generationId } = student;
    await tx.$queryRaw`SELECT id FROM generations WHERE id = ${generationId}::uuid FOR KEY SHARE`;
    const generation = await tx.generation.findUnique({
      where: { id: generationId },
      select: { status: true, endDate: true },
    });
    if (!generation || generationStatus(generation, new Date()) !== 'ACTIVE') return 'NOTHING';
    const held = await tx.$queryRaw<unknown[]>`
      SELECT id FROM students WHERE id = ${studentId}::uuid FOR KEY SHARE`;
    if (held.length === 0) return 'NOTHING';
    await tx.$queryRaw`
      SELECT id FROM followup_cards WHERE student_id = ${studentId}::uuid FOR UPDATE`;
    let card = await tx.followupCard.findUnique({ where: { studentId } });

    // Now, not as the run began: released, ACTIVE and today's scores.
    const { failedSubjects } = await computeStudentFailures(tx, run.termId, studentId);
    if (failedSubjects.length === 0) return 'NOTHING';
    const comment = systemComment(failedSubjects);
    if (card && (await this.alreadySaid(tx, run, card.id, comment.richBody))) return 'NOTHING';

    let outcome: Outcome = 'COMMENTED';
    if (!card) {
      outcome = 'ADDED';
      card = await tx.followupCard.create({
        data: { studentId, reason: systemReason(failedSubjects.length, termNumber) },
      });
    } else if (card.status === 'MOVED_OUT') {
      outcome = 'MOVED_BACK';
      await tx.followupCard.update({ where: { id: card.id }, data: { status: 'OPEN' } });
    }
    const ids = { studentId, generationId, cardId: card.id };
    if (outcome !== 'COMMENTED') {
      const added = outcome === 'ADDED';
      await tx.followupCardEvent.create({
        data: { cardId: card.id, type: added ? 'ADDED' : 'MOVED_BACK' },
      });
      await tx.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          action: added ? 'followup.card.created' : 'followup.card.moved',
          entityType: 'followup_card',
          entityId: card.id,
          metadata: added ? ids : { ...ids, to: 'OPEN' },
        },
      });
    }
    const { id: commentId } = await tx.followupComment.create({
      data: { cardId: card.id, releaseRunId: run.id, ...comment },
      select: { id: true },
    });
    await tx.auditLog.create({
      data: {
        actorType: 'SYSTEM',
        action: 'followup.comment.created',
        entityType: 'followup_comment',
        entityId: commentId,
        metadata: ids,
      },
    });
    return outcome;
  }

  /** This run was here before, or System's last comment for the term says the same (SF10). */
  private async alreadySaid(
    tx: Prisma.TransactionClient,
    run: FollowupReleaseRun,
    cardId: string,
    richBody: Prisma.InputJsonObject,
  ): Promise<boolean> {
    if ((await tx.followupComment.count({ where: { cardId, releaseRunId: run.id } })) > 0) {
      return true;
    }
    const last = await tx.followupComment.findFirst({
      where: { cardId, releaseRun: { termId: run.termId } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { richBody: true },
    });
    // JSONB keeps its own key order, which this comparison ignores.
    return last !== null && isDeepStrictEqual(last.richBody, richBody);
  }
}
