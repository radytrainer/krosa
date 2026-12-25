import { Module } from '@nestjs/common';
import { ResultsModule } from '../results/results.module.js';
import { FollowupCardsController } from './followup-cards.controller.js';
import { FollowupCardsService } from './followup-cards.service.js';
import { FollowupCommentsService } from './followup-comments.service.js';
import { FollowupStudentsService } from './followup-students.service.js';
import { FollowupViewAudit } from './followup-view-audit.js';

/** The Follow-up boards inside SSRS. `../followup` is the separate outside integration. */
@Module({
  imports: [ResultsModule],
  controllers: [FollowupCardsController],
  providers: [
    FollowupCardsService,
    FollowupCommentsService,
    FollowupStudentsService,
    FollowupViewAudit,
  ],
})
export class FollowupCardsModule {}
