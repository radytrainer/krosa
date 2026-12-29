import { loadWorkerEnv } from './env.js';

const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://:p@localhost:6379/0',
};

describe('loadWorkerEnv', () => {
  it('allows the fixture test mode only outside production', () => {
    expect(loadWorkerEnv({ ...base, SHEETS_TEST_MODE: 'fixtures' }).SHEETS_TEST_MODE).toBe(
      'fixtures',
    );
    expect(() =>
      loadWorkerEnv({ ...base, NODE_ENV: 'production', SHEETS_TEST_MODE: 'fixtures' }),
    ).toThrow(/SHEETS_TEST_MODE/);
  });
});

describe('loadWorkerEnv: Telegram', () => {
  const token = '123456:TEST-not-a-real-token';

  it('leaves the feature off when no token is set (blank counts as unset)', () => {
    const env = loadWorkerEnv({ ...base, TELEGRAM_BOT_TOKEN: '', TELEGRAM_BOT_USERNAME: '' });
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(env.TELEGRAM_API_BASE).toBe('https://api.telegram.org');
    expect(env.NOTIFY_PER_MINUTE).toBe(20);
    expect(env.TELEGRAM_POLL_TIMEOUT_S).toBe(30);
  });

  it('needs the username and WEB_ORIGIN with a token', () => {
    expect(() => loadWorkerEnv({ ...base, TELEGRAM_BOT_TOKEN: token })).toThrow(
      /TELEGRAM_BOT_USERNAME[\s\S]*WEB_ORIGIN/,
    );
    const env = loadWorkerEnv({
      ...base,
      TELEGRAM_BOT_TOKEN: token,
      TELEGRAM_BOT_USERNAME: 'krosa_test_bot',
      WEB_ORIGIN: 'https://example.org',
    });
    expect(env.TELEGRAM_BOT_TOKEN).toBe(token);
  });

  it('never echoes a malformed token in the error', () => {
    const bad = 'not a token SECRET-VALUE';
    let message = '';
    try {
      loadWorkerEnv({ ...base, TELEGRAM_BOT_TOKEN: bad });
    } catch (err) {
      message = String(err instanceof Error ? `${err.message} ${JSON.stringify(err)}` : err);
    }
    expect(message).toMatch(/TELEGRAM_BOT_TOKEN/);
    expect(message).not.toContain('SECRET-VALUE');
  });

  it('refuses another API base in production only', () => {
    const prod = {
      ...base,
      NODE_ENV: 'production',
      TELEGRAM_API_BASE: 'http://127.0.0.1:9999',
    };
    expect(() => loadWorkerEnv(prod)).toThrow(/TELEGRAM_API_BASE/);
    expect(loadWorkerEnv({ ...prod, NODE_ENV: 'test' }).TELEGRAM_API_BASE).toBe(
      'http://127.0.0.1:9999',
    );
  });
});

describe('loadWorkerEnv: follow-up files', () => {
  it('starts with a local folder only outside production, and with S3 only when complete', () => {
    expect(loadWorkerEnv(base).followupFiles).toBeNull();
    const local = { FOLLOWUP_FILES_STORAGE: 'local', FOLLOWUP_FILES_DIR: '/tmp/files' };
    expect(loadWorkerEnv({ ...base, NODE_ENV: 'test', ...local }).followupFiles).toEqual({
      driver: 'local',
      dir: '/tmp/files',
    });
    // Unset would read as development.
    expect(() => loadWorkerEnv({ ...base, ...local })).toThrow(/NODE_ENV: must be set/);
    const production = { ...base, NODE_ENV: 'production' };
    expect(() => loadWorkerEnv({ ...production, ...local })).toThrow(/FOLLOWUP_FILES_STORAGE/);
    expect(() => loadWorkerEnv({ ...production, FOLLOWUP_FILES_STORAGE: 's3' })).toThrow(
      /FOLLOWUP_FILES_BUCKET/,
    );
  });
});
