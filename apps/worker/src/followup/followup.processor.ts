import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  FOLLOWUP_EVENT,
  FOLLOWUP_QUEUE,
  FOLLOWUP_RELEASE_JOB,
  FOLLOWUP_SEND_JOB,
  QUEUE_PREFIX,
  followupBackoffMs,
  followupIdempotencyKey,
  type FollowupReleaseJobData,
  type FollowupSendJobData,
} from '@ssrs/shared';
import { computeStudentFailures, computeTermFailures, latestStudentTerms } from '@ssrs/sync';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { WORKER_ENV, type WorkerEnv } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { FollowupQueue, type FollowupJobData } from './followup-queue.js';
import { FollowupTokenStore } from './followup-token.js';
import { FollowupClient, type FollowupOutcome } from './followup.client.js';

/** An attempt's outcome after the 401 dance. */
type Final = Exclude<FollowupOutcome, { kind: 'UNAUTHORIZED' }>;

/** Retry on the B4 schedule; `retryAfterMs` (their Retry-After) wins, capped at 1 h. */
export class FollowupRetryError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number | null,
    readonly retryAfterMs: number | null,
  ) {
    super(`Follow-up post not accepted: ${code}`);
    this.name = 'FollowupRetryError';
  }
}

/** Never retried (another 4xx, a redirect). */
export class FollowupPermanentError extends UnrecoverableError {
  constructor(
    readonly code: string,
    readonly httpStatus: number | null,
  ) {
    super(`Follow-up post refused: ${code}`);
    this.name = 'FollowupPermanentError';
  }
}

/** The BullMQ backoff strategy of send jobs; `attemptsMade` counts failed attempts (1-based). */
export function followupBackoffStrategy(attemptsMade: number, _type?: string, err?: Error): number {
  return followupBackoffMs(
    attemptsMade,
    err instanceof FollowupRetryError ? err.retryAfterMs : null,
  );
}

export type FollowupResult =
  | 'SENT'
  | 'SKIPPED_STUDENT_DELETED'
  | 'SKIPPED_NOT_ACTIVE'
  | 'SKIPPED_TERM_HIDDEN'
  | 'SKIPPED_NO_LONGER_FAILING'
  | `QUEUED_${number}`;

/**
 * Follow-up Part B in the worker (contract B1–B4). Nothing is stored in the database except one
 * `followup.post.failed` audit entry when a post fails for good.
 *
 * - `followup.release`: computes the term's failing ACTIVE students and adds one
 *   `followup.send` job per student (job id = idempotency key `<releaseKey>.<studentCode>`).
 * - `followup.send`: reads the student at send time (missing: STUDENT_DELETED; not ACTIVE:
 *   NOT_ACTIVE) and keeps only subjects still released to them (none: TERM_HIDDEN); then posts.
 *   2xx / 409 done. 401: sign in again once and retry once. 408 / 425 / 429 / 5xx / timeout:
 *   retried on the B4 schedule (8 attempts, Retry-After honoured). Any other 4xx and a
 *   redirect: failed, never retried.
 *
 * Logs carry ids, statuses and error codes only: never the password, their token, a payload or
 * a name.
 */
