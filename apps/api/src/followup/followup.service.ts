import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import {
  FOLLOWUP_QUEUE,
  FOLLOWUP_SEND_JOB,
  QUEUE_PREFIX,
  followupJobOptions,
  type FollowupSendJobData,
  type FollowupTrigger,
} from '@ssrs/shared';
import { queueFollowupSafely, type QueueFollowupResult } from '@ssrs/sync';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { API_ENV, type ApiEnv } from '../config/env.js';

/**
 * Follow-up Part B producer (decisions.md FU15–FU17). In a release transaction, after a non-null
 * setTermVisibility(…, true), `queueInRelease` writes the outbox rows under a savepoint (an error
 * never fails the release); after commit `enqueueAfterCommit` hands the post ids to the worker.
 * When the feature is off nothing is written and no Redis connection is opened.
 */
@Injectable()
export class FollowupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FollowupService.name);
  private connection: Redis | undefined;
  private queue: Queue<FollowupSendJobData, string, string> | undefined;
  readonly enabled: boolean;

  constructor(@Inject(API_ENV) private readonly env: ApiEnv) {
    this.enabled = env.followup.enabled;
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.log(`Follow-up posts are off: ${this.env.followup.reason ?? 'not configured'}`);
      return;
    }
    const connection = new Redis(this.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
      connectionName: 'ssrs-api-followup',
    });
    connection.on('error', () => undefined); // surfaced through enqueue failures
    this.connection = connection;
    this.queue = new Queue(FOLLOWUP_QUEUE, { connection, prefix: QUEUE_PREFIX });
  }

  /** Inside the release transaction. Null when off or when queuing failed (logged, ids only). */
  queueInRelease(
    tx: Prisma.TransactionClient,
    input: {
      termId: string;
      trigger: FollowupTrigger;
      actorUserId: string;
      auditMetadata?: Record<string, string | number | null>;
    },
  ): Promise<QueueFollowupResult | null> {
    return queueFollowupSafely(
      tx,
      { ...input, enabled: this.enabled },
      {
        error: (message, meta) => this.logger.error({ msg: message, ...meta }),
      },
    );
  }

  /**
   * After commit. A failure is logged (counts only) and left to the worker's sweep, which
   * re-enqueues PENDING posts without a job: it never fails the release.
   */
  async enqueueAfterCommit(results: readonly (QueueFollowupResult | null)[]): Promise<void> {
    const queue = this.queue;
    if (!queue) return;
    let failed = 0;
    for (const id of results.flatMap((r) => r?.postIds ?? [])) {
      try {
        await queue.add(FOLLOWUP_SEND_JOB, { postId: id }, followupJobOptions(id));
      } catch {
        failed++;
      }
    }
    if (failed > 0) {
      this.logger.warn(`${failed} Follow-up post(s) not enqueued; the worker sweep will retry`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue?.close();
    await this.connection?.quit().catch(() => this.connection?.disconnect());
  }
}
