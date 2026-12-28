import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testAdminPassword, testPassword, testSecret } from './credentials.js';
import { TELEGRAM } from './telegram.js';

/** Repository root (this file is e2e/support/stack.ts). */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const E2E = {
  webPort: Number(process.env['E2E_WEB_PORT'] ?? 3200),
  apiPort: Number(process.env['E2E_API_PORT'] ?? 4200),
  /** The Manager: all academic work (what the specs call "admin"). */
  managerUser: 'manager',
  managerPassword: testPassword('manager'),
  /** The Admin: accounts and passwords only, no academic page. */
  adminUser: 'admin',
  adminPassword: testAdminPassword(),
};

export const WEB_URL = `http://localhost:${E2E.webPort}`;
export const API_URL = `http://localhost:${E2E.apiPort}`;

/** Follow-up photos and files under test: a folder, never S3. The virus scan is simulated. */
export const FOLLOWUP_FILES_DIR = path.join(ROOT, 'e2e', 'test-results', 'followup-files');

/** Environment shared by the API and worker under test: test database, fixture Sheets. */
export function serviceEnv(): NodeJS.ProcessEnv {
  // API and worker connect as the restricted role (TEST_APP_DATABASE_URL), like production.
  const db = process.env['TEST_APP_DATABASE_URL'];
  const redis = process.env['TEST_REDIS_URL'];
  if (!db || !redis) throw new Error('TEST_APP_DATABASE_URL and TEST_REDIS_URL must be set (.env)');
  if (new URL(redis).pathname !== '/15') {
    throw new Error('TEST_REDIS_URL must select Redis database 15 (it is flushed by tests)');
  }
  return {
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'warn',
    DATABASE_URL: db,
    REDIS_URL: redis,
    API_PORT: String(E2E.apiPort),
    WEB_ORIGIN: WEB_URL,
    COOKIE_SECURE: 'false',
    SWAGGER_ENABLED: 'false',
    JWT_ACCESS_SECRET: testSecret('jwt'),
    // The scenario signs in a few times from one IP; keep login limits but lift the global one.
    RATE_LIMIT_PER_MINUTE: '10000',
    // Session limits: the production defaults unless E2E_* overrides are set (the session-rules
    // spec runs with short ones, e.g. 60 / 15 / 60). Start-up rules: idle >= 60,
    // heartbeat <= idle / 3, access TTL <= idle.
    SESSION_IDLE_TIMEOUT_SECONDS: process.env['E2E_SESSION_IDLE_TIMEOUT_SECONDS'] ?? '900',
    SESSION_HEARTBEAT_INTERVAL_SECONDS:
      process.env['E2E_SESSION_HEARTBEAT_INTERVAL_SECONDS'] ?? '300',
    ACCESS_TOKEN_TTL_SECONDS: process.env['E2E_ACCESS_TOKEN_TTL_SECONDS'] ?? '900',
    // Serve the fixture workbook; takes precedence over any Google credentials in .env.
    SHEETS_TEST_MODE: 'fixtures',
    // Never the storage set in .env.
    FOLLOWUP_FILES_STORAGE: 'local',
    FOLLOWUP_FILES_DIR,
    FOLLOWUP_FILES_BUCKET: '',
    FOLLOWUP_FILES_REGION: '',
    // Telegram group notices: the bot username only. The token and the fake server's address go
    // to the worker alone (global-setup.ts), as in production.
    TELEGRAM_BOT_USERNAME: TELEGRAM.botUsername,
    TELEGRAM_BOT_TOKEN: '', // never one from .env
  };
}

/** Creates the Manager and the Admin through the real CLI. */
export function createStaff(env: NodeJS.ProcessEnv): void {
  for (const [username, name, role, password] of [
    [E2E.managerUser, 'Registrar', 'manager', E2E.managerPassword],
    [E2E.adminUser, 'Account admin', 'admin', E2E.adminPassword],
  ] as const) {
    const run = spawnSync(
      process.execPath,
      [
        'apps/api/dist/cli/create-admin.js',
        '--username',
        username,
        '--display-name',
        name,
        '--role',
        role,
      ],
      { cwd: ROOT, env, input: password, encoding: 'utf8' },
    );
    if (run.status !== 0) throw new Error(`create-admin failed: ${run.stderr || run.stdout}`);
  }
}

const LOG_DIR = path.join(ROOT, 'e2e', 'test-results', 'logs');

/** Starts a compiled service; output goes to e2e/test-results/logs/<name>.log. */
export function start(
  name: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd = ROOT,
): ChildProcess {
  mkdirSync(LOG_DIR, { recursive: true });
  const log = openSync(path.join(LOG_DIR, `${name}.log`), 'w');
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', log, log] });
  child.on('exit', (code) => {
    // Teardown force-stops the services (exit code 1 on Windows); only report earlier exits.
    if (code !== null && code !== 0 && !process.env['E2E_STOPPING']) {
      process.stderr.write(`[e2e] ${name} exited with code ${code}; see ${LOG_DIR}/${name}.log\n`);
    }
  });
  return child;
}

/** Stops a process and everything it started (Next.js spawns workers). */
export function stop(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
}

export async function waitForUrl(url: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${url} (${last})`);
}

export async function assertPortFree(port: number): Promise<void> {
  try {
    await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(1500) });
  } catch {
    return; // nothing listening
  }
  throw new Error(`Port ${port} is already in use. Set E2E_WEB_PORT / E2E_API_PORT to free ports.`);
}

export function requireBuilt(): void {
  const missing = [
    'apps/api/dist/main.js',
    'apps/api/dist/cli/create-admin.js',
    'apps/worker/dist/main.js',
    'apps/web/.next/BUILD_ID',
  ].filter((p) => !existsSync(path.join(ROOT, p)));
  if (missing.length) {
    throw new Error(`Build first (pnpm build). Missing: ${missing.join(', ')}`);
  }
}
