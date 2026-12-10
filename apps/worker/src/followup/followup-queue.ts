import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import {
  FOLLOWUP_QUEUE,
  FOLLOWUP_SEND_JOB,
  QUEUE_PREFIX,
  followupJobOptions,
  type FollowupSendJobData,
} from '@ssrs/shared';
import type { SyncDeps } from '@ssrs/sync';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { WORKER_ENV, type WorkerEnv } from '../config/env.js';

/**
 * The worker's side of the `followup` queue: "release after sync" (engine) enqueues the posts it
 * queued, and the processor schedules retries and sweeps. No connection when the feature is off.
 */
@Injectable()
export class FollowupQueue implements OnApplicationShutdown {
  readonly enabled: boolean;
  readonly queue: Queue<FollowupSendJobData> | undefined;
  private readonly connection: Redis | undefined;

  constructor(@Inject(WORKER_ENV) env: WorkerEnv) {
    this.enabled = env.followup.enabled;
    if (!this.enabled) return;
    this.connection = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      connectionName: 'ssrs-worker-followup-queue',
    });
    this.connection.on('error', () => undefined); // surfaced through enqueue failures
    this.queue = new Queue<FollowupSendJobData>(FOLLOWUP_QUEUE, {
      connection: this.connection,
      prefix: QUEUE_PREFIX,
    });
  }

  async enqueue(postIds: readonly string[], delayMs = 0): Promise<void> {
    if (!this.queue) return;
    for (const postId of postIds) {
      await this.queue.add(FOLLOWUP_SEND_JOB, { postId }, followupJobOptions(postId, delayMs));
    }
  }

  /** What the sync engine needs for "release after sync". */
  get syncDeps(): SyncDeps['followup'] {
    return { enabled: this.enabled, enqueue: (ids) => this.enqueue(ids) };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queue?.close();
    await this.connection?.quit().catch(() => this.connection?.disconnect());
  }
}
