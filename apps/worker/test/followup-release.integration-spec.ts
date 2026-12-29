import 'reflect-metadata';
import type { LoggerService } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Prisma, PrismaClient } from '@ssrs/database';
import {
  assertTestAppDatabaseUrl,
  createOwnerTestClient,
  truncateAllTables,
} from '@ssrs/database/testing';
import { loadRootEnv } from '@ssrs/shared/node';
import { setTermVisibility } from '@ssrs/sync';
import { buildFollowupFixture, type FollowupFixture } from '@ssrs/sync/testing';
import { loadWorkerEnv } from '../src/config/env.js';
import {
  FollowupReleaseTask,
  MAX_ATTEMPTS,
} from '../src/followup-release/followup-release.task.js';
import { PrismaService } from '../src/infra/prisma.service.js';
import { WorkerModule } from '../src/worker.module.js';

const logLines: string[] = [];
const keep = (...args: unknown[]) => void logLines.push(JSON.stringify(args));
const captureLogger: LoggerService = { log: keep, error: keep, warn: keep, fatal: keep };

/** The task from the real module, never started: nothing connects to Redis; no posts, no file storage. */
async function build(): Promise<TestingModule> {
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
    FOLLOWUP_FILES_STORAGE: '',
  });
  const m = await Test.createTestingModule({ imports: [WorkerModule.forRoot(env)] }).compile();
  m.useLogger(captureLogger);
  return m;
}

/** Student 0 fails subjects 1 and 3, students 1 and 2 fail subject 2, student 3 passes. */
const fails = (i: number, j: number) => (i === 0 ? j !== 1 : i < 3 && j === 1);

