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
  Put,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { SIGNATURE_MAX_BYTES, asciiFileName } from '@ssrs/shared';
import type { Request, Response } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, RequirePermission } from '../auth/decorators.js';
import { requestMeta } from '../common/request-meta.js';
import {
  ExportTranscriptDto,
  StudyStatusDto,
  UpdateOfferingTranscriptDto,
  UpdateTranscriptSettingsDto,
} from './transcripts.dto.js';
import { TranscriptsService } from './transcripts.service.js';

/** `attachment` with an ASCII fallback and the UTF-8 name (RFC 6266 / 5987); never cached. */
export function sendFile(res: Response, fileName: string, contentType: string): void {
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  res.setHeader('Content-Type', contentType);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${asciiFileName(fileName)}"; filename*=UTF-8''${encoded}`,
  );
  res.setHeader('Cache-Control', 'no-store');
}

/** Transcript export (docs/plan-transcript-export.md §6). Admins only; students see none of it. */
@ApiTags('admin: transcripts')
@ApiCookieAuth()
@RequirePermission('transcripts.read')
@Controller('admin')
export class TranscriptsController {
  constructor(private readonly transcripts: TranscriptsService) {}

  @Get('transcript-settings')
  settings() {
    return this.transcripts.getSettings();
  }

  @Put('transcript-settings')
  @RequirePermission('transcripts.manage')
  updateSettings(
    @Body() dto: UpdateTranscriptSettingsDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.transcripts.updateSettings(dto, user, requestMeta(req));
  }

  /** Multipart field `file`; the 1 MB limit is on the upload itself (413 above it). */
  @Put('transcript-settings/signature')
  @RequirePermission('transcripts.manage')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: SIGNATURE_MAX_BYTES, files: 1, fields: 0 } }),
  )
  setSignature(
    @UploadedFile() file: { buffer: Buffer } | undefined,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.transcripts.setSignature(file?.buffer, user, requestMeta(req));
  }

  @Get('transcript-settings/signature')
  async signature(@Res({ passthrough: true }) res: Response) {
    const png = await this.transcripts.getSignature();
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', 'inline; filename="signature.png"');
    return new StreamableFile(png);
  }

  @Delete('transcript-settings/signature')
  @RequirePermission('transcripts.manage')
  removeSignature(@CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.transcripts.removeSignature(user, requestMeta(req));
  }

  @Get('terms/:id/transcript-subjects')
  subjects(@Param('id', ParseUUIDPipe) id: string) {
    return this.transcripts.termSubjects(id);
  }

  @Post('terms/:id/transcript-subjects/copy-previous')
  @RequirePermission('transcripts.manage')
  @HttpCode(HttpStatus.OK)
  copyPrevious(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.transcripts.copyPrevious(id, user, requestMeta(req));
  }

  @Patch('offerings/:id/transcript')
  @RequirePermission('transcripts.manage')
  updateOffering(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOfferingTranscriptDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.transcripts.updateOfferingTranscript(id, dto, user, requestMeta(req));
  }

  @Patch('students/:id/study-status')
  @RequirePermission('students.manage')
  studyStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StudyStatusDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.transcripts.setStudyStatus(id, dto, user, requestMeta(req));
  }

  @Get('students/:id/transcript/check')
  studentCheck(@Param('id', ParseUUIDPipe) id: string) {
    return this.transcripts.studentCheck(id);
  }

  @Post('students/:id/transcript')
  @HttpCode(HttpStatus.OK)
  async exportStudent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExportTranscriptDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.transcripts.exportStudent(id, dto, user, requestMeta(req));
    sendFile(res, file.fileName, file.contentType);
    return new StreamableFile(file.bytes);
  }

  @Get('generations/:id/transcript/check')
  generationCheck(@Param('id', ParseUUIDPipe) id: string) {
    return this.transcripts.generationCheck(id);
  }

  @Post('generations/:id/transcript-exports')
  @HttpCode(HttpStatus.ACCEPTED)
  startExport(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExportTranscriptDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.transcripts.startGenerationExport(id, dto, user, requestMeta(req));
  }

  @Get('transcript-exports/:id')
  exportView(@Param('id', ParseUUIDPipe) id: string) {
    return this.transcripts.exportView(id);
  }

  @Get('transcript-exports/:id/download')
  async download(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.transcripts.download(id, user, requestMeta(req));
    sendFile(res, file.fileName, 'application/zip');
    return new StreamableFile(file.bytes);
  }
}
