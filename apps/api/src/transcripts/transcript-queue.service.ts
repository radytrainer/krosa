import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  QUEUE_PREFIX,
  TRANSCRIPT_EXPORT_JOB,
  TRANSCRIPT_QUEUE,
  transcriptJobOptions,
  type TranscriptExportJobData,
} from '@ssrs/shared';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { API_ENV, type ApiEnv } from '../config/env.js';

/**
 * Producer side of the transcripts queue. The `transcript_exports` row is the record; the job
 * carries only its id, and the worker's sweep re-enqueues QUEUED rows whose job was lost.
 */
@Injectable()
export class TranscriptQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(TranscriptQueueService.name);
  private readonly connection: Redis;
  private readonly queue: Queue<TranscriptExportJobData, string, string>;

  constructor(@Inject(API_ENV) env: ApiEnv) {
    this.connection = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
      connectionName: 'ssrs-api-transcripts',
    });
    this.connection.on('error', () => undefined); // surfaced through enqueue failures
    this.queue = new Queue(TRANSCRIPT_QUEUE, { connection: this.connection, prefix: QUEUE_PREFIX });
  }

  /** After commit; a failure is logged (id only) and left to the worker's sweep. */
  async enqueueQuietly(exportId: string): Promise<void> {
    try {
      await this.queue.add(TRANSCRIPT_EXPORT_JOB, { exportId }, transcriptJobOptions(exportId));
    } catch (error) {
      this.logger.warn(
        `transcript export ${exportId} not enqueued (${(error as Error).name}); the worker sweep will retry`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
    await this.connection.quit().catch(() => this.connection.disconnect());
  }
}
