import { Logger, Module } from '@nestjs/common';
import { createStorage } from '@ssrs/storage';
import { API_ENV, type ApiEnv } from '../config/env.js';
import { ResultsModule } from '../results/results.module.js';
import { FollowupCardsController } from './followup-cards.controller.js';
import { FollowupCardsService } from './followup-cards.service.js';
import { FollowupCommentsService } from './followup-comments.service.js';
import { FollowupFilesController } from './followup-files.controller.js';
import { FOLLOWUP_STORAGE, FollowupFilesService } from './followup-files.service.js';
import { FollowupLabelsController } from './followup-labels.controller.js';
import { FollowupLabelsService } from './followup-labels.service.js';
import { FollowupStudentsService } from './followup-students.service.js';
import { FollowupViewAudit } from './followup-view-audit.js';

/** The Follow-up boards inside SSRS. `../followup` is the separate outside integration. */
@Module({
  imports: [ResultsModule],
  controllers: [FollowupCardsController, FollowupFilesController, FollowupLabelsController],
  providers: [
    FollowupCardsService,
    FollowupCommentsService,
    FollowupFilesService,
    FollowupLabelsService,
    FollowupStudentsService,
    FollowupViewAudit,
    {
      provide: FOLLOWUP_STORAGE,
      useFactory: (env: ApiEnv) => {
        if (env.followupFiles?.driver === 'local') {
          new Logger('FollowupFiles').warn(
            'Files are in a local folder with a simulated virus scan',
          );
        }
        return createStorage(env.followupFiles);
      },
      inject: [API_ENV],
    },
  ],
})
export class FollowupCardsModule {}
