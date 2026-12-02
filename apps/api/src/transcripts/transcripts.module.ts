import { Module } from '@nestjs/common';
import { SofficeConverter } from '@ssrs/transcript';
import { API_ENV, type ApiEnv } from '../config/env.js';
import { TranscriptQueueService } from './transcript-queue.service.js';
import { TranscriptsController } from './transcripts.controller.js';
import { PDF_CONVERTER, TranscriptsService } from './transcripts.service.js';

@Module({
  controllers: [TranscriptsController],
  providers: [
    TranscriptsService,
    TranscriptQueueService,
    {
      provide: PDF_CONVERTER,
      inject: [API_ENV],
      useFactory: (env: ApiEnv) => new SofficeConverter({ bin: env.SOFFICE_BIN }),
    },
  ],
})
export class TranscriptsModule {}
