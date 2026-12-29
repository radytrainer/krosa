import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  FOLLOWUP_ENQUEUE_TIMEOUT_MS,
  FOLLOWUP_QUEUE,
  QUEUE_PREFIX,
  followupReleaseJob,
  withTimeout,
  type FollowupReleaseInput,
  type FollowupReleaseJobData,
} from '@ssrs/shared';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { AuditService } from '../audit/audit.service.js';
import { API_ENV, type ApiEnv } from '../config/env.js';

/**
 * Follow-up Part B producer. After a release commits (never inside its transaction), the term
 * button and the Sync Center call `enqueueRelease`: one `followup.release` job per released term,
 * on every release action. Nothing is stored in the database. When the feature is off nothing
 * happens and no Redis connection is opened. A failure is logged (ids only) and audited as
 * `followup.release.not_queued`; it never fails the release.
 */
@Injectable()
export class FollowupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FollowupService.name);
  private connection: Redis | undefined;
  private queue: Queue<FollowupReleaseJobData, string, string> | undefined;
  readonly enabled: boolean;

  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    private readonly audit: AuditService,
  ) {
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

  /** After commit, once per released term. Never throws. */
  async enqueueRelease(
    input: FollowupReleaseInput & {
      actorUserId: string | null;
      auditMetadata?: Record<string, string | number | null>;
    },
  ): Promise<void> {
    const queue = this.queue;
    if (!this.enabled || !queue) return;
    try {
      const job = followupReleaseJob(input, randomUUID());
      // A Redis that hangs must not hold the admin's answer: after 3 s it counts as not queued.
      await withTimeout(queue.add(job.name, job.data, job.opts), FOLLOWUP_ENQUEUE_TIMEOUT_MS);
    } catch (err) {
      this.logger.error({
        msg: 'Follow-up release job not queued',
        termId: input.termId,
        trigger: input.trigger,
        error: err instanceof Error ? err.name : 'unknown',
      });
      // AuditService never throws.
      await this.audit.record({
        action: 'followup.release.not_queued',
        actorUserId: input.actorUserId,
        entityType: 'term',
        entityId: input.termId,
        metadata: { ...input.auditMetadata, termId: input.termId, trigger: input.trigger },
      });
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue?.close();
    await this.connection?.quit().catch(() => this.connection?.disconnect());
  }
}
