import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { WorkerEnv } from '../config/env.js';
import type { PrismaService } from '../infra/prisma.service.js';
import { TRANSCRIPT_LEASE_MS, TranscriptsProcessor } from './transcripts.processor.js';

interface FakeJob {
  getState(): Promise<string>;
  remove(): Promise<void>;
}

/** The processor without Redis or a database: Prisma delegates are fakes. */
function setup() {
  const transcriptExport = {
    updateMany: vi
      .fn<(args: unknown) => Promise<{ count: number }>>()
      .mockResolvedValue({ count: 0 }),
    findMany: vi.fn<() => Promise<{ id: string }[]>>().mockResolvedValue([{ id: 'exp-queued' }]),
  };
  const prisma = { client: { transcriptExport } } as unknown as PrismaService;
  const converter = {
    available: vi.fn<() => Promise<boolean>>(),
    convert: vi.fn<(docx: Uint8Array) => Promise<Buffer>>(),
  };
  const processor = new TranscriptsProcessor({} as WorkerEnv, converter, prisma);
  const added: string[] = [];
  const queue = {
    getJob: vi.fn<(id: string) => Promise<FakeJob | undefined>>().mockResolvedValue(undefined),
    add: vi.fn<(name: string, data: { exportId: string }) => Promise<void>>((_name, data) => {
      added.push(data.exportId);
      return Promise.resolve();
    }),
  };
  (processor as unknown as { queue: typeof queue }).queue = queue;
  return { processor, transcriptExport, converter, queue, added };
}

describe('TranscriptsProcessor', () => {
  it('expires ZIPs past their hour, fails stale RUNNING rows and re-enqueues lost QUEUED jobs', async () => {
    const { processor, transcriptExport, added } = setup();
    transcriptExport.updateMany
      .mockResolvedValueOnce({ count: 2 }) // expired
      .mockResolvedValueOnce({ count: 1 }); // interrupted
    const now = new Date('2098-01-01T10:00:00Z');
    const result = await processor.sweep(now);
    expect(result).toEqual({ expired: 2, interrupted: 1, requeued: 1 });
    expect(transcriptExport.updateMany.mock.calls[0]![0]).toEqual({
      where: { status: 'SUCCEEDED', expiresAt: { lte: now } },
      data: { status: 'EXPIRED', zip: null },
    });
    expect(transcriptExport.updateMany.mock.calls[1]![0]).toMatchObject({
      where: {
        status: 'RUNNING',
        OR: [
          { heartbeatAt: { lt: new Date(now.getTime() - TRANSCRIPT_LEASE_MS) } },
          { heartbeatAt: null, startedAt: { lt: new Date(now.getTime() - TRANSCRIPT_LEASE_MS) } },
        ],
      },
      data: { status: 'FAILED', failureCode: 'INTERRUPTED' },
    });
    expect(added).toEqual(['exp-queued']);
  });

  it('does not re-enqueue a QUEUED row whose job is still live', async () => {
    const { processor, queue, added } = setup();
    queue.getJob.mockResolvedValue({
      getState: () => Promise.resolve('waiting'),
      remove: vi.fn<() => Promise<void>>(),
    });
    expect((await processor.sweep()).requeued).toBe(0);
    expect(added).toEqual([]);
  });

  it('skips a job whose row is no longer QUEUED (claimed elsewhere or done)', async () => {
    const { processor, converter } = setup();
    const job = { data: { exportId: 'exp-1' } } as Job<{ exportId: string }>;
    expect(await processor.process(job)).toBe('SKIPPED');
    expect(converter.available).not.toHaveBeenCalled();
  });
});
