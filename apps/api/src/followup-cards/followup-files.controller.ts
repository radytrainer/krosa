import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Injectable,
  Param,
  ParseUUIDPipe,
  PayloadTooLargeException,
  Post,
  Query,
  Req,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { FOLLOWUP_FILE_MAX_BYTES } from '@ssrs/shared';
import type { FileStorage } from '@ssrs/storage';
import type { Request } from 'express';
import { catchError, finalize, throwError, type Observable } from 'rxjs';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, RequirePermission } from '../auth/decorators.js';
import { attachmentDisposition } from '../common/content-disposition.js';
import { RateLimitedException } from '../common/rate-limited.exception.js';
import { requestMeta } from '../common/request-meta.js';
import { Throttle } from '../common/throttle.js';
import { fileTooLarge } from './followup-file-check.js';
import { UploadFollowupFileQueryDto } from './followup-cards.dto.js';
import { FOLLOWUP_STORAGE, FollowupFilesService, filesOff } from './followup-files.service.js';

const incomplete = () => new BadRequestException('The upload was not completed.');

/** Uploads in flight in this process: each keeps up to 10 MB in memory. */
const MAX_UPLOADS = 4;
const MAX_UPLOADS_PER_USER = 2;
const RETRY_SECONDS = 5;

/**
 * Around the upload itself. Before the body is read it refuses when files are off or too many
 * uploads are in flight. An upload counts until its answer is ready or its client is gone.
 */
@Injectable()
export class FollowupUploadInterceptor implements NestInterceptor {
  /** The user of each upload in flight. */
  private readonly uploads = new Map<Request, string>();

  constructor(@Inject(FOLLOWUP_STORAGE) private readonly storage: FileStorage | null) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!this.storage) throw filesOff();
    const req = context.switchToHttp().getRequest<Request>();
    // The client left while the guards ran: the parser would wait for a body that never comes.
    if (req.destroyed) throw incomplete();
    const userId = req.user?.userId ?? '';
    const own = [...this.uploads.values()].filter((id) => id === userId).length;
    if (this.uploads.size >= MAX_UPLOADS || own >= MAX_UPLOADS_PER_USER) {
      throw new RateLimitedException(RETRY_SECONDS);
    }
    this.uploads.set(req, userId);
    req.once('close', () => {
      // With the whole body here the work goes on without the client, and still counts.
      if (!req.complete) this.uploads.delete(req);
    });
    return next.handle().pipe(
      catchError((err: unknown) =>
        throwError(() => {
          if (err instanceof PayloadTooLargeException) return fileTooLarge();
          return req.destroyed && !req.complete ? incomplete() : err;
        }),
      ),
      finalize(() => this.uploads.delete(req)),
    );
  }
}

/** The contract, with every shape and error code: packages/shared/src/followup-cards.ts. */
@ApiTags('admin: follow-up')
@ApiCookieAuth()
@RequirePermission('followup.read')
@Controller('admin/followup')
export class FollowupFilesController {
  constructor(private readonly files: FollowupFilesService) {}

  @Get('cards/:id/files')
  list(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.files.list(id, user, requestMeta(req));
  }

  @Post('cards/:id/files')
  @RequirePermission('followup.files.upload')
  @Throttle({ bucket: 'followup-files', perUser: { limit: 20, windowSeconds: 60 } })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FollowupUploadInterceptor,
    FileInterceptor('file', {
      // One byte more: the parser already refuses a file of exactly the limit.
      limits: { fileSize: FOLLOWUP_FILE_MAX_BYTES + 1, files: 1, fields: 0 },
      defParamCharset: 'utf8',
    }),
  )
  upload(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: UploadFollowupFileQueryDto,
    @UploadedFile() file: { buffer: Buffer; originalname: string } | undefined,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    const replace = query.replace === 'true';
    if (!file || (replace && query.kind !== 'PHOTO')) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: file ? 'Only a photo can be replaced.' : 'Choose a file.',
      });
    }
    return this.files.upload(id, { kind: query.kind, replace }, file, user, requestMeta(req));
  }

  /** Shown on the card page, so it is audited as a view of the card, not as a download. */
  @Get('files/:id/photo')
  @RequirePermission('followup.files.download')
  async photo(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    const { file, stream } = await this.files.photo(id, user, requestMeta(req));
    return new StreamableFile(stream, {
      type: file.contentType,
      length: file.sizeBytes,
      disposition: 'inline',
    });
  }

  /** The photo on a board card: small, and like the board not audited. */
  @Get('files/:id/thumbnail')
  @RequirePermission('followup.files.download')
  async thumbnail(@Param('id', ParseUUIDPipe) id: string) {
    const bytes = await this.files.thumbnail(id);
    return new StreamableFile(bytes, {
      type: 'image/jpeg',
      length: bytes.length,
      disposition: 'inline',
    });
  }

  @Post('files/:id/download')
  @RequirePermission('followup.files.download')
  @HttpCode(HttpStatus.OK)
  download(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.files.download(id, user, requestMeta(req));
  }

  /** 404 unless the storage is a local folder: S3 answers the browser itself. */
  @Get('files/:id/content')
  @RequirePermission('followup.files.download')
  async content(@Param('id', ParseUUIDPipe) id: string) {
    const { file, stream } = await this.files.content(id);
    return new StreamableFile(stream, {
      type: file.contentType,
      length: file.sizeBytes,
      disposition: attachmentDisposition(file.fileName),
    });
  }

  @Delete('files/:id')
  @RequirePermission('followup.files.delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.files.delete(id, user, requestMeta(req));
  }

  @Post('files/:id/restore')
  @RequirePermission('followup.files.delete')
  @HttpCode(HttpStatus.OK)
  restore(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.files.restore(id, user, requestMeta(req));
  }
}
