import { Writable } from 'node:stream';
import pino from 'pino';
import { loadApiEnv } from '../config/env.js';
import { buildLoggerParams } from './logger.js';
import { randomBytes } from 'node:crypto';
import { generateApiKey } from '../integration/integration-key.js';

const env = loadApiEnv({
  NODE_ENV: 'production',
  LOG_LEVEL: 'info',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379/0',
  WEB_ORIGIN: 'https://scores.example.edu',
  JWT_ACCESS_SECRET: 'x'.repeat(32),
});

/** A pino logger with the API's real redaction and serializers, writing into an array. */
function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      done();
    },
  });
  const { pinoHttp } = buildLoggerParams(env) as {
    pinoHttp: {
      redact: pino.LoggerOptions['redact'];
      serializers: pino.LoggerOptions['serializers'];
    };
  };
  const logger = pino({ redact: pinoHttp.redact, serializers: pinoHttp.serializers }, stream);
  return { logger, lines };
}

describe('log redaction', () => {
  it('logs requests as id, method and URL only: no headers, cookies or bodies', () => {
    const { logger, lines } = capture();
    logger.info({
      req: {
        id: 'req-12345678',
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: {
          cookie: 'ssrs_at=secret',
          authorization: 'Bearer secret',
          'x-csrf-token': 'tok',
        },
        body: { identifier: 'admin', password: randomBytes(9).toString('base64url') },
      },
    });
    expect(lines[0]?.['req']).toEqual({
      id: 'req-12345678',
      method: 'POST',
      url: '/api/v1/auth/login',
    });
    expect(JSON.stringify(lines)).not.toMatch(/secret|Correct-Horse|tok/);
  });

  it('redacts secret fields in logged objects', () => {
    const { logger, lines } = capture();
    logger.warn({
      dto: {
        password: 'p1',
        currentPassword: 'p2',
        newPassword: 'p3',
        temporaryPassword: 'p4',
        token: 'p5',
        refreshToken: 'p6',
        privateKey: '-----BEGIN PRIVATE KEY-----',
        username: 'admin',
      },
      res: { headers: { 'set-cookie': ['ssrs_rt=secret'] } },
    });
    const dto = lines[0]?.['dto'] as Record<string, string>;
    for (const key of [
      'password',
      'currentPassword',
      'newPassword',
      'temporaryPassword',
      'token',
      'refreshToken',
      'privateKey',
    ]) {
      expect(dto[key]).toBe('[REDACTED]');
    }
    expect(dto['username']).toBe('admin');
    expect(JSON.stringify(lines)).not.toContain('ssrs_rt=secret');
  });
});

describe('search text in request URLs', () => {
  it.each([
    [
      '/api/v1/admin/students?q=Invented%20Name&page=2',
      '/api/v1/admin/students?q=[REDACTED]&page=2',
    ],
    [
      '/api/v1/admin/student-accounts?page=2&Q=Invented',
      '/api/v1/admin/student-accounts?page=2&Q=[REDACTED]',
    ],
    [
      '/api/v1/admin/students?%71=Invented&q[]=Invented',
      '/api/v1/admin/students?%71=[REDACTED]&q[]=[REDACTED]',
    ],
    ['/api/v1/admin/audit-logs?seq=5', '/api/v1/admin/audit-logs?seq=5'],
  ])('%s', (url, logged) => {
    const { logger, lines } = capture();
    logger.info({ req: { id: 'req-12345678', method: 'GET', url } });
    expect((lines[0]!['req'] as { url: string }).url).toBe(logged);
  });
});

describe('integration request URLs', () => {
  it('drop the query string (search text, cursor) for /api/v1/integration paths only', () => {
    const { logger, lines } = capture();
    const token = generateApiKey();
    logger.info({
      req: {
        id: 'req-12345678',
        method: 'GET',
        url: '/api/v1/integration/generations/GEN2027/students?q=Invented%20Name&limit=5',
        headers: { authorization: `Bearer ${token}` },
      },
    });
    logger.info({
      req: { id: 'req-87654321', method: 'GET', url: '/api/v1/admin/audit-logs?page=2' },
    });
    expect(lines[0]!['req']).toEqual({
      id: 'req-12345678',
      method: 'GET',
      url: '/api/v1/integration/generations/GEN2027/students',
    });
    expect(JSON.stringify(lines[0])).not.toContain('Invented');
    expect(JSON.stringify(lines[0])).not.toContain(token);
    expect((lines[1]!['req'] as { url: string }).url).toBe('/api/v1/admin/audit-logs?page=2');
    // Case does not get around it (Express routes are case-insensitive).
    logger.info({
      req: { id: 'req-11111111', method: 'GET', url: '/API/V1/Integration/x?q=Invented' },
    });
    expect((lines[2]!['req'] as { url: string }).url).toBe('/API/V1/Integration/x');
  });
});
