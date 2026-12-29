import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiAcceptedResponse, ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, RequirePermission } from '../auth/decorators.js';
import { PaginationQueryDto } from '../common/pagination.js';
import { requestMeta } from '../common/request-meta.js';
import {
  ListSyncErrorsQueryDto,
  ListSyncJobsQueryDto,
  RequestSyncDto,
  SyncPlanQueryDto,
} from './sync.dto.js';
import { SyncService } from './sync.service.js';

@ApiTags('admin: synchronization')
@ApiCookieAuth()
@RequirePermission('sync.read')
@Controller('admin')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Post('sync')
  @RequirePermission('sync.run')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ description: '{ jobId } — poll GET /admin/sync/:jobId for progress' })
  request(@Body() dto: RequestSyncDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    // Releasing with a sync is a release: it needs that permission too.
    if (dto.releaseAfterSync && !user.permissions.has('scores.release')) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Access denied' });
    }
    return this.sync.request(dto, user, requestMeta(req));
  }

  @Get('sync')
  list(@Query() query: ListSyncJobsQueryDto) {
    return this.sync.list(query);
  }

  /** Generation and Term options for the sync form. */
  @Get('sync/targets')
  targets() {
    return this.sync.targets();
  }

  /** The workbooks a Sync Center sync would cover, with their release state. Changes nothing. */
  @Get('sync/plan')
  plan(@Query() query: SyncPlanQueryDto) {
    return this.sync.plan(query);
  }

  @Get('sync/:jobId')
  get(@Param('jobId', ParseUUIDPipe) jobId: string) {
    return this.sync.get(jobId);
  }

  @Get('sync/:jobId/errors')
  errors(@Param('jobId', ParseUUIDPipe) jobId: string, @Query() query: ListSyncErrorsQueryDto) {
    return this.sync.errors(jobId, query);
  }

  @Post('sync/:jobId/retry')
  @RequirePermission('sync.run')
  @HttpCode(HttpStatus.ACCEPTED)
  retry(
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.sync.retry(jobId, user, requestMeta(req));
  }

  @Get('sources/:id/sync-history')
  history(@Param('id', ParseUUIDPipe) sourceId: string, @Query() query: PaginationQueryDto) {
    return this.sync.sourceHistory(sourceId, query);
  }
}