@Injectable()
export class FollowupProcessor implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(FollowupProcessor.name);
  private worker: Worker<FollowupJobData> | undefined;
  private connection: Redis | undefined;
  private tokens: FollowupTokenStore | undefined;
  private client: FollowupClient | undefined;

  constructor(
    @Inject(WORKER_ENV) private readonly env: WorkerEnv,
    private readonly prisma: PrismaService,
    private readonly followupQueue: FollowupQueue,
  ) {}

  onApplicationBootstrap(): void {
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
    this.worker = new Worker<FollowupJobData>(FOLLOWUP_QUEUE, (job) => this.process(job), {
      connection,
      prefix: QUEUE_PREFIX,
      concurrency: 4,
      settings: { backoffStrategy: followupBackoffStrategy },
    });
    this.worker.on('error', (err) => this.logger.error(`Follow-up queue error: ${errName(err)}`));
    this.logger.log(`Consuming queue "${FOLLOWUP_QUEUE}"`);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
    await this.connection?.quit().catch(() => this.connection?.disconnect());
  }

  async process(job: Job<FollowupJobData>): Promise<FollowupResult> {
    if (job.name === FOLLOWUP_RELEASE_JOB) {
      const data = job.data as FollowupReleaseJobData;
      try {
        return await this.release(data);
      } catch (err) {
        const attempts = job.attemptsMade + 1;
        if (err instanceof UnrecoverableError || attempts >= (job.opts.attempts ?? 1)) {
          this.logger.error({
            msg: 'Follow-up release job failed',
            releaseKey: data.releaseKey,
            termId: data.termId,
            trigger: data.trigger,
            attempts,
            error: errName(err),
          });
          await this.audit('followup.release.failed', data.termId, {
            termId: data.termId,
            releaseKey: data.releaseKey,
            trigger: data.trigger,
            attempts,
          });
        }
        throw err;
      }
    }
    if (job.name !== FOLLOWUP_SEND_JOB) {
      throw new UnrecoverableError(`Unknown Follow-up job ${job.name}`);
    }
    const data = job.data as FollowupSendJobData;
    try {
      return await this.sendOne(data);
    } catch (err) {
      const attempts = job.attemptsMade + 1;
      const last = err instanceof UnrecoverableError || attempts >= (job.opts.attempts ?? 1);
      const code =
        err instanceof FollowupRetryError || err instanceof FollowupPermanentError
          ? err.code
          : 'WORKER_ERROR';
      const httpStatus =
        err instanceof FollowupRetryError || err instanceof FollowupPermanentError
          ? err.httpStatus
          : null;
      const log = {
        msg: last ? 'Follow-up post failed' : 'Follow-up post not accepted; will retry',
        releaseKey: data.releaseKey,
        termId: data.termId,
        studentCode: data.studentCode,
        code,
        httpStatus,
        attempt: attempts,
      };
      if (last) {
        this.logger.error(log);
        await this.audit('followup.post.failed', data.termId, {
          termId: data.termId,
          releaseKey: data.releaseKey,
          studentCode: data.studentCode,
          code,
          httpStatus,
          attempts,
        });
      } else {
        this.logger.warn(log);
      }
      throw err;
    }
  }

  /** `followup.release`: failing students → one send job each. */
  private async release(data: FollowupReleaseJobData): Promise<FollowupResult> {
    const failures = await computeTermFailures(this.prisma.client, data.termId);
    this.logger.log({
      msg: 'Follow-up release computed',
      releaseKey: data.releaseKey,
      termId: data.termId,
      trigger: data.trigger,
      failing: failures.students.length,
      noGradeScale: failures.noGradeScale,
    });
    await this.followupQueue.enqueueSends(
      failures.students.map((s) => ({
        releaseKey: data.releaseKey,
        termId: data.termId,
        releasedAt: data.releasedAt,
        studentCode: s.studentCode,
        failedSubjects: s.failedSubjects,
      })),
    );
    return `QUEUED_${failures.students.length}`;
  }

  /** `followup.send`: fresh student, re-checked subjects, one post. */
  private async sendOne(data: FollowupSendJobData): Promise<FollowupResult> {
    const db = this.prisma.client;
    const student = await db.student.findUnique({
      where: { studentCode: data.studentCode },
      select: {
        id: true,
        studentCode: true,
        studyStatus: true,
        fullName: true,
        firstName: true,
        lastName: true,
        gender: true,
        generation: { select: { code: true } },
      },
    });
    if (!student) return this.skipped(data, 'STUDENT_DELETED');
    if (student.studyStatus !== 'ACTIVE') return this.skipped(data, 'NOT_ACTIVE');
    const term = await db.term.findUnique({
      where: { id: data.termId },
      select: { number: true, generation: { select: { code: true } } },
    });
    if (!term) return this.skipped(data, 'TERM_HIDDEN');
    // Recomputed now with the release's calculation: a mark corrected since the release counts,
    // and only subjects still released and still failing are sent, with today's score.
    const now = await computeStudentFailures(
      db,
      data.termId,
      student.id,
      Array.isArray(data.failedSubjects) ? data.failedSubjects.map((x) => x.subjectCode) : [],
    );
    if (now.releasedSubjectCodes.length === 0) return this.skipped(data, 'TERM_HIDDEN');
    const failedSubjects = now.failedSubjects;
    if (failedSubjects.length === 0) return this.skipped(data, 'NO_LONGER_FAILING');

    const latest = (await latestStudentTerms(db, [student.id])).get(student.id);
    const key = followupIdempotencyKey(data.releaseKey, data.studentCode);
    const payload = {
      idempotencyKey: key,
      event: FOLLOWUP_EVENT,
      releasedAt: data.releasedAt,
      sentAt: new Date().toISOString(),
      generationCode: term.generation.code,
      termNumber: term.number,
      student: {
        studentId: student.studentCode,
        fullName: student.fullName,
        firstName: student.firstName,
        lastName: student.lastName,
        gender: student.gender,
        generationCode: student.generation.code,
        currentTerm: latest ? { number: latest.termNumber } : null,
        class: latest?.className ?? null,
        program: latest ? { code: latest.program.code, name: latest.program.name } : null,
      },
      failedSubjects,
    };

    const outcome = await this.send(key, payload);
    switch (outcome.kind) {
      case 'SENT':
        this.logger.log({
          msg: 'Follow-up post sent',
          releaseKey: data.releaseKey,
          termId: data.termId,
          studentCode: data.studentCode,
          httpStatus: outcome.status,
        });
        return 'SENT';
      case 'PERMANENT':
        throw new FollowupPermanentError(outcome.code, outcome.status);
      case 'RETRY':
        throw new FollowupRetryError(outcome.code, outcome.status, outcome.retryAfterMs);
    }
  }

  private skipped(
    data: FollowupSendJobData,
    reason: 'STUDENT_DELETED' | 'NOT_ACTIVE' | 'TERM_HIDDEN' | 'NO_LONGER_FAILING',
  ): FollowupResult {
    this.logger.log({
      msg: 'Follow-up post skipped',
      releaseKey: data.releaseKey,
      termId: data.termId,
      studentCode: data.studentCode,
      reason,
    });
    return `SKIPPED_${reason}`;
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

  /** One SYSTEM audit entry (ids, statuses and counts only); a failure is logged, never thrown. */
  private async audit(
    action: 'followup.post.failed' | 'followup.release.failed',
    termId: string,
    metadata: Record<string, string | number | null>,
  ): Promise<void> {
    await this.prisma.client.auditLog
      .create({
        data: { actorType: 'SYSTEM', action, entityType: 'term', entityId: termId, metadata },
      })
      .catch((err: unknown) =>
        this.logger.error({
          msg: 'Follow-up audit entry not written',
          action,
          releaseKey: metadata['releaseKey'] ?? null,
          error: errName(err),
        }),
      );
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
