import { Logger, Module, type DynamicModule } from '@nestjs/common';
import { createSheetsReader } from '@ssrs/sheets';
import { createStorage } from '@ssrs/storage';
import { SofficeConverter } from '@ssrs/transcript';
import { LoggerModule } from 'nestjs-pino';
import { WORKER_ENV, type WorkerEnv } from './config/env.js';
import { FollowupQueue } from './followup/followup-queue.js';
import { FollowupProcessor } from './followup/followup.processor.js';
import { FILE_STORAGE, FollowupFilesTask } from './followup-files/followup-files.task.js';
import { FollowupReleaseTask } from './followup-release/followup-release.task.js';
import { HeartbeatService } from './heartbeat/heartbeat.service.js';
import { PrismaService } from './infra/prisma.service.js';
import { RedisService } from './infra/redis.service.js';
import { NotifyProcessor } from './notify/notify.processor.js';
import { TELEGRAM_CLIENT, createTelegramClient } from './notify/telegram.client.js';
import { TelegramPoller } from './notify/telegram.poller.js';
import { SHEETS_READER, SyncProcessor } from './sync/sync.processor.js';
import { PDF_CONVERTER, TranscriptsProcessor } from './transcripts/transcripts.processor.js';

@Module({})
export class WorkerModule {
  static forRoot(env: WorkerEnv): DynamicModule {
    return {
      module: WorkerModule,
      global: true,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: {
            level: env.LOG_LEVEL,
            // The worker has no HTTP requests, so tag every log line via pino's mixin.
            mixin: () => ({ service: 'worker' }),
            redact: {
              paths: [
                '*.password',
                '*.temporaryPassword',
                '*.token',
                '*.privateKey',
                '*.botToken',
                '*.FOLLOWUP_PASSWORD',
                '*.authorization',
                '*.Authorization',
              ],
              censor: '[REDACTED]',
            },
            ...(env.NODE_ENV === 'development'
              ? { transport: { target: 'pino-pretty', options: { singleLine: true } } }
              : {}),
          },
        }),
      ],
      providers: [
        { provide: WORKER_ENV, useValue: env },
        { provide: SHEETS_READER, useFactory: () => createSheetsReader(env) },
        PrismaService,
        RedisService,
        HeartbeatService,
        FollowupQueue,
        FollowupProcessor,
        SyncProcessor,
        {
          provide: TELEGRAM_CLIENT,
          useFactory: () =>
            createTelegramClient(env, (message) => new Logger('TelegramClient').error(message)),
        },
        NotifyProcessor,
        TelegramPoller,
        {
          provide: PDF_CONVERTER,
          useFactory: () => new SofficeConverter({ bin: env.SOFFICE_BIN }),
        },
        TranscriptsProcessor,
        {
          provide: FILE_STORAGE,
          useFactory: () => {
            if (env.followupFiles?.driver === 'local') {
              new Logger('FollowupFiles').warn(
                'Files are in a local folder with a simulated virus scan',
              );
            }
            return createStorage(env.followupFiles);
          },
        },
        FollowupFilesTask,
        FollowupReleaseTask,
      ],
      exports: [WORKER_ENV, PrismaService, RedisService],
    };
  }
}
