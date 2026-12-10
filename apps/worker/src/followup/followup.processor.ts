import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { FollowupPostStatus } from '@ssrs/database';
import {
  FOLLOWUP_EVENT,
  FOLLOWUP_MAX_ATTEMPTS,
  FOLLOWUP_QUEUE,
  FOLLOWUP_SEND_JOB,
  QUEUE_PREFIX,
  followupBackoffMs,
  followupJobOptions,
  type FollowupFailedSubject,
  type FollowupSendJobData,
} from '@ssrs/shared';
import { DelayedError, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { WORKER_ENV, type WorkerEnv } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { FollowupQueue } from './followup-queue.js';
import { FollowupTokenStore } from './followup-token.js';
import { FollowupClient, type FollowupOutcome } from './followup.client.js';

/** A row still SENDING this long after it was created, with no active job, was interrupted. */
export const FOLLOWUP_SENDING_STUCK_MS = 5 * 60_000;
/** A PENDING row this old with no live job lost its job (e.g. the enqueue after commit failed). */
export const FOLLOWUP_PENDING_ORPHAN_MS = 2 * 60_000;
export const FOLLOWUP_SWEEP_INTERVAL_MS = 60_000;

const LIVE_STATES = new Set(['waiting', 'delayed', 'active', 'prioritized', 'waiting-children']);
const TERMINAL: readonly FollowupPostStatus[] = ['SENT', 'FAILED', 'DEAD', 'SKIPPED'];

export type FollowupResult = 'SENT' | 'FAILED' | 'DEAD' | 'SKIPPED' | 'RETRY' | 'NOT_PENDING';

/** An attempt's outcome after the 401 dance: what to record. */
type Final = Exclude<FollowupOutcome, { kind: 'UNAUTHORIZED' }>;

/**
 * Sends Follow-up posts (decisions.md FU18, contract B2–B4). The `followup_posts` row is the
 * authority; the job carries its id.
 *
 * - Claim PENDING → SENDING with a conditional update.
 * - The student is read at send time; a deleted student is SKIPPED (STUDENT_DELETED).
 * - 2xx / 409 SENT. 401: sign in again once and retry the post once. 408 / 425 / 429 / 5xx /
 *   timeout / connection error: back to PENDING and a delayed job (B4 schedule, Retry-After up to
 *   1 h); DEAD after the 8th attempt. Any other 4xx (and a redirect): FAILED, no retry.
 * - The sweep re-enqueues PENDING rows without a live job and resends rows left SENDING (the
 *   idempotency key makes a resend safe).
 * - When every post of a release is terminal: its counts, `completed_at` and an audit entry.
 *
 * Logs carry ids, statuses and error codes only: never the password, their token, a payload or
 * a name.
 */
@Injectable()
export class FollowupProcessor implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(FollowupProcessor.name);
  private worker: Worker<FollowupSendJobData> | undefined;
  private connection: Redis | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;
  private tokens: FollowupTokenStore | undefined;
  private client: FollowupClient | undefined;

  constructor(
    @Inject(WORKER_ENV) private readonly env: WorkerEnv,
    private readonly prisma: PrismaService,
    private readonly followupQueue: FollowupQueue,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const { FOLLOWUP_BASE_URL: baseUrl, FOLLOWUP_USERNAME: username } = this.env;
    const password = this.env.FOLLOWUP_PASSWORD;
    if (!this.env.followup.enabled || !baseUrl || !username || !password) {
      this.logger.log(`Follow-up posts are off: ${this.env.followup.reason ?? 'not configured'}`);
      return;
    }
    const connection = new Redis(this.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      connectionName: 'ssrs-worker-followup',
    });
    this.connection = connection;
    this.client = new FollowupClient({ baseUrl, username, password });
    this.tokens = new FollowupTokenStore(connection, this.client);
    await this.sweep().catch((err: unknown) =>
      this.logger.warn(`Follow-up sweep failed: ${errName(err)}`),
    );
    this.worker = new Worker<FollowupSendJobData>(
      FOLLOWUP_QUEUE,
      (job, token) => this.process(job, token),
      { connection, prefix: QUEUE_PREFIX, concurrency: 4 },
    );
    this.worker.on('error', (err) => this.logger.error(`Follow-up queue error: ${errName(err)}`));
    this.logger.log(`Consuming queue "${FOLLOWUP_QUEUE}"`);
    this.sweepTimer = setInterval(() => {
      this.sweep().catch((err: unknown) =>
        this.logger.warn(`Follow-up sweep failed: ${errName(err)}`),
      );
    }, FOLLOWUP_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.sweepTimer);
    await this.worker?.close();
    await this.connection?.quit().catch(() => this.connection?.disconnect());
  }

  async process(job: Job<FollowupSendJobData>, token?: string): Promise<FollowupResult> {
    const id = job.data.postId;
    const db = this.prisma.client;
    const claimed = await db.followupPost.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'SENDING' },
    });
    if (claimed.count === 0) return 'NOT_PENDING';
    try {
      return await this.deliver(job, token, id);
    } catch (err) {
      if (err instanceof DelayedError) throw err;
      this.logger.error({
        msg: 'Follow-up post failed unexpectedly',
        postId: id,
        error: errName(err),
      });
      // Unexpected (e.g. database) error: counts as an attempt and waits like any retry (N4).
      // Only if even that fails (database down) is the row left to the sweep.
      const post = await db.followupPost
        .findUnique({ where: { id }, select: { id: true, releaseId: true, attempts: true } })
        .catch(() => null);
      if (post) {
        return this.retryLater(job, token, post, {
          kind: 'RETRY',
          status: null,
          code: 'WORKER_ERROR',
          retryAfterMs: null,
        });
      }
      await db.followupPost
        .updateMany({ where: { id, status: 'SENDING' }, data: { status: 'PENDING' } })
        .catch(() => undefined);
      throw new Error('Follow-up post not sent yet: WORKER_ERROR', { cause: err });
    }
  }

  /**
   * Back to PENDING with one more attempt, then a delayed job (B4 schedule, Retry-After); DEAD
   * after the last attempt. The BullMQ worker always passes a lock token; only a direct call
   * (tests) has none, and then the row waits for the sweep.
   */
  private async retryLater(
    job: Job<FollowupSendJobData>,
    jobToken: string | undefined,
    post: { id: string; releaseId: string; attempts: number },
    outcome: Final & { kind: 'RETRY' },
  ): Promise<FollowupResult> {
    const attempts = post.attempts + 1;
    if (attempts >= FOLLOWUP_MAX_ATTEMPTS) {
      return this.finish(post, 'DEAD', { code: outcome.code, status: outcome.status, attempts });
    }
    await this.prisma.client.followupPost.updateMany({
      where: { id: post.id, status: 'SENDING' },
      data: {
        status: 'PENDING',
        attempts,
        lastErrorCode: outcome.code,
        lastHttpStatus: outcome.status,
      },
    });
    const delay = followupBackoffMs(attempts, outcome.retryAfterMs);
    this.logger.warn({
      msg: 'Follow-up post not accepted; will retry',
      postId: post.id,
      code: outcome.code,
      httpStatus: outcome.status,
      attempt: attempts,
      delayMs: delay,
    });
    if (jobToken) {
      await job.moveToDelayed(Date.now() + delay, jobToken);
      throw new DelayedError();
    }
    return 'RETRY';
  }

  private async deliver(
    job: Job<FollowupSendJobData>,
    jobToken: string | undefined,
    id: string,
  ): Promise<FollowupResult> {
    const db = this.prisma.client;
    const post = await db.followupPost.findUnique({
      where: { id },
      include: {
        release: {
          select: {
            id: true,
            termId: true,
            releasedAt: true,
            term: { select: { number: true } },
            generation: { select: { code: true } },
          },
        },
      },
    });
    if (!post) return 'NOT_PENDING'; // its generation was deleted
    const student = await db.student.findUnique({
      where: { studentCode: post.studentCode },
      select: {
        id: true,
        studentCode: true,
        studyStatus: true,
        fullName: true,
        firstName: true,
        lastName: true,
        gender: true,
        latestTermNumber: true,
        className: true,
        generation: { select: { code: true } },
        program: { select: { code: true, name: true } },
      },
    });
    if (!student) return this.finish(post, 'SKIPPED', { code: 'STUDENT_DELETED', status: null });
    // Re-checked at send time (M1): only an ACTIVE student, and only subjects still released to
    // them (offering ACTIVE + VISIBLE, enrollment ENROLLED). Scores stay those of the release.
    if (student.studyStatus !== 'ACTIVE') {
      return this.finish(post, 'SKIPPED', { code: 'NOT_ACTIVE', status: null });
    }
    const failedSubjects = await this.stillReleased(
      post.release.termId,
      student.id,
      post.failedSubjects as unknown as FollowupFailedSubject[],
    );
    if (failedSubjects.length === 0) {
      return this.finish(post, 'SKIPPED', { code: 'TERM_HIDDEN', status: null });
    }

    const payload = {
      idempotencyKey: post.idempotencyKey,
      event: FOLLOWUP_EVENT,
      releasedAt: post.release.releasedAt.toISOString(),
      sentAt: new Date().toISOString(),
      generationCode: post.release.generation.code,
      termNumber: post.release.term.number,
      student: {
        studentId: student.studentCode,
        fullName: student.fullName,
        firstName: student.firstName,
        lastName: student.lastName,
        gender: student.gender,
        generationCode: student.generation.code,
        currentTerm:
          student.latestTermNumber === null ? null : { number: student.latestTermNumber },
        class: student.className,
        program: student.program
          ? { code: student.program.code, name: student.program.name }
          : null,
      },
      failedSubjects,
    };

    const outcome = await this.send(post.idempotencyKey, payload);
    const attempts = post.attempts + 1;
    switch (outcome.kind) {
      case 'SENT':
        return this.finish(post, 'SENT', { code: null, status: outcome.status, attempts });
      case 'PERMANENT':
        return this.finish(post, 'FAILED', {
          code: outcome.code,
          status: outcome.status,
          attempts,
        });
      case 'RETRY':
        return this.retryLater(job, jobToken, post, outcome);
    }
  }

  /** The snapshot's subjects whose offering is still ACTIVE + VISIBLE with the student ENROLLED. */
  private async stillReleased(
    termId: string,
    studentId: string,
    subjects: readonly FollowupFailedSubject[],
  ): Promise<FollowupFailedSubject[]> {
    if (!Array.isArray(subjects) || subjects.length === 0) return [];
    const open = await this.prisma.client.enrollment.findMany({
      where: {
        studentId,
        status: 'ENROLLED',
        offering: {
          termId,
          status: 'ACTIVE',
          visibility: 'VISIBLE',
          course: { code: { in: subjects.map((x) => x.subjectCode) } },
        },
      },
      select: { offering: { select: { course: { select: { code: true } } } } },
    });
    const codes = new Set(open.map((e) => e.offering.course.code.toUpperCase()));
    return subjects.filter((x) => codes.has(x.subjectCode.toUpperCase()));
  }

  /** Token, post, and on a 401 one fresh sign-in and one more post (B3). */
  private async send(key: string, payload: unknown): Promise<Final> {
    const { client, tokens } = this;
    if (!client || !tokens) throw new Error('Follow-up processor not started');
    const first = await tokens.get();
    if (first.kind !== 'OK') return signInFailure(first);
    const outcome = await client.post(first.token, key, payload);
    if (outcome.kind !== 'UNAUTHORIZED') return outcome;
    this.logger.warn({ msg: 'Follow-up token refused; signing in again' });
    const fresh = await tokens.refresh(first.token);
    if (fresh.kind !== 'OK') return signInFailure(fresh);
    const again = await client.post(fresh.token, key, payload);
    if (again.kind !== 'UNAUTHORIZED') return again;
    await tokens.forget(fresh.token);
    return { kind: 'RETRY', status: 401, code: 'UNAUTHORIZED', retryAfterMs: null };
  }

  private async finish(
    post: { id: string; releaseId: string },
    status: 'SENT' | 'FAILED' | 'DEAD' | 'SKIPPED',
    detail: { code: string | null; status: number | null; attempts?: number },
  ): Promise<FollowupResult> {
    const db = this.prisma.client;
    await db.followupPost.updateMany({
      where: { id: post.id, status: 'SENDING' },
      data: {
        status,
        ...(detail.attempts !== undefined ? { attempts: detail.attempts } : {}),
        lastErrorCode: detail.code,
        lastHttpStatus: detail.status,
        ...(status === 'SENT' ? { sentAt: new Date() } : {}),
      },
    });
    const log = {
      msg: `Follow-up post ${status.toLowerCase()}`,
      postId: post.id,
      code: detail.code,
      httpStatus: detail.status,
    };
    if (status === 'SENT' || status === 'SKIPPED') this.logger.log(log);
    else this.logger.warn(log);
    await this.completeRelease(post.releaseId).catch((err: unknown) =>
      this.logger.warn({
        msg: 'Could not close a Follow-up release',
        releaseId: post.releaseId,
        error: errName(err),
      }),
    );
    return status;
  }

  /** When every post of the release is terminal: counts, completed_at, audit (once). */
  async completeRelease(releaseId: string): Promise<boolean> {
    return this.prisma.client.$transaction(async (tx) => {
      const groups = await tx.followupPost.groupBy({
        by: ['status'],
        where: { releaseId },
        _count: { status: true },
      });
      const count = (s: FollowupPostStatus) =>
        groups.find((g) => g.status === s)?._count.status ?? 0;
      if (groups.some((g) => !TERMINAL.includes(g.status) && g._count.status > 0)) return false;
      const counts = {
        sent: count('SENT'),
        failed: count('FAILED'),
        dead: count('DEAD'),
        skipped: count('SKIPPED'),
      };
      const updated = await tx.followupRelease.updateMany({
        where: { id: releaseId, completedAt: null },
        data: {
          sentCount: counts.sent,
          failedCount: counts.failed,
          deadCount: counts.dead,
          skippedCount: counts.skipped,
          completedAt: new Date(),
        },
      });
      if (updated.count === 0) return false;
      const release = await tx.followupRelease.findUniqueOrThrow({
        where: { id: releaseId },
        select: { termId: true },
      });
      await tx.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          action: 'followup.release.delivered',
          entityType: 'term',
          entityId: release.termId,
          metadata: { releaseId, termId: release.termId, ...counts },
        },
      });
      return true;
    });
  }

  /**
   * Reconciles rows with the queue:
   *  - SENDING older than FOLLOWUP_SENDING_STUCK_MS whose job is not active → PENDING and
   *    re-enqueued (a resend is safe: same idempotency key);
   *  - PENDING older than FOLLOWUP_PENDING_ORPHAN_MS with no live job → re-enqueued.
   */
  async sweep(now = Date.now()): Promise<{ resent: number; requeued: number }> {
    const queue = this.followupQueue.queue;
    if (!queue) return { resent: 0, requeued: 0 };
    const db = this.prisma.client;
    let resent = 0;
    let requeued = 0;

    const stuck = await db.followupPost.findMany({
      where: { status: 'SENDING', createdAt: { lt: new Date(now - FOLLOWUP_SENDING_STUCK_MS) } },
      select: { id: true },
      take: 200,
    });
    for (const row of stuck) {
      const job = await queue.getJob(row.id);
      if (job && (await job.getState()) === 'active') continue;
      const moved = await db.followupPost.updateMany({
        where: { id: row.id, status: 'SENDING' },
        data: { status: 'PENDING', lastErrorCode: 'INTERRUPTED' },
      });
      if (moved.count === 0) continue;
      if (job) await job.remove().catch(() => undefined);
      await queue.add(FOLLOWUP_SEND_JOB, { postId: row.id }, followupJobOptions(row.id));
      resent++;
    }

    const pending = await db.followupPost.findMany({
      where: { status: 'PENDING', createdAt: { lt: new Date(now - FOLLOWUP_PENDING_ORPHAN_MS) } },
      select: { id: true },
      take: 500,
    });
    for (const row of pending) {
      const job = await queue.getJob(row.id);
      const state = job ? await job.getState() : 'missing';
      if (LIVE_STATES.has(state)) continue;
      if (job) await job.remove().catch(() => undefined);
      await queue.add(FOLLOWUP_SEND_JOB, { postId: row.id }, followupJobOptions(row.id));
      requeued++;
    }
    if (resent || requeued) {
      this.logger.warn(`Follow-up sweep: ${resent} resent, ${requeued} re-queued`);
    }
    return { resent, requeued };
  }
}

/** A failed sign-in, as the post's outcome: wrong credentials are retried later (B1). */
function signInFailure(result: Exclude<FollowupOutcome, { kind: 'SENT' }>): Final {
  if (result.kind === 'UNAUTHORIZED') {
    return { kind: 'RETRY', status: 401, code: 'LOGIN_REJECTED', retryAfterMs: null };
  }
  if (result.kind === 'PERMANENT') return { ...result, code: `LOGIN_${result.code}` };
  return {
    ...result,
    code: result.code.startsWith('LOGIN_') ? result.code : `LOGIN_${result.code}`,
  };
}

function errName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}
