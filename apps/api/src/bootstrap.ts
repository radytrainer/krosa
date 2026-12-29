import type { IncomingMessage } from 'node:http';
import { ValidationPipe, VersioningType, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import { FOLLOWUP_DOC_LIMITS } from '@ssrs/shared';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { HttpExceptionFilter } from './common/http-exception.filter.js';
import { RejectNulPipe } from './common/reject-nul.pipe.js';
import type { ApiEnv } from './config/env.js';

export const API_PREFIX = 'api';

/** Adding and editing a follow-up comment: the only JSON bodies larger than Express's 100 kB. */
const COMMENT_ROUTE =
  /^(?:POST \/api\/v1\/admin\/followup\/cards\/[^/?]+\/comments|PATCH \/api\/v1\/admin\/followup\/comments\/[^/?]+)\/?(?:\?|$)/i;

function isCommentJson(req: IncomingMessage): boolean {
  return (
    COMMENT_ROUTE.test(`${req.method} ${req.url}`) &&
    /^application\/json\b/i.test(req.headers['content-type'] ?? '')
  );
}

/** Applies global middleware and settings. Shared by main.ts and integration tests. */
export function configureApp(app: NestExpressApplication, env: ApiEnv): void {
  app.useLogger(app.get(Logger));
  app.disable('x-powered-by');
  if (env.TRUST_PROXY_HOPS > 0) app.set('trust proxy', env.TRUST_PROXY_HOPS);

  app.use(helmet());
  app.use(cookieParser());
  app.use((_req: unknown, res: { setHeader(n: string, v: string): void }, next: () => void) => {
    // Authenticated API responses must never be cached by browsers or proxies.
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Same-origin deployment: CORS stays disabled unless CORS_ORIGINS lists exact origins
  // (docs/security.md §3). Never a wildcard: credentials are always involved.
  if (env.CORS_ORIGINS.length > 0) {
    app.enableCors({
      origin: env.CORS_ORIGINS,
      credentials: true,
      allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id', 'Retry-After', 'X-Issued-Count', 'Content-Disposition'],
      maxAge: 600,
    });
  }
  app.useBodyParser('json', { limit: FOLLOWUP_DOC_LIMITS.bytes + 1024, type: isCommentJson });
  // Every other route: Nest leaves its own JSON parser out once there is one.
  app.useBodyParser('json');
  app.setGlobalPrefix(API_PREFIX);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  app.useGlobalPipes(
    new RejectNulPipe(),
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      stopAtFirstError: false,
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.enableShutdownHooks();

  if (env.SWAGGER_ENABLED) {
    const config = new DocumentBuilder()
      .setTitle('Student Score Record System API')
      .setVersion('1.0')
      .addCookieAuth('ssrs_at')
      .build();
    SwaggerModule.setup(`${API_PREFIX}/docs`, app, () => SwaggerModule.createDocument(app, config));
  }
}

export async function createApp(env: ApiEnv): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(env), {
    bufferLogs: true,
  });
  configureApp(app, env);
  return app;
}
