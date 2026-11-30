import { Module } from '@nestjs/common';
import { GroupChatController } from './group-chat.controller.js';
import { GroupChatService } from './group-chat.service.js';
import { NotifyQueueService } from './notify-queue.service.js';

@Module({
  controllers: [GroupChatController],
  providers: [GroupChatService, NotifyQueueService],
  exports: [GroupChatService, NotifyQueueService],
})
export class GroupChatModule {}
