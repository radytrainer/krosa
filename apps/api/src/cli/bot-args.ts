import { randomBytes } from 'node:crypto';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';

/** Same rule as admin usernames (create-admin.ts). */
export const BOT_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{2,63}$/;

export const BOT_COMMANDS = [
  'create',
  'reset-password',
  'revoke-tokens',
  'disable',
  'enable',
  'list',
] as const;
export type BotCommand = (typeof BOT_COMMANDS)[number];

export type BotArgs =
  | { command: 'create'; username: string; displayName: string | null; generate: boolean }
  | { command: 'reset-password'; username: string; generate: boolean }
  | { command: 'revoke-tokens' | 'disable' | 'enable'; username: string }
  | { command: 'list' };

export class BotArgsError extends Error {}

export const BOT_USAGE = `Usage:
  bot create --username <name> [--display-name <text>] [--generate]
  bot reset-password --username <name> [--generate]
  bot revoke-tokens --username <name>
  bot disable --username <name>
  bot enable --username <name>
  bot list
Without --generate the password is prompted (or read from the first line of piped stdin).`;

/** Parses `bot <command> [options]`. A leading `--` (from `pnpm <script> --`) is ignored. */
export function parseBotArgs(argv: readonly string[]): BotArgs {
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  const command = args.shift();
  if (!command || !(BOT_COMMANDS as readonly string[]).includes(command)) {
    throw new BotArgsError(`Unknown or missing command.\n${BOT_USAGE}`);
  }
  const options: ParseArgsOptionsConfig = { username: { type: 'string' } };
  if (command === 'create') options['display-name'] = { type: 'string' };
  if (command === 'create' || command === 'reset-password')
    options['generate'] = { type: 'boolean' };
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({ args, options, strict: true, allowPositionals: false }));
  } catch (err) {
    throw new BotArgsError(`${err instanceof Error ? err.message : String(err)}
${BOT_USAGE}`);
  }
  if (command === 'list') {
    if (values['username'] !== undefined) throw new BotArgsError('list takes no --username.');
    return { command };
  }
  const username = typeof values['username'] === 'string' ? values['username'].trim() : '';
  if (!BOT_USERNAME_PATTERN.test(username)) {
    throw new BotArgsError(
      '--username is required: 3-64 characters, starting with a letter (letters, digits, . _ -)',
    );
  }
  const generate = values['generate'] === true;
  if (command === 'create') {
    const display = typeof values['display-name'] === 'string' ? values['display-name'].trim() : '';
    return { command, username, displayName: display || null, generate };
  }
  if (command === 'reset-password') return { command, username, generate };
  return { command: command as 'revoke-tokens' | 'disable' | 'enable', username };
}

/** `--generate`: 24 random bytes, base64url (32 characters). */
export function generateBotPassword(): string {
  return randomBytes(24).toString('base64url');
}
