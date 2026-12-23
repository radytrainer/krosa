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
} from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, RequirePermission } from '../auth/decorators.js';
import { requestMeta } from '../common/request-meta.js';
import {
  CodeChangeQueryDto,
  CreateGenerationDto,
  DeleteGenerationDto,
  UpdateGenerationCodeDto,
  ListGenerationsQueryDto,
  ReleaseTermDto,
  UpdateGenerationDto,
  UpdateTermDto,
} from './generations.dto.js';
import { GenerationDeletionService } from './generation-deletion.service.js';
import { GenerationsService } from './generations.service.js';

@ApiTags('admin: generations')
@ApiCookieAuth()
@RequirePermission('generations.read')
@Controller('admin')
export class GenerationsController {
  constructor(
    private readonly generations: GenerationsService,
    private readonly deletion: GenerationDeletionService,
  ) {}

  @Get('generations')
  list(@Query() query: ListGenerationsQueryDto) {
    return this.generations.list(query);
  }

  @Post('generations')
  @RequirePermission('generations.manage')
  create(@Body() dto: CreateGenerationDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.generations.create(dto, user, requestMeta(req));
  }

  @Get('generations/:id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.generations.get(id);
  }

  @Patch('generations/:id')
  @RequirePermission('generations.manage')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGenerationDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.generations.update(id, dto, user, requestMeta(req));
  }

  /** What changing the code would do to the connected sheets (Active only). */
  @Get('generations/:id/code-change')
  @RequirePermission('generations.manage')
  codeChange(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CodeChangeQueryDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.generations.checkCodeChange(id, query.code, user);
  }

  @Patch('generations/:id/code')
  @RequirePermission('generations.manage')
  updateCode(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGenerationCodeDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.generations.updateCode(id, dto.code, user, requestMeta(req));
  }

  @Get('generations/:id/deletion-preview')
  @RequirePermission('generations.delete')
  deletionPreview(@Param('id', ParseUUIDPipe) id: string) {
    return this.deletion.preview(id);
  }

  /** Deletes an archived generation for good. Body: { confirmCode, password }. */
  @Delete('generations/:id')
  @RequirePermission('generations.delete')
  @HttpCode(HttpStatus.OK)
  delete(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeleteGenerationDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.deletion.delete(id, dto.confirmCode, dto.password, user, requestMeta(req));
  }

  @Post('generations/:id/archive')
  @RequirePermission('generations.manage')
  @HttpCode(HttpStatus.OK)
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.generations.setStatus(id, 'ARCHIVED', user, requestMeta(req));
  }

  @Post('generations/:id/activate')
  @RequirePermission('generations.manage')
  @HttpCode(HttpStatus.OK)
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.generations.setStatus(id, 'ACTIVE', user, requestMeta(req));
  }

  @Get('generations/:id/terms')
  terms(@Param('id', ParseUUIDPipe) id: string) {
    return this.generations.listTerms(id);
  }

  /** Shows (`visible: true`) or hides every subject of the term to students. */
  @Post('terms/:id/release')
  @RequirePermission('scores.release')
  @HttpCode(HttpStatus.OK)
  release(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReleaseTermDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.generations.setTermRelease(
      id,
      dto.visible,
      user,
      requestMeta(req),
      dto.notifyGroup ?? false,
    );
  }

  @Patch('terms/:id')
  @RequirePermission('generations.manage')
  updateTerm(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTermDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.generations.updateTerm(id, dto, user, requestMeta(req));
  }
}
