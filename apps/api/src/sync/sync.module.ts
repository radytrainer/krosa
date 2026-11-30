import { Module } from '@nestjs/common';
import { GroupChatModule } from '../group-chat/group-chat.module.js';
import { SyncQueueService } from './sync-queue.service.js';
import { SyncController } from './sync.controller.js';
import { SyncService } from './sync.service.js';

@Module({
  imports: [GroupChatModule],
  controllers: [SyncController],
  providers: [SyncQueueService, SyncService],
  exports: [SyncQueueService, SyncService],
})
export class SyncModule {}
