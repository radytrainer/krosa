import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  applyGradeDefaults,
  type PrismaClient,
  type UserRole,
  type UserStatus,
} from '@ssrs/database';
import { assertTestAppDatabaseUrl, truncateAllTables } from '@ssrs/database/testing';
import type { MeRole, StaffRoleCode } from '@ssrs/shared';
import type { SheetsReader } from '@ssrs/sheets';
import { InMemorySheetsReader } from '@ssrs/sheets/testing';
import { loadRootEnv } from '@ssrs/shared/node';
import type { Redis } from 'ioredis';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../../src/app.module.js';
import { readAccess } from '../../src/auth/access.js';
import { PasswordService } from '../../src/auth/password.service.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { loadApiEnv, type ApiEnv } from '../../src/config/env.js';
import { PrismaService } from '../../src/infra/prisma.service.js';
import { RedisService } from '../../src/infra/redis.service.js';
import { SHEETS_READER } from '../../src/sheets-sources/sheets-reader.provider.js';
import { PDF_CONVERTER } from '../../src/transcripts/transcripts.service.js';
import { TestRoutesController } from './test-routes.controller.js';
import { testSecret } from './credentials.js';

export const WEB_ORIGIN = 'http://localhost:3000';

export interface TestContext {
  app: INestApplication<App>;
  env: ApiEnv;
  prisma: PrismaClient;
  redis: Redis;
  passwords: PasswordService;
  close(): Promise<void>;
}

function testEnv(overrides: Record<string, string> = {}): ApiEnv {
  loadRootEnv();
  // The app under test connects as the restricted role, like production; resets use the owner.
  const dbUrl = assertTestAppDatabaseUrl();
  const redisUrl = process.env['TEST_REDIS_URL'];
  if (!redisUrl) throw new Error('TEST_REDIS_URL must be set');
  if (new URL(redisUrl).pathname !== '/15') {
    throw new Error('TEST_REDIS_URL must select Redis database 15 (it is flushed by tests)');
  }
  return loadApiEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: dbUrl,
    REDIS_URL: redisUrl,
    WEB_ORIGIN,
    JWT_ACCESS_SECRET: testSecret('jwt'),
    SWAGGER_ENABLED: 'false',
    COOKIE_SECURE: 'false',
    // Off unless a suite sets a folder of its own.
    FOLLOWUP_FILES_STORAGE: '',
    // High enough that ordinary suites never hit the global limit; throttling tests lower it.
    RATE_LIMIT_PER_MINUTE: '10000',
    ...overrides,
  });
}

export interface TestAppOptions {
  /** Replaces the Google Sheets reader (defaults to an empty in-memory reader). */
  sheetsReader?: SheetsReader;
  /** Environment overrides, e.g. `{ RATE_LIMIT_PER_MINUTE: '20' }`. */
  env?: Record<string, string>;
  /** Replaces LibreOffice (default: a converter that is never available, so no soffice runs). */
  pdfConverter?: { available(): Promise<boolean>; convert(docx: Uint8Array): Promise<Buffer> };
}

const NO_PDF = {
  available: () => Promise.resolve(false),
  convert: () => Promise.reject(new Error('no PDF converter in tests')),
};

export async function createTestApp(options: TestAppOptions = {}): Promise<TestContext> {
  const env = testEnv(options.env);
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule.forRoot(env)],
    controllers: [TestRoutesController],
  })
    .overrideProvider(SHEETS_READER)
    .useValue(options.sheetsReader ?? new InMemorySheetsReader())
    .overrideProvider(PDF_CONVERTER)
    .useValue(options.pdfConverter ?? NO_PDF)
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
  configureApp(app, env);
  await app.init();

  const prisma = app.get(PrismaService).client;
  const redis = app.get(RedisService).client;
  return {
    app: app as unknown as INestApplication<App>,
    env,
    prisma,
    redis,
    passwords: app.get(PasswordService),
    close: () => app.close(),
  };
}

export async function resetState(ctx: TestContext): Promise<void> {
  await truncateAllTables(ctx.prisma);
  await ctx.redis.flushdb();
}

/** Clears rate-limit counters (simulates the window elapsing). */
export async function clearRateLimits(ctx: TestContext): Promise<void> {
  const keys = await ctx.redis.keys('ssrs:v1:rl:*');
  if (keys.length > 0) await ctx.redis.del(...keys);
}

export interface SeedUserOptions {
  username: string;
  password: string;
  /** The account kind (`users.role`); it gives staff no rights. */
  role?: UserRole;
  /** The staff role that gives the rights (default MANAGER); null: an account with no role. */
  staffRole?: StaffRoleCode | null;
  status?: UserStatus;
  mustChangePassword?: boolean;
  passwordExpiresAt?: Date | null;
  passwordHash?: string;
}

