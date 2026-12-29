/**
 * `pnpm --filter @ssrs/api followup:resend -- --generation <CODE> --term <N>`: queues one more
 * Follow-up `followup.release` job for a released term (trigger RESEND) and writes one
 * `followup.resend` audit entry. Refused when the feature is off or nothing is released.
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { createPrismaClient } from '@ssrs/database';
import {
  envFields,
  FOLLOWUP_QUEUE,
  followupConfigStatus,
  parseEnv,
  QUEUE_PREFIX,
} from '@ssrs/shared';
import { loadRootEnv } from '@ssrs/shared/node';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { z } from 'zod';
import {
  databaseTarget,
  parseResendArgs,
  resendFollowupRelease,
  ResendRefused,
} from '../followup/followup-resend.js';

function fail(message: string): never {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  // `pnpm <script> -- --flag` forwards the separator literally; ignore a leading one.
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: { generation: { type: 'string' }, term: { type: 'string' } },
    strict: true,
  });
  const args = parseResendArgs(values);
  if ('error' in args) fail(args.error);

  loadRootEnv();
  const env = parseEnv(
    z.object({
      NODE_ENV: envFields.nodeEnv,
      DATABASE_URL: envFields.postgresUrl,
      REDIS_URL: envFields.redisUrl,
      FOLLOWUP_POSTS_ENABLED: envFields.optInFlag,
    }),
    process.env,
  );
  const status = followupConfigStatus({
    NODE_ENV: env.NODE_ENV,
    FOLLOWUP_POSTS_ENABLED: env.FOLLOWUP_POSTS_ENABLED,
    FOLLOWUP_BASE_URL: process.env['FOLLOWUP_BASE_URL'],
    FOLLOWUP_USERNAME: process.env['FOLLOWUP_USERNAME'],
    FOLLOWUP_PASSWORD: process.env['FOLLOWUP_PASSWORD'],
  });
  if (!status.enabled) fail(`Follow-up posts are off: ${status.reason ?? 'not configured'}`);

  // Which database gets the audit row, before anything is written (never credentials).
  process.stdout.write(`Target database: ${databaseTarget(env.DATABASE_URL)}\n`);
  const prisma = createPrismaClient({ connectionString: env.DATABASE_URL, poolMax: 1 });
  const connection = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
    connectionName: 'ssrs-cli-followup-resend',
  });
  connection.on('error', () => undefined);
  const queue = new Queue(FOLLOWUP_QUEUE, { connection, prefix: QUEUE_PREFIX });
  try {
    const result = await resendFollowupRelease(
      prisma,
      (job) => queue.add(job.name, job.data, job.opts),
      { ...args, ...status },
      randomUUID(),
    );
    process.stdout.write(
      `Queued Follow-up release ${result.releaseKey} for ${args.generationCode} term ${args.termNumber}.\n`,
    );
  } catch (err) {
    if (err instanceof ResendRefused) fail(err.message);
    throw err;
  } finally {
    await queue.close();
    await connection.quit().catch(() => connection.disconnect());
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
