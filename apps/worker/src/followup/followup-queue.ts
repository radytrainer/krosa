import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import {
  FOLLOWUP_QUEUE,
  FOLLOWUP_SEND_JOB,
  QUEUE_PREFIX,
  followupReleaseJob,
  followupSendJobOptions,
  type FollowupReleaseInput,
  type FollowupReleaseJobData,
  type FollowupSendJobData,
} from '@ssrs/shared';
import type { SyncDeps } from '@ssrs/sync';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { WORKER_ENV, type WorkerEnv } from '../config/env.js';

export type FollowupJobData = FollowupReleaseJobData | FollowupSendJobData;

/**
 * The worker's side of the `followup` queue: "release after sync" (engine) adds a release job
 * after commit, and the release job fans out one send job per failing student. No connection
 * when the feature is off.
 */
@Injectable()
export class FollowupQueue implements OnApplicationShutdown {
  readonly enabled: boolean;
  readonly queue: Queue<FollowupJobData> | undefined;
  private readonly connection: Redis | undefined;

  constructor(@Inject(WORKER_ENV) env: WorkerEnv) {
    this.enabled = env.followup.enabled;
    if (!this.enabled) return;
    this.connection = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
      connectionName: 'ssrs-worker-followup-queue',
    });
    this.connection.on('error', () => undefined); // surfaced through enqueue failures
    this.queue = new Queue<FollowupJobData>(FOLLOWUP_QUEUE, {
      connection: this.connection,
      prefix: QUEUE_PREFIX,
    });
  }

  /** One `followup.release` job with a new release key; returns the key (null when off). */
  async enqueueRelease(input: FollowupReleaseInput): Promise<string | null> {
    if (!this.queue) return null;
    const job = followupReleaseJob(input, randomUUID());
    await this.queue.add(job.name, job.data, job.opts);
    return job.data.releaseKey;
  }

  /** The send jobs of a release; the job id (idempotency key) makes a repeat a no-op. */
  async enqueueSends(sends: readonly FollowupSendJobData[]): Promise<void> {
    if (!this.queue || sends.length === 0) return;
    await this.queue.addBulk(
      sends.map((data) => ({
        name: FOLLOWUP_SEND_JOB,
        data,
        opts: followupSendJobOptions(data.releaseKey, data.studentCode),
      })),
    );
  }

  /** What the sync engine needs for "release after sync". */
  get syncDeps(): SyncDeps['followup'] {
    return {
      enabled: this.enabled,
      enqueueRelease: async (input) => {
        await this.enqueueRelease(input);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queue?.close();
    await this.connection?.quit().catch(() => this.connection?.disconnect());
  }
}
