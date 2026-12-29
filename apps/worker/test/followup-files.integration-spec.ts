import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import type { FollowupAttachmentStatus, PrismaClient } from '@ssrs/database';
import { assertTestAppDatabaseUrl, truncateAllTables } from '@ssrs/database/testing';
import { loadRootEnv } from '@ssrs/shared/node';
import type { FileStorage, ScanResult } from '@ssrs/storage';
import { loadWorkerEnv } from '../src/config/env.js';
import { FILE_STORAGE, FollowupFilesTask } from '../src/followup-files/followup-files.task.js';
import { PrismaService } from '../src/infra/prisma.service.js';
import { WorkerModule } from '../src/worker.module.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The task from the real module, without starting the module: every run is asked for here. */
function build(files: Record<string, string>): Promise<TestingModule> {
  loadRootEnv();
  const env = loadWorkerEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: assertTestAppDatabaseUrl(),
    REDIS_URL: process.env['TEST_REDIS_URL'],
    TELEGRAM_BOT_TOKEN: undefined,
    TELEGRAM_BOT_USERNAME: undefined,
    FOLLOWUP_POSTS_ENABLED: undefined,
    ...files,
  });
  return Test.createTestingModule({ imports: [WorkerModule.forRoot(env)] }).compile();
}

describe('Follow-up files task (integration)', () => {
  let dir: string;
  let module: TestingModule;
  let task: FollowupFilesTask;
  let storage: FileStorage;
  let prisma: PrismaClient;
  let staffId: string;
  let cardId: string;

  const add = async (
    status: FollowupAttachmentStatus,
    { ageMinutes = 0, deletedDaysAgo }: { ageMinutes?: number; deletedDaysAgo?: number } = {},
  ) => {
    const { id } = await prisma.followupAttachment.create({
      data: {
        cardId,
        kind: 'FILE',
        status,
        fileName: 'invented.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1,
        uploadedBy: staffId,
        createdAt: new Date(Date.now() - ageMinutes * MINUTE),
        ...(deletedDaysAgo === undefined
          ? {}
          : { deletedAt: new Date(Date.now() - deletedDaysAgo * DAY), deletedBy: staffId }),
      },
    });
    await storage.put(id, Buffer.from('x'), 'application/pdf');
    return id;
  };
  const row = async (id: string) => {
    const f = await prisma.followupAttachment.findUniqueOrThrow({ where: { id } });
    return {
      status: f.status,
      scanned: f.scannedAt !== null,
      purged: f.purgedAt !== null,
      stored: existsSync(join(dir, 'followup', id)),
    };
  };
  /** The scan results by file; an Error is thrown. */
  const scans = (results: Record<string, ScanResult | Error>) =>
    vi.spyOn(storage, 'scanResult').mockImplementation((id) => {
      const result = results[id] ?? 'PENDING';
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ssrs-worker-files-'));
    module = await build({ FOLLOWUP_FILES_STORAGE: 'local', FOLLOWUP_FILES_DIR: dir });
    task = module.get(FollowupFilesTask);
    storage = module.get<FileStorage>(FILE_STORAGE);
    prisma = module.get(PrismaService).client;
  });
  afterAll(async () => {
    await module.close();
    await rm(dir, { recursive: true, force: true });
  });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    await truncateAllTables(prisma);
    staffId = (
      await prisma.user.create({ data: { username: 'staff', role: 'STAFF', passwordHash: 'x' } })
    ).id;
    const user = await prisma.user.create({
      data: { username: 'test2099-001', role: 'STUDENT', passwordHash: 'x' },
    });
    const generation = await prisma.generation.create({
      data: { code: 'GEN2099', name: 'Generation 2099', startDate: new Date('2099-01-05') },
    });
    const student = await prisma.student.create({
      data: {
        studentCode: 'TEST2099-001',
        userId: user.id,
        generationId: generation.id,
        fullName: 'TEST STUDENT ONE',
      },
    });
    cardId = (
      await prisma.followupCard.create({
        data: { studentId: student.id, reason: 'Invented reason', createdBy: staffId },
      })
    ).id;
  });

  it('takes each scan result; fails without one after an hour, or a day of storage errors', async () => {
    const ids = {
      clean: await add('SCANNING'),
      threat: await add('SCANNING'),
      failed: await add('SCANNING'),
      pending: await add('SCANNING', { ageMinutes: 59 }),
      late: await add('SCANNING', { ageMinutes: 61 }),
      broken: await add('SCANNING'),
      brokenLate: await add('SCANNING', { ageMinutes: 23 * 60 }),
      brokenDay: await add('SCANNING', { ageMinutes: 24 * 60 + 1 }),
      deleted: await add('SCANNING', { deletedDaysAgo: 1 }),
    };
    const spy = scans({
      [ids.clean]: 'CLEAN',
      [ids.threat]: 'THREAT',
      [ids.failed]: 'FAILED',
      [ids.broken]: new Error('storage down'),
      [ids.brokenLate]: new Error('storage down'),
      [ids.brokenDay]: new Error('storage down'),
      [ids.deleted]: 'CLEAN',
    });
    await task.run();
    // The bytes of a deleted file may be gone: its scan is not asked for.
    expect(spy).not.toHaveBeenCalledWith(ids.deleted);
    const kept = { purged: false, stored: true };
    const gone = { purged: true, stored: false };
    expect({
      clean: await row(ids.clean),
      threat: await row(ids.threat),
      failed: await row(ids.failed),
      pending: await row(ids.pending),
      late: await row(ids.late),
      broken: await row(ids.broken),
      brokenLate: await row(ids.brokenLate),
      brokenDay: await row(ids.brokenDay),
      deleted: await row(ids.deleted),
    }).toEqual({
      clean: { status: 'CLEAN', scanned: true, ...kept },
      threat: { status: 'BLOCKED', scanned: true, ...gone },
      failed: { status: 'FAILED', scanned: true, ...gone },
      pending: { status: 'SCANNING', scanned: false, ...kept },
      late: { status: 'FAILED', scanned: false, ...gone },
      broken: { status: 'SCANNING', scanned: false, ...kept },
      brokenLate: { status: 'SCANNING', scanned: false, ...kept },
      brokenDay: { status: 'FAILED', scanned: false, ...gone },
      deleted: { status: 'SCANNING', scanned: false, ...gone },
    });
  });

  it('gives up uploads after an hour', async () => {
    const [recent, old] = [
      await add('UPLOADING', { ageMinutes: 59 }),
      await add('UPLOADING', { ageMinutes: 61 }),
    ];
    await task.run();
    expect(await row(recent)).toMatchObject({ status: 'UPLOADING', stored: true });
    expect(await row(old)).toMatchObject({ status: 'FAILED', purged: true, stored: false });
  });

  it('removes a deleted file on the next run, tries a failed removal again, keeps the others', async () => {
    const [deleted, longAgo, stuck] = [
      await add('CLEAN', { deletedDaysAgo: 0 }),
      await add('CLEAN', { deletedDaysAgo: 29 }),
      await add('CLEAN', { deletedDaysAgo: 0 }),
    ];
    const current = await add('CLEAN', { ageMinutes: 60 * 24 * 60 });
    const remove = storage.delete.bind(storage);
    const spy = vi
      .spyOn(storage, 'delete')
      .mockImplementation((id) =>
        id === stuck ? Promise.reject(new Error('storage down')) : remove(id),
      );
    await task.run();
    for (const id of [deleted, longAgo]) {
      expect(await row(id)).toMatchObject({ status: 'CLEAN', purged: true, stored: false });
    }
    expect(await row(stuck)).toMatchObject({ purged: false, stored: true });
    spy.mockRestore();
    await task.run();
    expect(await row(stuck)).toMatchObject({ purged: true, stored: false });
    expect(await row(current)).toMatchObject({ status: 'CLEAN', purged: false, stored: true });
  });

  it('empties the queue of a deleted generation; a failed one stays', async () => {
    const [stored, never, stuck] = [randomUUID(), randomUUID(), randomUUID()];
    await storage.put(stored, Buffer.from('x'), 'application/pdf');
    await prisma.followupFileDeletion.createMany({
      data: [stuck, stored, never].map((attachmentId) => ({ attachmentId })),
    });
    const remove = storage.delete.bind(storage);
    vi.spyOn(storage, 'delete').mockImplementation((id) =>
      id === stuck ? Promise.reject(new Error('storage down')) : remove(id),
    );
    await task.run();
    expect(existsSync(join(dir, 'followup', stored))).toBe(false);
    expect((await prisma.followupFileDeletion.findMany()).map((d) => d.attachmentId)).toEqual([
      stuck,
    ]);
  });

  it('leaves a queued file until its time', async () => {
    const id = randomUUID();
    await storage.put(id, Buffer.from('x'), 'image/jpeg');
    const later = new Date(Date.now() + 30 * MINUTE);
    await prisma.followupFileDeletion.create({ data: { attachmentId: id, queuedAt: later } });
    await task.run();
    expect(existsSync(join(dir, 'followup', id))).toBe(true);
    await prisma.followupFileDeletion.update({
      where: { attachmentId: id },
      data: { queuedAt: new Date(Date.now() - MINUTE) },
    });
    await task.run();
    expect(existsSync(join(dir, 'followup', id))).toBe(false);
    expect(await prisma.followupFileDeletion.count()).toBe(0);
  });

  it('runs once at a time', async () => {
    await add('SCANNING');
    const spy = scans({});
    await Promise.all([task.run(), task.run(), task.run()]);
    expect(spy).toHaveBeenCalledTimes(1);
    await task.run();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('stops after the file at hand when the worker stops', async () => {
    const ids = [await add('SCANNING'), await add('SCANNING')];
    const failed = await add('FAILED');
    const stopping = await build({ FOLLOWUP_FILES_STORAGE: 'local', FOLLOWUP_FILES_DIR: dir });
    const own = stopping.get(FollowupFilesTask);
    let stopped: Promise<void> | undefined;
    const spy = vi
      .spyOn(stopping.get<FileStorage>(FILE_STORAGE), 'scanResult')
      .mockImplementation(() => {
        stopped = own.onApplicationShutdown();
        return Promise.resolve('CLEAN');
      });
    try {
      await own.run();
      await stopped;
      expect(spy).toHaveBeenCalledTimes(1);
      const states = await Promise.all(ids.map(row));
      expect(states.map((r) => r.status).toSorted()).toEqual(['CLEAN', 'SCANNING']);
      expect(await row(failed)).toMatchObject({ purged: false, stored: true });
    } finally {
      await stopping.close();
    }
  });

  it('does nothing when files are off', async () => {
    const id = await add('UPLOADING', { ageMinutes: 61 });
    const off = await build({ FOLLOWUP_FILES_STORAGE: '' });
    try {
      expect(off.get(FILE_STORAGE)).toBeNull();
      await off.get(FollowupFilesTask).run();
    } finally {
      await off.close();
    }
    expect(await row(id)).toMatchObject({ status: 'UPLOADING', stored: true });
  });
});
