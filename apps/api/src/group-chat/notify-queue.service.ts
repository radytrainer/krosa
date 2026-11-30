import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  NOTIFY_QUEUE,
  NOTIFY_SEND_JOB,
  QUEUE_PREFIX,
  notifyJobOptions,
  type NotifySendJobData,
} from '@ssrs/shared';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { API_ENV, type ApiEnv } from '../config/env.js';

/**
 * Producer side of the notify queue (separate from sync). The API never talks to Telegram: the
 * worker sends. The row in `chat_notifications` is the authority; the job only carries its id.
 */
@Injectable()
export class NotifyQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(NotifyQueueService.name);
  private readonly connection: Redis;
  private readonly queue: Queue<NotifySendJobData, string, string>;

  constructor(@Inject(API_ENV) env: ApiEnv) {
    this.connection = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
      connectionName: 'ssrs-api-notify',
    });
    this.connection.on('error', () => undefined); // surfaced through enqueue failures
    this.queue = new Queue(NOTIFY_QUEUE, { connection: this.connection, prefix: QUEUE_PREFIX });
  }

  async enqueue(notificationId: string): Promise<void> {
    await this.queue.add(NOTIFY_SEND_JOB, { notificationId }, notifyJobOptions(notificationId));
  }

  /**
   * Enqueues after commit. A failure is logged (ids only) and left to the worker's sweep, which
   * re-enqueues PENDING rows without a job: it never fails the request that created the row.
   */
  async enqueueQuietly(notificationIds: readonly string[]): Promise<void> {
    for (const id of notificationIds) {
      try {
        await this.enqueue(id);
      } catch (error) {
        this.logger.warn(
          `notice ${id} not enqueued (${(error as Error).name}); the worker sweep will retry`,
        );
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
    await this.connection.quit().catch(() => this.connection.disconnect());
  }
}
