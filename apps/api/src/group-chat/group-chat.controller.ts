import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, RequirePermission } from '../auth/decorators.js';
import { requestMeta } from '../common/request-meta.js';
import { NoticePageQueryDto, SetGroupChatDto } from './group-chat.dto.js';
import { GroupChatService } from './group-chat.service.js';

/** A generation's Telegram group and its notices (docs/plan-group-chat-notifications.md). */
@ApiTags('admin: group chat')
@ApiCookieAuth()
@RequirePermission('notices.manage')
@Controller('admin')
export class GroupChatController {
  constructor(private readonly groupChat: GroupChatService) {}

  @Get('generations/:id/chat')
  view(@Param('id', ParseUUIDPipe) id: string) {
    return this.groupChat.view(id);
  }

  /** A one-time code to type in the group. Returned once; never logged or audited. */
  @Post('generations/:id/chat/link-code')
  @HttpCode(HttpStatus.OK)
  linkCode(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.groupChat.createLinkCode(id, user, requestMeta(req));
  }

  @Delete('generations/:id/chat')
  unlink(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.groupChat.unlink(id, user, requestMeta(req));
  }

  @Put('generations/:id/chat')
  setEnabled(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetGroupChatDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.groupChat.setEnabled(id, dto.enabled, user, requestMeta(req));
  }

  @Post('generations/:id/chat/test')
  @HttpCode(HttpStatus.ACCEPTED)
  test(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.groupChat.requestTest(id, user, requestMeta(req));
  }

  @Get('generations/:id/chat/notifications')
  notices(@Param('id', ParseUUIDPipe) id: string, @Query() query: NoticePageQueryDto) {
    return this.groupChat.listNotices(id, query.page);
  }

  /** "Send release notice" / "Send update notice" for a fully released term. */
  @Post('terms/:id/notice')
  @HttpCode(HttpStatus.ACCEPTED)
  notice(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.groupChat.requestTermNotice(id, user, requestMeta(req));
  }
}