export async function seedUser(ctx: TestContext, options: SeedUserOptions) {
  const role = options.role ?? 'ADMIN';
  const user = await ctx.prisma.user.create({
    data: {
      username: options.username,
      role,
      status: options.status ?? 'ACTIVE',
      passwordHash: options.passwordHash ?? (await ctx.passwords.hash(options.password)),
      mustChangePassword: options.mustChangePassword ?? false,
      passwordExpiresAt: options.passwordExpiresAt ?? null,
    },
  });
  if (role !== 'STUDENT' && options.staffRole !== null) {
    await ctx.prisma.userRoleAssignment.create({
      data: { userId: user.id, roleCode: options.staffRole ?? 'MANAGER' },
    });
  }
  if (role === 'STUDENT') {
    let generation = await ctx.prisma.generation.findFirst({ where: { code: 'GEN2026' } });
    if (!generation) {
      // Like GenerationsService.create: a new generation gets the official grade scale.
      const created = await ctx.prisma.generation.create({
        data: { code: 'GEN2026', name: 'Generation 2026', startDate: new Date('2026-01-01') },
      });
      await applyGradeDefaults(ctx.prisma, created.id);
      generation = await ctx.prisma.generation.findUniqueOrThrow({ where: { id: created.id } });
    }
    await ctx.prisma.student.create({
      data: {
        studentCode: options.username.toUpperCase(),
        userId: user.id,
        generationId: generation.id,
        fullName: `Student ${options.username}`,
      },
    });
  }
  return user;
}

/** Parses Set-Cookie headers into name → { value, attributes }. */
export function parseSetCookies(
  res: request.Response,
): Map<string, { value: string; attrs: string }> {
  const raw = res.headers['set-cookie'] as unknown;
  const list = Array.isArray(raw) ? (raw as string[]) : typeof raw === 'string' ? [raw] : [];
  const map = new Map<string, { value: string; attrs: string }>();
  for (const cookie of list) {
    const [pair, ...attrs] = cookie.split(';');
    const eq = pair!.indexOf('=');
    map.set(pair!.slice(0, eq).trim(), {
      value: decodeURIComponent(pair!.slice(eq + 1)),
      attrs: attrs.join(';').trim().toLowerCase(),
    });
  }
  return map;
}

export interface LoggedIn {
  agent: ReturnType<typeof request.agent>;
  csrf: string;
  cookies: Map<string, { value: string; attrs: string }>;
  body: { user: { id: string; role: MeRole | null; mustChangePassword: boolean } };
}

/** Request helpers that send Origin + CSRF headers for an authenticated session. */
export function api(session: LoggedIn) {
  const withHeaders = (req: request.Test) =>
    req.set('Origin', WEB_ORIGIN).set('X-CSRF-Token', session.csrf);
  return {
    get: (url: string) => session.agent.get(url),
    post: (url: string, body?: object) => withHeaders(session.agent.post(url)).send(body ?? {}),
    patch: (url: string, body: object) => withHeaders(session.agent.patch(url)).send(body),
    put: (url: string, body?: object) => withHeaders(session.agent.put(url)).send(body ?? {}),
    delete: (url: string) => withHeaders(session.agent.delete(url)),
  };
}

export async function login(
  ctx: TestContext,
  identifier: string,
  password: string,
): Promise<LoggedIn> {
  const agent = request.agent(ctx.app.getHttpServer());
  const res = await agent
    .post('/api/v1/auth/login')
    .set('Origin', WEB_ORIGIN)
    .send({ identifier, password });
  if (res.status !== 200) {
    throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  const cookies = parseSetCookies(res);
  return { agent, csrf: cookies.get('ssrs_csrf')!.value, cookies, body: res.body };
}

/**
 * A second active session of the same user, inserted directly (a second login would replace
 * the first: one session per user). Returns an agent carrying its cookies.
 */
export async function insertSession(ctx: TestContext, userId: string): Promise<LoggedIn> {
  const sessions = ctx.app.get(SessionService);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const issued = await ctx.prisma.$transaction((tx) =>
    sessions.createSession(user, { ip: '127.0.0.1', userAgent: 'test', requestId: null }, tx),
  );
  const agent = request.agent(ctx.app.getHttpServer());
  const cookie = [
    `ssrs_at=${issued.accessToken}`,
    `ssrs_rt=${issued.refreshToken}`,
    `ssrs_csrf=${issued.csrfToken}`,
  ];
  const cookies = new Map([
    ['ssrs_at', { value: issued.accessToken, attrs: '' }],
    ['ssrs_rt', { value: issued.refreshToken, attrs: '' }],
    ['ssrs_csrf', { value: issued.csrfToken, attrs: '' }],
  ]);
  // Default header; the agent's cookie jar stays empty for this session.
  agent.set('Cookie', cookie.join('; '));
  return {
    agent,
    csrf: issued.csrfToken,
    cookies,
    body: {
      user: {
        id: user.id,
        role: (await readAccess(ctx.prisma, user.id))?.role ?? null,
        mustChangePassword: user.mustChangePassword,
      },
    },
  };
}

/**
 * A signed-in Admin, for the calls a Manager may not make: issue or reset passwords, enable or
 * disable accounts. Creates the account on first use after a reset; no sign-in, so it uses up no
 * login budget and writes no audit entry.
 */
export async function accountAdmin(ctx: TestContext): Promise<ReturnType<typeof api>> {
  const username = 'account-admin';
  const user =
    (await ctx.prisma.user.findUnique({ where: { username } })) ??
    (await seedUser(ctx, {
      username,
      password: '',
      passwordHash: 'x',
      role: 'STAFF',
      staffRole: 'ADMIN',
    }));
  return api(await insertSession(ctx, user.id));
}
