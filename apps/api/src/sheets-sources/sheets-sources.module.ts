import { Module } from '@nestjs/common';
import { FollowupModule } from '../followup/followup.module.js';
import { GroupChatModule } from '../group-chat/group-chat.module.js';
import { sheetsReaderProvider, SHEETS_READER } from './sheets-reader.provider.js';
import { SheetsSourcesController } from './sheets-sources.controller.js';
import { SheetsSourcesService } from './sheets-sources.service.js';
import { SourceReleaseService } from './source-release.service.js';

@Module({
  imports: [GroupChatModule, FollowupModule],
  controllers: [SheetsSourcesController],
  providers: [sheetsReaderProvider, SheetsSourcesService, SourceReleaseService],
  exports: [SHEETS_READER, SheetsSourcesService],
})
export class SheetsSourcesModule {}
