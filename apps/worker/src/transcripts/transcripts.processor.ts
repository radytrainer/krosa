import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  QUEUE_PREFIX,
  TRANSCRIPT_EXPIRY_SWEEP_MS,
  TRANSCRIPT_EXPORT_JOB,
  TRANSCRIPT_QUEUE,
  transcriptJobOptions,
  type TranscriptExportJobData,
} from '@ssrs/shared';
import {
  expireTranscriptExports,
  runGenerationExport,
  sweepTranscriptExports,
  TRANSCRIPT_LEASE_MS,
  type ExportDb,
  type ExportOutcome,
  type PdfConverter,
} from '@ssrs/transcript';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { WORKER_ENV, type WorkerEnv } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';

export const PDF_CONVERTER = Symbol('PDF_CONVERTER');

/** A RUNNING export whose heartbeat is older than this lost its worker (fails as INTERRUPTED). */
export { TRANSCRIPT_LEASE_MS };

const LIVE_STATES = new Set(['waiting', 'delayed', 'active', 'prioritized', 'waiting-children']);

/**
 * Generation transcript exports (docs/plan-transcript-export.md §7). The `transcript_exports` row
 * is the record (pattern of notify.processor.ts): the job carries its id only, `concurrency: 1`
 * (one LibreOffice at a time), a sweep every 10 minutes expires ZIPs past their hour, fails
 * orphaned RUNNING rows and re-enqueues QUEUED rows whose job was lost. Logs: ids and counts.
 */
@Injectable()
export class TranscriptsProcessor implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(TranscriptsProcessor.name);
  private worker: Worker<TranscriptExportJobData> | undefined;
  private queue: Queue<TranscriptExportJobData> | undefined;
  private connection: Redis | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(WORKER_ENV) private readonly env: WorkerEnv,
    @Inject(PDF_CONVERTER) private readonly converter: PdfConverter,
    private readonly prisma: PrismaService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const connection = new Redis(this.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      connectionName: 'ssrs-worker-transcripts',
    });
    this.connection = connection;
    this.queue = new Queue<TranscriptExportJobData>(TRANSCRIPT_QUEUE, {
      connection,
      prefix: QUEUE_PREFIX,
    });
    await this.sweep().catch((err: unknown) =>
      this.logger.warn(`Transcript sweep failed: ${errName(err)}`),
    );
    this.worker = new Worker<TranscriptExportJobData>(
      TRANSCRIPT_QUEUE,
      (job) => this.process(job),
      {
        connection,
        prefix: QUEUE_PREFIX,
        concurrency: 1,
      },
    );
    this.worker.on('error', (err) => this.logger.error(`Transcripts queue error: ${errName(err)}`));
    this.logger.log(`Consuming queue "${TRANSCRIPT_QUEUE}"`);
    this.sweepTimer = setInterval(() => {
      this.sweep().catch((err: unknown) =>
        this.logger.warn(`Transcript sweep failed: ${errName(err)}`),
      );
    }, TRANSCRIPT_EXPIRY_SWEEP_MS);
    this.sweepTimer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.sweepTimer);
    await this.worker?.close();
    await this.queue?.close();
    await this.connection?.quit().catch(() => this.connection?.disconnect());
  }

  async process(job: Job<TranscriptExportJobData>): Promise<ExportOutcome['status']> {
    const outcome = await runGenerationExport(
      this.prisma.client as unknown as ExportDb,
      job.data.exportId,
      this.converter,
      { info: (m) => this.logger.log(m), warn: (m) => this.logger.warn(m) },
    );
    return outcome.status;
  }

  /** Expires old ZIPs, fails interrupted runs, re-enqueues QUEUED rows without a live job. */
  async sweep(
    now = new Date(),
  ): Promise<{ expired: number; interrupted: number; requeued: number }> {
    const db = this.prisma.client;
    const expired = await expireTranscriptExports(db, now);
    const { interrupted, queued } = await sweepTranscriptExports(db, TRANSCRIPT_LEASE_MS, now);
    let requeued = 0;
    for (const id of queued) {
      const existing = await this.queue?.getJob(id);
      const state = existing ? await existing.getState() : null;
      if (state && LIVE_STATES.has(state)) continue;
      if (existing) await existing.remove().catch(() => undefined);
      await this.queue?.add(TRANSCRIPT_EXPORT_JOB, { exportId: id }, transcriptJobOptions(id));
      requeued++;
    }
    if (expired || interrupted || requeued) {
      this.logger.log(
        `Transcript sweep: ${expired} expired, ${interrupted} interrupted, ${requeued} re-enqueued`,
      );
    }
    return { expired, interrupted, requeued };
  }
}

function errName(err: unknown): string {
  return err instanceof Error ? err.name : 'Error';
}
