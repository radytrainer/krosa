import { Module } from '@nestjs/common';
import { FollowupModule } from '../followup/followup.module.js';
import { GroupChatModule } from '../group-chat/group-chat.module.js';
import { SheetsSourcesModule } from '../sheets-sources/sheets-sources.module.js';
import { GenerationDeletionService } from './generation-deletion.service.js';
import { GenerationsController } from './generations.controller.js';
import { GenerationsService } from './generations.service.js';

@Module({
  imports: [GroupChatModule, SheetsSourcesModule, FollowupModule],
  controllers: [GenerationsController],
  providers: [GenerationsService, GenerationDeletionService],
  exports: [GenerationsService],
})
export class GenerationsModule {}
