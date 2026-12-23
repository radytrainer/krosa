/**
 * Create a staff account from the server (there are no default credentials). The role is Admin
 * (accounts only) unless --role says otherwise; the Admin creates the others in the web app.
 *
 *   pnpm --filter @ssrs/api admin:create -- --username admin --display-name "Registrar"
 *   pnpm --filter @ssrs/api admin:create -- --username maria --role manager
 *
 * --role: admin (default), manager, coordinator or trainer.
 *
 * The password is prompted without echo, or read from the first line of stdin when piped
 * (e.g. from a secret manager). It must satisfy the password policy.
 */
import { parseArgs } from 'node:util';
import { createPrismaClient } from '@ssrs/database';
import { envFields, parseEnv, STAFF_ROLE_CODES } from '@ssrs/shared';
import { loadRootEnv } from '@ssrs/shared/node';
import { z } from 'zod';
import { scrubMetadata } from '../audit/audit.service.js';
import { checkPasswordPolicy, PASSWORD_POLICY_MESSAGES } from '../auth/password-policy.js';
import { PasswordService } from '../auth/password.service.js';
import {
  insertStaffAccount,
  looksLikeStudentCode,
  STAFF_USERNAME_MESSAGE,
  STAFF_USERNAME_PATTERN,
} from '../users/staff-account.js';
import { readSecret } from './read-secret.js';

function fail(message: string): never {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  // `pnpm <script> -- --flag` forwards the separator literally; ignore a leading one.
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      username: { type: 'string' },
      'display-name': { type: 'string' },
      role: { type: 'string', default: 'admin' },
    },
    strict: true,
  });
  const username = values.username?.trim();
  if (!username || !STAFF_USERNAME_PATTERN.test(username)) {
    fail(`--username is required: ${STAFF_USERNAME_MESSAGE}`);
  }
  const role = STAFF_ROLE_CODES.find((code) => code.toLowerCase() === values.role.toLowerCase());
  if (!role) fail(`--role must be one of: ${STAFF_ROLE_CODES.join(', ').toLowerCase()}`);

  loadRootEnv();
  const env = parseEnv(z.object({ DATABASE_URL: envFields.postgresUrl }), process.env);

  const password = await readSecret('Password: ');
  const problems = checkPasswordPolicy(password, username).map((v) => PASSWORD_POLICY_MESSAGES[v]);
  if (problems.length > 0) fail(problems.join(' '));
  if (process.stdin.isTTY) {
    const confirm = await readSecret('Confirm password: ');
    if (confirm !== password) fail('Passwords do not match.');
  }

  const passwords = new PasswordService();
  const prisma = createPrismaClient({ connectionString: env.DATABASE_URL, poolMax: 1 });
  try {
    const existing = await prisma.user.findUnique({ where: { username } });
    if (existing) fail(`A user named "${username}" already exists.`);
    if (await looksLikeStudentCode(prisma, username)) {
      fail(`"${username}" looks like a student ID; choose another username.`);
    }

    const passwordHash = await passwords.hash(password);
    const user = await prisma.$transaction(async (tx) => {
      const created = await insertStaffAccount(
        tx,
        {
          username,
          displayName: values['display-name']?.trim() || null,
          passwordHash,
          mustChangePassword: false,
          passwordChangedAt: new Date(),
          passwordExpiresAt: null,
        },
        role,
        null,
      );
      await tx.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          action: 'admin.created',
          entityType: 'user',
          entityId: created.id,
          metadata: scrubMetadata({ username, role, via: 'cli' }) as object,
        },
      });
      return created;
    });
    process.stdout.write(`Created ${role} account "${user.username}" (${user.id}).\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
