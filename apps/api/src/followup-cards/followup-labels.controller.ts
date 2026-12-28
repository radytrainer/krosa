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
import { Throttle, type ThrottleOptions } from '../common/throttle.js';
import { CreateFollowupLabelDto, DeleteFollowupLabelQueryDto } from './followup-cards.dto.js';
import { FollowupLabelsService } from './followup-labels.service.js';

/** Every change of a label or of a card's labels shares this. */
const LABEL_LIMIT: ThrottleOptions = {
  bucket: 'followup-labels',
  perUser: { limit: 60, windowSeconds: 60 },
};

/** The contract, with every shape and error code: packages/shared/src/followup-cards.ts. */
@ApiTags('admin: follow-up')
@ApiCookieAuth()
@RequirePermission('followup.labels')
@Controller('admin/followup')
export class FollowupLabelsController {
  constructor(private readonly labels: FollowupLabelsService) {}

  /** Names no student, so it is not audited as a view. */
  @Get('labels')
  @RequirePermission('followup.read')
  list() {
    return this.labels.list();
  }

  @Post('labels')
  @Throttle(LABEL_LIMIT)
  create(@Body() dto: CreateFollowupLabelDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.labels.create(dto, user, requestMeta(req));
  }

  @Delete('labels/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(LABEL_LIMIT)
  async delete(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DeleteFollowupLabelQueryDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.labels.delete(id, query.cards, user, requestMeta(req));
  }

  @Put('cards/:id/labels/:labelId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(LABEL_LIMIT)
  async addToCard(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('labelId', ParseUUIDPipe) labelId: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.labels.addToCard(id, labelId, user, requestMeta(req));
  }

  @Delete('cards/:id/labels/:labelId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(LABEL_LIMIT)
  async removeFromCard(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('labelId', ParseUUIDPipe) labelId: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.labels.removeFromCard(id, labelId, user, requestMeta(req));
  }
}
