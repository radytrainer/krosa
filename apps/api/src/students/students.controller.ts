import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOkResponse, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, RequirePermission } from '../auth/decorators.js';
import { requestMeta } from '../common/request-meta.js';
import { ResultsService } from '../results/results.service.js';
import {
  DeleteStudentDto,
  IssueCredentialsDto,
  ListStudentsQueryDto,
  StudentSyncDto,
  UpdateStudentNameDto,
  UpdateStudentStatusDto,
} from './students.dto.js';
import { StudentDeletionService } from './student-deletion.service.js';
import { StudentSyncService } from './student-sync.service.js';
import { StudentsService } from './students.service.js';
import { CREDENTIALS_LIMIT, Throttle } from '../common/throttle.js';

@ApiTags('admin: students')
@ApiCookieAuth()
@RequirePermission('students.read')
@Controller('admin/students')
export class StudentsController {
  constructor(
    private readonly students: StudentsService,
    private readonly results: ResultsService,
    private readonly deletion: StudentDeletionService,
    private readonly studentSync: StudentSyncService,
  ) {}

  @Get()
  list(@Query() query: ListStudentsQueryDto) {
    return this.students.list(query);
  }

  /**
   * Issues temporary passwords in bulk and downloads them as CSV. This is the only time the
   * passwords exist in plain text; the response is never cached (Cache-Control: no-store).
   */
  @Post('issue-credentials')
  @RequirePermission('users.credentials.issue')
  @Throttle(CREDENTIALS_LIMIT)
  @HttpCode(HttpStatus.OK)
  @ApiProduces('text/csv')
  @ApiOkResponse({
    description: 'CSV: student_id, student_name, class, temporary_password, expires_at',
  })
  async issueCredentials(
    @Body() dto: IssueCredentialsDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const result = await this.students.issueCredentials(dto, user, requestMeta(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.setHeader('X-Issued-Count', String(result.count));
    return result.csv;
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.students.get(id);
  }

  /** Whether the account may be deleted (created by mistake, never used), with counts. */
  @Get(':id/deletion-check')
  @RequirePermission('students.delete')
  deletionCheck(@Param('id', ParseUUIDPipe) id: string) {
    return this.deletion.check(id);
  }

  /** Deletes an unused student account for good. Body: { confirmStudentId }. */
  @Delete(':id')
  @RequirePermission('students.delete')
  @HttpCode(HttpStatus.OK)
  delete(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeleteStudentDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.deletion.delete(id, dto.confirmStudentId, user, requestMeta(req));
  }

  /**
   * "Sync this student" preview (decisions.md SS1–SS9): the marks and comments the term's ACTIVE
   * sheet would change for this student. Writes nothing. 10 per admin per minute.
   */
  @Post(':id/terms/:termId/sync-preview')
  @RequirePermission('students.sync_one')
  @HttpCode(HttpStatus.OK)
  syncPreview(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('termId', ParseUUIDPipe) termId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.studentSync.preview(id, termId, user);
  }

  /** Queues the confirmed student sync. Body: { changeHash } from the preview. */
  @Post(':id/terms/:termId/sync')
  @RequirePermission('students.sync_one')
  @HttpCode(HttpStatus.ACCEPTED)
  sync(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('termId', ParseUUIDPipe) termId: string,
    @Body() dto: StudentSyncDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.studentSync.start(id, termId, dto.changeHash, user, requestMeta(req));
  }

  /** Same shape as the student view, plus hidden offerings and withdrawn enrollments. */
  @Get(':id/results')
  getResults(@Param('id', ParseUUIDPipe) id: string) {
    return this.results.forAdmin(id);
  }

  /** Corrects a stored name (decisions.md RP8). Audited with the old and the new name. */
  @Patch(':id/name')
  @RequirePermission('students.manage')
  setName(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStudentNameDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.students.setName(id, dto, user, requestMeta(req));
  }

  /** Answers with the account only (decisions.md RO9): the Admin sees no academic profile. */
  @Patch(':id/status')
  @RequirePermission('users.manage')
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStudentStatusDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.students.setStatus(id, dto, user, requestMeta(req));
  }

  /** Returns the temporary password once. Responses are `Cache-Control: no-store`. */
  @Post(':id/reset-password')
  @RequirePermission('users.credentials.issue')
  @Throttle(CREDENTIALS_LIMIT)
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: '{ studentCode, temporaryPassword, expiresAt }; shown only once' })
  resetPassword(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.students.resetPassword(id, user, requestMeta(req));
  }
}
