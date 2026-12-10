import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../auth/decorators.js';
import { requestMeta } from '../common/request-meta.js';
import { IntegrationAuthService } from './integration-auth.service.js';
import { SkipOriginCheck } from './integration.decorators.js';
import { BotLoginDto, type BotLoginResponse } from './integration.dto.js';

/** Contract A2. The only route exempt from the Origin check: a server calls it, never a browser. */
@ApiTags('integration')
@Controller('integration/auth')
export class IntegrationAuthController {
  constructor(private readonly auth: IntegrationAuthService) {}

  @Post('login')
  @Public()
  @SkipOriginCheck()
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: 'A bot token, valid 90 days; shown once' })
  @ApiUnauthorizedResponse({ description: 'INVALID_CREDENTIALS' })
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
  login(@Body() dto: BotLoginDto, @Req() req: Request): Promise<BotLoginResponse> {
    return this.auth.login(dto, requestMeta(req));
  }
}
