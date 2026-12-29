import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Prisma } from '@ssrs/database';
import type { FileStorage, ScanResult } from '@ssrs/storage';
import { PrismaService } from '../infra/prisma.service.js';

/** The storage of follow-up photos and files; null when the feature is off. */
export const FILE_STORAGE = Symbol('FILE_STORAGE');

const INTERVAL_MS = 15_000;
/** An upload or a scan that has not ended by then never will. */
const GIVE_UP_MS = 60 * 60_000;
/** A storage that cannot be asked says nothing about the file: it gets longer. */
const GIVE_UP_ERRORS_MS = 24 * 60 * 60_000;
/** Files per step and run; the rest waits for the next run. */
const BATCH = 200;
/** One removal: the storage is called while the row is locked. */
const REMOVE_TX = { maxWait: 10_000, timeout: 120_000 } as const;

const STATUS_OF = { CLEAN: 'CLEAN', THREAT: 'BLOCKED', FAILED: 'FAILED' } as const;

/**
 * Follow-up photos and files after their upload (docs/plan-student-followup.md §7): takes the result
 * of the virus scan, and removes from storage what can never be opened again. The rows stay. Every
 * step can run twice, and one file's failure never stops the others. Logs: ids and counts.
 */
@Injectable()
export class FollowupFilesTask implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(FollowupFilesTask.name);
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage | null,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.storage) {
      this.logger.log('Follow-up files are off');
      return;
    }
    this.timer = setInterval(() => void this.run(), INTERVAL_MS);
    this.timer.unref();
  }

  /** Nest ends this before PrismaService, which it depends on: the connection is still there. */
  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    // What is left waits for the next start; only the file at hand is finished.
    this.stopping = true;
    await this.running;
  }

  /** One run at a time: a call during a run waits for that run. Never rejects. */
  run(): Promise<void> {
    const { storage } = this;
    if (!storage) return Promise.resolve();
    this.running ??= this.steps(storage).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async steps(storage: FileStorage): Promise<void> {
    await this.attempt('scan results', () => this.takeScanResults(storage));
    await this.attempt('unfinished uploads', () => this.giveUpUploads());
    await this.attempt('removals', () => this.purge(storage));
    await this.attempt('queued removals', () => this.emptyQueue(storage));
  }

  private async takeScanResults(storage: FileStorage): Promise<void> {
    const files = await this.prisma.client.followupAttachment.findMany({
      // A deleted file needs no result, and its bytes may be gone.
      where: { status: 'SCANNING', deletedAt: null },
      select: { id: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    });
    await this.each(files, 'scan result', async ({ id, createdAt }) => {
      const age = Date.now() - createdAt.getTime();
      let result: ScanResult;
      try {
        result = await storage.scanResult(id);
      } catch (err) {
        // Not an answer about the file: the storage may be back in a minute.
        if (age >= GIVE_UP_ERRORS_MS) await this.setResult(id, 'FAILED', null);
        throw err;
      }
      if (result !== 'PENDING') await this.setResult(id, STATUS_OF[result], new Date());
      else if (age >= GIVE_UP_MS) await this.setResult(id, 'FAILED', null);
    });
  }

  private async setResult(
    id: string,
    status: 'CLEAN' | 'BLOCKED' | 'FAILED',
    scannedAt: Date | null,
  ): Promise<void> {
    const { count } = await this.prisma.client.followupAttachment.updateMany({
      where: { id, status: 'SCANNING' },
      data: { status, scannedAt },
    });
    if (count > 0 && status !== 'CLEAN') this.logger.warn(`Follow-up file ${id}: ${status}`);
  }

  private async giveUpUploads(): Promise<void> {
    const { count } = await this.prisma.client.followupAttachment.updateMany({
      where: { status: 'UPLOADING', createdAt: { lt: new Date(Date.now() - GIVE_UP_MS) } },
      data: { status: 'FAILED' },
    });
    if (count > 0) this.logger.warn(`${count} unfinished follow-up uploads marked as failed`);
  }

  /** Deleted, blocked and failed files. One whose removal fails is tried again on the next run. */
  private async purge(storage: FileStorage): Promise<void> {
    const removable: Prisma.FollowupAttachmentWhereInput = {
      purgedAt: null,
      OR: [{ status: { in: ['BLOCKED', 'FAILED'] } }, { deletedAt: { not: null } }],
    };
    const files = await this.prisma.client.followupAttachment.findMany({
      where: removable,
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    });
    await this.each(files, 'removal', ({ id }) =>
      this.prisma.client.$transaction(async (tx) => {
        // The row may be gone with its generation: look again once the row is ours.
        await tx.$queryRaw`SELECT id FROM followup_attachments WHERE id = ${id}::uuid FOR UPDATE`;
        if ((await tx.followupAttachment.count({ where: { id, ...removable } })) === 0) return;
        await storage.delete(id);
        await tx.followupAttachment.update({ where: { id }, data: { purgedAt: new Date() } });
      }, REMOVE_TX),
    );
  }

  /** Files without a row: a deleted generation, or an upload that did not end. Some are for later. */
  private async emptyQueue(storage: FileStorage): Promise<void> {
    const queued = await this.prisma.client.$queryRaw<{ id: string }[]>`
      SELECT attachment_id AS id FROM followup_file_deletions
       WHERE queued_at <= now() ORDER BY queued_at LIMIT ${BATCH}`;
    await this.each(queued, 'removal', ({ id }) =>
      this.prisma.client.$transaction(async (tx) => {
        // Locked: an upload that ends right now queues the id again after this.
        const mine = await tx.$queryRaw<unknown[]>`
            SELECT attachment_id FROM followup_file_deletions
             WHERE attachment_id = ${id}::uuid AND queued_at <= now() FOR UPDATE`;
        // A replacement photo may have been taken into use meanwhile.
        if (mine.length === 0) return;
        await storage.delete(id);
        await tx.followupFileDeletion.deleteMany({ where: { attachmentId: id } });
      }, REMOVE_TX),
    );
  }

  /** One file after another, until the worker stops. */
  private async each<T extends { id: string }>(
    files: T[],
    what: string,
    step: (file: T) => Promise<void>,
  ): Promise<void> {
    for (const file of files) await this.attempt(`${what} of ${file.id}`, () => step(file));
  }

  private async attempt(what: string, step: () => Promise<void>): Promise<void> {
    if (this.stopping) return;
    try {
      await step();
    } catch (err) {
      this.logger.warn(
        `Follow-up files, ${what} failed: ${err instanceof Error ? err.name : 'Error'}`,
      );
    }
  }
}
