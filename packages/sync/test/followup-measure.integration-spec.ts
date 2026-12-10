import { createPrismaClient, type PrismaClient } from '@ssrs/database';
import { assertTestAppDatabaseUrl, truncateAllTables } from '@ssrs/database/testing';
import { queueFollowupFailures } from '../src/followup.js';
import { buildFollowupFixture } from '../src/followup-fixture.js';

/**
 * Measures what Follow-up queuing adds to a release transaction (brief: Part B stop point).
 * Skipped unless FOLLOWUP_MEASURE=1. Run from packages/sync:
 *   FOLLOWUP_MEASURE=1 pnpm exec vitest run --config ./vitest.config.integration.ts test/followup-measure.integration-spec.ts
 * Each run: one transaction (offerings already VISIBLE), queueFollowupFailures, then rolled back.
 * One warm-up run, then 10 timed runs: median and max printed.
 */
const RUNS = 10;
const enabled = process.env['FOLLOWUP_MEASURE'] === '1';
let prisma: PrismaClient;

class Rollback extends Error {}

async function timeOnce(termId: string, adminId: string): Promise<{ ms: number; queued: number }> {
  let ms = 0;
  let queued = 0;
  try {
    await prisma.$transaction(
      async (tx) => {
        const start = performance.now();
        const r = await queueFollowupFailures(tx, {
          termId,
          trigger: 'TERM',
          actorUserId: adminId,
          enabled: true,
        });
        ms = performance.now() - start;
        queued = r?.queued ?? 0;
        throw new Rollback();
      },
      { timeout: 60_000 },
    );
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  return { ms, queued };
}

async function measure(students: number, subjects: number) {
  await truncateAllTables(prisma);
  const fx = await buildFollowupFixture(prisma, { students, subjects, visible: true });
  await timeOnce(fx.termId, fx.adminId); // warm-up
  const runs: number[] = [];
  let queued = 0;
  for (let k = 0; k < RUNS; k++) {
    const r = await timeOnce(fx.termId, fx.adminId);
    runs.push(r.ms);
    queued = r.queued;
  }
  const sorted = runs.toSorted((a, b) => a - b);
  const median = (sorted[RUNS / 2 - 1]! + sorted[RUNS / 2]!) / 2;
  const max = sorted[RUNS - 1]!;
  process.stdout.write(
    `followup measure ${students}x${subjects}: queued=${queued} median=${median.toFixed(1)}ms max=${max.toFixed(1)}ms runs=${runs.map((r) => r.toFixed(0)).join(',')}\n`,
  );
  return { median, max, queued };
}

describe.skipIf(!enabled)('Follow-up queuing cost', () => {
  beforeAll(() => {
    prisma = createPrismaClient({
      connectionString: assertTestAppDatabaseUrl(),
      poolMax: 4,
      log: [],
    });
  });
  afterAll(async () => {
    await truncateAllTables(prisma);
    await prisma.$disconnect();
  });

  it('101 students x 8 subjects', async () => {
    const r = await measure(101, 8);
    expect(r.queued).toBeGreaterThan(25);
  }, 300_000);

  it('300 students x 10 subjects (stress)', async () => {
    const r = await measure(300, 10);
    expect(r.queued).toBeGreaterThan(80);
  }, 300_000);
});
