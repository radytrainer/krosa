import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBody, ApiCookieAuth, ApiTags, type ApiBodyOptions } from '@nestjs/swagger';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, RequirePermission } from '../auth/decorators.js';
import { PaginationQueryDto } from '../common/pagination.js';
import { requestMeta } from '../common/request-meta.js';
import { Throttle, type ThrottleOptions } from '../common/throttle.js';
import {
  AssignFollowupTutorDto,
  FollowupEventsQueryDto,
  FollowupSearchQueryDto,
  MoveFollowupCardDto,
} from './followup-cards.dto.js';
import { FollowupCardsService } from './followup-cards.service.js';
import { FollowupCommentsService } from './followup-comments.service.js';
import { FollowupStudentsService } from './followup-students.service.js';

/** Checking a comment costs the server time: adding and editing share this. */
const COMMENT_LIMIT: ThrottleOptions = {
  bucket: 'followup-comments',
  perUser: { limit: 30, windowSeconds: 60 },
};

/** Adding a card and changing a reason: each earlier reason is kept for good. */
const REASON_LIMIT: ThrottleOptions = {
  bucket: 'followup-reasons',
  perUser: { limit: 30, windowSeconds: 60 },
};

/** `body: unknown`, not a DTO: only followup-doc.ts reads a document, which may be deeply nested. */
const DOC_SCHEMA = { type: 'object', description: 'FollowupDoc of @ssrs/shared' };
const DOC_BODY: ApiBodyOptions = {
  schema: { type: 'object', required: ['doc'], properties: { doc: DOC_SCHEMA } },
};
const CARD_BODY: ApiBodyOptions = {
  schema: {
    type: 'object',
    required: ['studentId', 'doc'],
    properties: { studentId: { type: 'string', format: 'uuid' }, doc: DOC_SCHEMA },
  },
};

/**
 * The contract, with every shape: packages/shared/src/followup-cards.ts. The routes of one card
 * that return its reason or comments are audited as `followup.card.viewed`.
 */
@ApiTags('admin: follow-up')
@ApiCookieAuth()
@RequirePermission('followup.read')
@Controller('admin/followup')
export class FollowupCardsController {
  constructor(
    private readonly cards: FollowupCardsService,
    private readonly comments: FollowupCommentsService,
    private readonly students: FollowupStudentsService,
  ) {}

  @Get('boards')
  boards() {
    return this.cards.boards();
  }

  @Get('boards/:generationId')
  board(@Param('generationId', ParseUUIDPipe) generationId: string) {
    return this.cards.board(generationId);
  }

  @Get('tutors')
  @RequirePermission('followup.tutor.assign')
  tutors() {
    return this.cards.tutors();
  }

  @Post('cards')
  @RequirePermission('followup.create')
  @Throttle(REASON_LIMIT)
  @ApiBody(CARD_BODY)
  create(@Body() body: unknown, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.cards.create(body, user, requestMeta(req));
  }

  @Get('cards/:id')
  card(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.cards.open(id, user, requestMeta(req));
  }

  @Patch('cards/:id')
  @RequirePermission('followup.edit')
  @Throttle(REASON_LIMIT)
  @ApiBody(DOC_BODY)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.cards.updateReason(id, body, user, requestMeta(req));
  }

  @Post('cards/:id/move')
  @RequirePermission('followup.move')
  @HttpCode(HttpStatus.OK)
  move(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MoveFollowupCardDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.cards.move(id, dto.to, user, requestMeta(req));
  }

  @Put('cards/:id/tutor')
  @RequirePermission('followup.tutor.assign')
  assignTutor(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignFollowupTutorDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.cards.assignTutor(id, dto.tutorId, user, requestMeta(req));
  }

  @Get('cards/:id/events')
  events(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: FollowupEventsQueryDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.cards.events(id, query, user, requestMeta(req));
  }

  @Get('cards/:id/comments')
  listComments(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PaginationQueryDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.comments.list(id, query, user, requestMeta(req));
  }

  @Post('cards/:id/comments')
  @RequirePermission('followup.comment')
  @Throttle(COMMENT_LIMIT)
  @ApiBody(DOC_BODY)
  addComment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.comments.add(id, body, user, requestMeta(req));
  }

  @Patch('comments/:id')
  @RequirePermission('followup.comment')
  @Throttle(COMMENT_LIMIT)
  @ApiBody(DOC_BODY)
  editComment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.comments.edit(id, body, user, requestMeta(req));
  }

  @Get('comments/:id/versions')
  versions(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.comments.versions(id, user, requestMeta(req));
  }

  @Get('students')
  @RequirePermission('students.search')
  search(@Query() query: FollowupSearchQueryDto, @CurrentUser() user: AuthUser) {
    return this.students.search(query.q, user);
  }

  @Get('students/:id')
  @RequirePermission('students.search')
  student(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.students.detail(id, user);
  }

  /** Released subjects only, whatever the role. */
  @Get('students/:id/results')
  @RequirePermission('students.search')
  results(@Param('id', ParseUUIDPipe) id: string) {
    return this.students.results(id);
  }

  @Get('student-syncs/:jobId')
  @RequirePermission('students.sync_one')
  syncJob(@Param('jobId', ParseUUIDPipe) jobId: string) {
    return this.students.syncJob(jobId);
  }
}