const waitForBlocked = (tx: Prisma.TransactionClient) =>
  expect
    .poll(
      async () =>
        (
          await tx.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`
        )[0]!.n,
      { timeout: 4_000 },
    )
    .toBeGreaterThan(0);

describe('Follow-up after a release (integration)', () => {
  let module: TestingModule;
  let task: FollowupReleaseTask;
  let prisma: PrismaClient;
  let fx: FollowupFixture;

  const setVisible = (visible = true) =>
    prisma.$transaction((tx) => setTermVisibility(tx, fx.termId, visible));
  const releaseAndRun = async () => {
    await setVisible();
    await task.run();
  };
  const runs = () => prisma.followupReleaseRun.findMany({ orderBy: { createdAt: 'asc' } });
  const cardOf = (i: number) =>
    prisma.followupCard.findUnique({
      where: { studentId: fx.studentIds[i]! },
      include: {
        comments: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
      },
    });
  const bodies = async (i: number) => (await cardOf(i))?.comments.map((c) => c.body) ?? [];
  const totals = async () => [
    await prisma.followupCard.count(),
    await prisma.followupComment.count(),
    await prisma.followupCardEvent.count(),
    await prisma.auditLog.count({ where: { action: { startsWith: 'followup.' } } }),
  ];
  const setMark = (i: number, j: number, mark: number) =>
    prisma.assessmentScore.updateMany({
      where: { offeringId: fx.offeringIds[j]!, enrollment: { studentId: fx.studentIds[i]! } },
      data: { mark },
    });
  const personsCard = (i: number, status: 'OPEN' | 'MOVED_OUT' = 'OPEN') =>
    prisma.followupCard.create({
      data: {
        studentId: fx.studentIds[i]!,
        reason: 'Invented reason',
        status,
        createdBy: fx.adminId,
        events: { create: { type: 'ADDED', actorId: fx.adminId } },
        comments: { create: { authorId: fx.adminId, body: 'Invented comment' } },
      },
    });
  /** Student 1's card cannot be written until the trigger is dropped. */
  const breakStudent = async (work: () => Promise<void>) => {
    const owner = createOwnerTestClient();
    try {
      await owner.$executeRawUnsafe(`
        CREATE FUNCTION test_refuse_card() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          IF NEW.student_id = '${fx.studentIds[1]!}' THEN RAISE EXCEPTION 'Learner secret'; END IF;
          RETURN NEW; END $$`);
      await owner.$executeRawUnsafe(`
        CREATE TRIGGER test_refuse_card BEFORE INSERT ON followup_cards
          FOR EACH ROW EXECUTE FUNCTION test_refuse_card()`);
      await work();
    } finally {
      await owner.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_refuse_card() CASCADE');
      await owner.$disconnect();
    }
  };

  beforeAll(async () => {
    module = await build();
    prisma = module.get(PrismaService).client;
  });
  afterAll(() => module.close());
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    logLines.length = 0;
    // A new one each time: its waiting times are in memory.
    task = new FollowupReleaseTask(module.get(PrismaService));
    await truncateAllTables(prisma);
    fx = await buildFollowupFixture(prisma, { students: 4, subjects: 3, fails });
  });

  it('adds every failing student with a reason, a comment and System audit entries', async () => {
    await setVisible();
    expect(await runs()).toMatchObject([{ termId: fx.termId, status: 'PENDING', attempts: 0 }]);
    expect(await prisma.followupCard.count()).toBe(0);
    await task.run();

    expect(await runs()).toMatchObject([{ status: 'DONE', finishedAt: expect.any(Date) }]);
    const card = (await cardOf(0))!;
    expect(card).toMatchObject({
      status: 'OPEN',
      createdBy: null,
      reason: 'Failed 2 subjects in Term 1',
      events: [{ type: 'ADDED', actorId: null }],
      comments: [
        {
          authorId: null,
          releaseRunId: (await runs())[0]!.id,
          body: '- Subject 1: 36.00\n- Subject 3: 36.00',
        },
      ],
    });
    expect((await cardOf(1))!.reason).toBe('Failed 1 subject in Term 1');
    expect(await cardOf(3)).toBeNull();
    const audits = await prisma.auditLog.findMany({
      where: { metadata: { path: ['cardId'], equals: card.id } },
      orderBy: { id: 'asc' },
    });
    const metadata = { studentId: card.studentId, generationId: fx.generationId, cardId: card.id };
    expect(
      audits.map((a) => [a.action, a.actorType, a.actorUserId, a.entityId, a.metadata]),
    ).toEqual([
      ['followup.card.created', 'SYSTEM', null, card.id, metadata],
      ['followup.comment.created', 'SYSTEM', null, card.comments[0]!.id, metadata],
    ]);
    const said = JSON.stringify(await prisma.auditLog.findMany()) + logLines.join('');
    expect(said).not.toMatch(/Learner|Subject|36\.00|Failed \d/);
  });

  it('only a release leaves a run, also of a visible term; hiding leaves none', async () => {
    await setVisible(false);
    expect(await runs()).toEqual([]);
    await setVisible();
    await setVisible();
    await setVisible(false);
    expect(await runs()).toHaveLength(2);
  });

  it('writes nothing for a term hidden again, and nothing without a grade scale', async () => {
    await setVisible();
    await setVisible(false);
    await task.run();
    expect(await runs()).toMatchObject([{ status: 'DONE' }]);
    await prisma.gradeScale.updateMany({ data: { confirmed: false } });
    expect(logLines.join('')).not.toContain('noGradeScale');
    await releaseAndRun();
    expect((await runs()).map((r) => r.status)).toEqual(['DONE', 'DONE']);
    expect(await totals()).toEqual([0, 0, 0, 0]);
    expect(logLines.filter((l) => l.includes('noGradeScale'))).toHaveLength(1);

    await prisma.gradeScale.updateMany({ data: { confirmed: true } });
    await releaseAndRun();
    expect(await prisma.followupCard.count()).toBe(3);
  });

  it('the same again changes nothing, also after a person wrote or moved the card out', async () => {
    await releaseAndRun();
    const card = (await cardOf(0))!;
    await prisma.followupComment.create({
      data: { cardId: card.id, authorId: fx.adminId, body: 'Invented comment' },
    });
    await prisma.followupCard.update({ where: { id: card.id }, data: { status: 'MOVED_OUT' } });
    const before = await totals();
    await releaseAndRun();
    expect((await runs()).map((r) => r.status)).toEqual(['DONE', 'DONE']);
    expect(await totals()).toEqual(before);
    expect((await cardOf(0))!.status).toBe('MOVED_OUT');
  });

  it('other scores: a comment, and a moved-out card comes back', async () => {
    await releaseAndRun();
    await prisma.followupCard.updateMany({
      where: { studentId: fx.studentIds[0]! },
      data: { status: 'MOVED_OUT' },
    });
    await setMark(0, 0, 20);
    await setMark(1, 1, 20);
    await setMark(2, 1, 90);
    await releaseAndRun();

    const back = (await cardOf(0))!;
    expect(back).toMatchObject({ status: 'OPEN', reason: 'Failed 2 subjects in Term 1' });
    expect(back.events.map((e) => [e.type, e.actorId])).toEqual([
      ['ADDED', null],
      ['MOVED_BACK', null],
    ]);
    expect(back.comments[1]!.body).toBe('- Subject 1: 20.00\n- Subject 3: 36.00');
    expect(back.events[1]!.createdAt.getTime()).toBeLessThanOrEqual(
      back.comments[1]!.createdAt.getTime(),
    );
    expect(
      await prisma.auditLog.findMany({ where: { action: 'followup.card.moved' } }),
    ).toMatchObject([{ actorType: 'SYSTEM', metadata: { cardId: back.id, to: 'OPEN' } }]);

    expect(await bodies(1)).toEqual(['- Subject 2: 36.00', '- Subject 2: 20.00']);
    expect((await cardOf(1))!.events).toHaveLength(1);
    // Passes now: nothing new.
    expect(await bodies(2)).toEqual(['- Subject 2: 36.00']);
  });

  it('compares with the last comment of the term only: A, B, A are three, a repeat none', async () => {
    const [a, b] = ['- Subject 2: 36.00', '- Subject 2: 20.00'];
    await releaseAndRun();
    await setMark(1, 1, 20);
    await releaseAndRun();
    // 30 and 40, as at first.
    const quiz = { criterion: { key: 'QUIZ' } };
    await setMark(1, 1, 40);
    await prisma.assessmentScore.updateMany({
      where: { ...quiz, enrollment: { studentId: fx.studentIds[1]! } },
      data: { mark: 30 },
    });
    await releaseAndRun();
    expect(await bodies(1)).toEqual([a, b, a]);
    await releaseAndRun();
    expect(await bodies(1)).toEqual([a, b, a]);
  });

  it('keeps the terms apart: the same list in two terms is said in both, once each', async () => {
    const terms = await prisma.term.findMany({
      where: { generationId: fx.generationId },
      orderBy: { number: 'asc' },
    });
    const release = async (termId: string) => {
      // The same subjects and marks, as if they were this term's.
      await prisma.courseOffering.updateMany({ data: { termId } });
      await prisma.$transaction((tx) => setTermVisibility(tx, termId, true));
      await task.run();
    };
    const [first, second] = [terms[0]!.id, terms[1]!.id];
    await release(first);
    await release(second);
    expect(await bodies(1)).toEqual(['- Subject 2: 36.00', '- Subject 2: 36.00']);
    expect((await cardOf(1))!.reason).toBe('Failed 1 subject in Term 1');
    const before = await totals();
    // The last comment is the other term's now.
    await release(first);
    await release(second);
    expect(await totals()).toEqual(before);
  });

  it("uses a person's card: a comment when open, moved back when moved out", async () => {
    await personsCard(0);
    await personsCard(1, 'MOVED_OUT');
    await releaseAndRun();
    const [open, back] = [(await cardOf(0))!, (await cardOf(1))!];
    expect(open).toMatchObject({ createdBy: fx.adminId, reason: 'Invented reason' });
    expect(open.events.map((e) => e.type)).toEqual(['ADDED']);
    expect(open.comments.map((c) => c.authorId)).toEqual([fx.adminId, null]);
    expect(back.status).toBe('OPEN');
    expect(back.events.map((e) => e.type)).toEqual(['ADDED', 'MOVED_BACK']);
  });

  it('leaves out who is no longer ACTIVE, and a graduated or archived generation', async () => {
    await prisma.student.update({
      where: { id: fx.studentIds[0]! },
      data: {
        studyStatus: 'WITHDRAWN',
        studyStatusDate: new Date('2026-12-01'),
        studyStatusReason: 'Test',
      },
    });
    await setVisible();
    const generation = { where: { id: fx.generationId } };
    await prisma.generation.update({ ...generation, data: { endDate: new Date('2026-11-03') } });
    await task.run();
    await prisma.generation.update({
      ...generation,
      data: { endDate: null, status: 'ARCHIVED' },
    });
    await releaseAndRun();
    expect(await totals()).toEqual([0, 0, 0, 0]);
    await prisma.generation.update({ ...generation, data: { status: 'ACTIVE' } });
    await releaseAndRun();
    expect(await cardOf(0)).toBeNull();
    expect(await prisma.followupCard.count()).toBe(2);
  });

  it('a run done twice, or by two workers at once, writes everything once', async () => {
    await setVisible();
    const other = new FollowupReleaseTask(module.get(PrismaService));
    await Promise.all([task.run(), other.run(), task.run()]);
    const once = await totals();
    expect(once).toEqual([3, 3, 3, 6]);
    expect(await runs()).toMatchObject([{ status: 'DONE', attempts: 0 }]);

    // As after a restart before the run was marked, with a mark changed meanwhile.
    await prisma.followupReleaseRun.updateMany({ data: { status: 'PENDING', finishedAt: null } });
    await setMark(0, 0, 20);
    await task.run();
    expect(await totals()).toEqual(once);
    expect(await runs()).toMatchObject([{ status: 'DONE' }]);
  });

  it('a person who adds the same card at that moment: one card, with the comment', async () => {
    await setVisible();
    let run: Promise<void> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.followupCard.create({
        data: { studentId: fx.studentIds[0]!, reason: 'Invented', createdBy: fx.adminId },
      });
      run = task.run();
      await waitForBlocked(tx);
    });
    await run;
    expect(await runs()).toMatchObject([{ status: 'DONE', attempts: 0 }]);
    const card = (await cardOf(0))!;
    expect(card).toMatchObject({ createdBy: fx.adminId, reason: 'Invented' });
    expect(card.comments).toMatchObject([{ authorId: null }]);
  });

  it('one student fails: the others and later runs go on, five attempts, one audit entry', async () => {
    const clock = vi.spyOn(Date, 'now');
    let now = Date.now();
    clock.mockImplementation(() => now);
    await breakStudent(async () => {
      await setVisible();
      await task.run();
      expect(await runs()).toMatchObject([{ status: 'PENDING', attempts: 1 }]);
      expect(await prisma.followupCard.count()).toBe(2);
      // Too early for the first, and a later run does not wait for it.
      await setVisible();
      await task.run();
      expect((await runs()).map((r) => r.attempts)).toEqual([1, 1]);
      await prisma.followupReleaseRun.delete({ where: { id: (await runs())[1]!.id } });

      for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
        now += 61 * 60_000;
        await task.run();
        expect((await runs())[0]!.attempts).toBe(attempt);
      }
      now += 24 * 60 * 60_000;
      await task.run();
    });
    const [run] = await runs();
    expect(run).toMatchObject({ status: 'FAILED', attempts: 5, finishedAt: expect.any(Date) });
    expect(
      await prisma.auditLog.findMany({ where: { action: 'followup.run.failed' } }),
    ).toMatchObject([
      {
        actorType: 'SYSTEM',
        entityId: fx.termId,
        metadata: { termId: fx.termId, runId: run!.id, attempts: 5, errors: 1 },
      },
    ]);
    expect(logLines.filter((l) => l.includes('run failed'))).toHaveLength(1);
    expect(logLines.join('')).not.toMatch(/Learner|Subject/);
    // The others have one card and one comment each, not five.
    expect(await totals()).toEqual([2, 2, 2, 5]);

    // The runbook's way to try again.
    await prisma.followupReleaseRun.updateMany({
      data: { status: 'PENDING', attempts: 0, finishedAt: null },
    });
    await task.run();
    expect(await runs()).toMatchObject([{ status: 'DONE' }]);
    expect(await bodies(1)).toEqual(['- Subject 2: 36.00']);
  });

  it('a locked student is tried again; the others are done', async () => {
    const start = Date.now();
    await setVisible();
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM students WHERE id = ${fx.studentIds[1]!}::uuid FOR UPDATE`;
        await task.run();
      },
      { timeout: 30_000 },
    );
    expect(await runs()).toMatchObject([{ status: 'PENDING', attempts: 1 }]);
    expect(await prisma.followupCard.count()).toBe(2);
    expect(await cardOf(1)).toBeNull();
    expect(logLines.join('')).toContain('LOCK_TIMEOUT');
    vi.spyOn(Date, 'now').mockReturnValue(start + 10 * 60_000);
    await task.run();
    expect(await runs()).toMatchObject([{ status: 'DONE', attempts: 1 }]);
    expect(await totals()).toEqual([3, 3, 3, 6]);
  });

  it('three locked students in a row end the attempt, and the next run is taken', async () => {
    const start = Date.now();
    await setMark(3, 1, 20);
    await setVisible();
    const owner = createOwnerTestClient();
    try {
      await owner.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT id FROM students WHERE id = ANY(${fx.studentIds.slice(0, 3)}::uuid[]) FOR UPDATE`;
          await task.run();
        },
        { timeout: 60_000 },
      );
    } finally {
      await owner.$disconnect();
    }
    expect(await runs()).toMatchObject([{ status: 'PENDING', attempts: 1 }]);
    // Not locked, but after them.
    expect(await cardOf(3)).toBeNull();
    expect(logLines.filter((l) => l.includes('"errors":3'))).toHaveLength(1);
    vi.spyOn(Date, 'now').mockReturnValue(start + 10 * 60_000);
    await task.run();
    expect(await runs()).toMatchObject([{ status: 'DONE' }]);
    expect(await prisma.followupCard.count()).toBe(4);
  });

  it('closing the worker finishes the student at hand before the database goes', async () => {
    await setVisible();
    const own = await build();
    const ownTask = own.get(FollowupReleaseTask);
    let [run, closing]: (Promise<void> | undefined)[] = [];
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM students WHERE id = ${fx.studentIds[1]!}::uuid FOR UPDATE`;
      run = ownTask.run();
      await waitForBlocked(tx);
      closing = own.close();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await run;
    await closing;
    expect(await runs()).toMatchObject([{ status: 'PENDING', attempts: 0 }]);
    expect(await cardOf(1)).not.toBeNull();
    expect(await cardOf(2)).toBeNull();
    // No failed student, no attempt used up.
    expect(logLines.filter((l) => l.includes('Follow-up'))).toEqual([]);
    await task.run();
    expect(await runs()).toMatchObject([{ status: 'DONE' }]);
    expect(await totals()).toEqual([3, 3, 3, 6]);
  });

  it('stops after the student at hand, and goes on after a restart', async () => {
    await setVisible();
    const run = task.run();
    await expect.poll(() => prisma.followupCard.count(), { interval: 5 }).toBeGreaterThan(0);
    await task.onModuleDestroy();
    await run;
    await new FollowupReleaseTask(module.get(PrismaService)).run();
    expect(await runs()).toMatchObject([{ status: 'DONE', attempts: 0 }]);
    expect(await totals()).toEqual([3, 3, 3, 6]);
  });

  it('a run whose generation is deleted is gone, without an error', async () => {
    await releaseAndRun();
    await setVisible();
    await prisma.generation.update({
      where: { id: fx.generationId },
      data: { status: 'ARCHIVED' },
    });
    await prisma.$queryRaw`
      SELECT ssrs_delete_generation(${fx.generationId}::uuid, ${fx.adminId}::uuid, null, null, null)::text`;
    await task.run();
    expect(await runs()).toEqual([]);
    expect(await prisma.followupCard.count()).toBe(0);
    expect(await prisma.followupComment.count()).toBe(0);
  });
});
