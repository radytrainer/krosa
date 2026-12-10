/**
 * Follow-up bot accounts (decisions.md FU1–FU4, docs/runbook.md "Follow-up bot").
 *
 *   pnpm --filter @ssrs/api bot:create -- --username followup --display-name "Follow-up" --generate
 *   pnpm --filter @ssrs/api bot:reset-password -- --username followup --generate
 *   pnpm --filter @ssrs/api bot:revoke-tokens -- --username followup
 *   pnpm --filter @ssrs/api bot:disable -- --username followup
 *   pnpm --filter @ssrs/api bot:enable -- --username followup
 *   pnpm --filter @ssrs/api bot:list
 *
 * Without --generate the password is prompted without echo, or read from the first line of piped
 * stdin. With --generate it is printed ONCE to stdout and never logged. A password reset and a
 * disable revoke every token. Each change writes an audit entry (actor SYSTEM, via cli).
 */
import { createPrismaClient, type PrismaClient } from '@ssrs/database';
import { envFields, parseEnv } from '@ssrs/shared';
import { loadRootEnv } from '@ssrs/shared/node';
import { z } from 'zod';
import { scrubMetadata } from '../audit/audit.service.js';
import { checkPasswordPolicy, PASSWORD_POLICY_MESSAGES } from '../auth/password-policy.js';
import { PasswordService } from '../auth/password.service.js';
import { revokeBotTokens } from '../integration/integration-token.service.js';
import { BotArgsError, generateBotPassword, parseBotArgs, type BotArgs } from './bot-args.js';
import { readSecret } from './read-secret.js';

function fail(message: string): never {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

async function choosePassword(username: string, generate: boolean): Promise<string> {
  if (generate) return generateBotPassword();
  const password = await readSecret('Password: ');
  const problems = checkPasswordPolicy(password, username).map((v) => PASSWORD_POLICY_MESSAGES[v]);
  if (problems.length > 0) fail(problems.join(' '));
  if (process.stdin.isTTY) {
    const confirm = await readSecret('Confirm password: ');
    if (confirm !== password) fail('Passwords do not match.');
  }
  return password;
}

function printGenerated(password: string): void {
  process.stdout.write(
    'WARNING: this password is shown only now. Store it in the secret store and hand it to the\n' +
      'Follow-up team through a secure channel; do not paste it into chat or tickets.\n',
  );
  process.stdout.write(`${password}\n`);
}

type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

function audit(tx: Tx, action: string, userId: string, metadata: Record<string, unknown>) {
  return tx.auditLog.create({
    data: {
      actorType: 'SYSTEM',
      action,
      entityType: 'user',
      entityId: userId,
      metadata: scrubMetadata({ ...metadata, via: 'cli' }) as object,
    },
  });
}

async function findBot(prisma: PrismaClient, username: string) {
  const user = await prisma.user.findUnique({ where: { username } });
  if (!user || user.role !== 'BOT') fail(`No bot account named "${username}".`);
  return user;
}

async function run(prisma: PrismaClient, args: BotArgs): Promise<void> {
  const passwords = new PasswordService();
  const now = new Date();

  if (args.command === 'list') {
    const bots = await prisma.user.findMany({
      where: { role: 'BOT' },
      orderBy: { username: 'asc' },
      select: {
        username: true,
        displayName: true,
        status: true,
        integrationTokens: {
          where: { revokedAt: null, expiresAt: { gt: now } },
          select: { lastUsedAt: true },
        },
      },
    });
    if (bots.length === 0) {
      process.stdout.write('No bot accounts.\n');
      return;
    }
    process.stdout.write('username\tdisplay name\tstatus\tvalid tokens\tlast used\n');
    for (const b of bots) {
      const lastUsed = b.integrationTokens
        .map((t) => t.lastUsedAt?.getTime() ?? 0)
        .reduce((a, c) => Math.max(a, c), 0);
      process.stdout.write(
        [
          b.username,
          b.displayName ?? '-',
          b.status,
          String(b.integrationTokens.length),
          lastUsed ? new Date(lastUsed).toISOString() : '-',
        ].join('\t') + '\n',
      );
    }
    return;
  }

  if (args.command === 'create') {
    if (await prisma.user.findUnique({ where: { username: args.username } })) {
      fail(`A user named "${args.username}" already exists.`);
    }
    const password = await choosePassword(args.username, args.generate);
    const passwordHash = await passwords.hash(password);
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          username: args.username,
          role: 'BOT',
          status: 'ACTIVE',
          passwordHash,
          // No expiry and no forced change (contract A1).
          mustChangePassword: false,
          passwordChangedAt: now,
          displayName: args.displayName,
        },
      });
      await audit(tx, 'bot.created', created.id, { username: args.username });
      return created;
    });
    process.stdout.write(`Created bot "${user.username}" (${user.id}).\n`);
    if (args.generate) printGenerated(password);
    return;
  }

  const bot = await findBot(prisma, args.username);

  if (args.command === 'reset-password') {
    const password = await choosePassword(args.username, args.generate);
    const passwordHash = await passwords.hash(password);
    const revoked = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${bot.id}::uuid FOR UPDATE`;
      await tx.user.update({
        where: { id: bot.id },
        data: { passwordHash, passwordChangedAt: now },
      });
      const count = await revokeBotTokens(tx, bot.id, 'PASSWORD_RESET', now);
      await audit(tx, 'bot.password_reset', bot.id, { revokedCount: count });
      return count;
    });
    process.stdout.write(`Password of "${bot.username}" changed; ${revoked} token(s) revoked.\n`);
    if (args.generate) printGenerated(password);
    return;
  }

  if (args.command === 'revoke-tokens') {
    const revoked = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${bot.id}::uuid FOR UPDATE`;
      const count = await revokeBotTokens(tx, bot.id, 'REVOKED', now);
      await audit(tx, 'bot.tokens_revoked', bot.id, { revokedCount: count });
      return count;
    });
    process.stdout.write(`${revoked} token(s) of "${bot.username}" revoked.\n`);
    return;
  }

  if (args.command === 'disable') {
    const revoked = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${bot.id}::uuid FOR UPDATE`;
      await tx.user.update({ where: { id: bot.id }, data: { status: 'DISABLED' } });
      const count = await revokeBotTokens(tx, bot.id, 'DISABLED', now);
      await audit(tx, 'bot.disabled', bot.id, { revokedCount: count });
      return count;
    });
    process.stdout.write(`Bot "${bot.username}" disabled; ${revoked} token(s) revoked.\n`);
    return;
  }

  // enable: the bot signs in again with its current password; old tokens stay revoked.
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: bot.id }, data: { status: 'ACTIVE' } });
    await audit(tx, 'bot.enabled', bot.id, {});
  });
  process.stdout.write(`Bot "${bot.username}" enabled.\n`);
}

async function main(): Promise<void> {
  let args: BotArgs;
  try {
    args = parseBotArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof BotArgsError) fail(err.message);
    throw err;
  }
  loadRootEnv();
  const env = parseEnv(z.object({ DATABASE_URL: envFields.postgresUrl }), process.env);
  const prisma = createPrismaClient({ connectionString: env.DATABASE_URL, poolMax: 1 });
  try {
    await run(prisma, args);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
