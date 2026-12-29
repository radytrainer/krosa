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
  Query,
  Req,
} from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, RequirePermission } from '../auth/decorators.js';
import { requestMeta } from '../common/request-meta.js';
import { CREDENTIALS_LIMIT, Throttle } from '../common/throttle.js';
import {
  CreateStaffDto,
  ListStaffQueryDto,
  UpdateStaffDto,
  UpdateStaffStatusDto,
} from './users.dto.js';
import { UsersService } from './users.service.js';

/** Staff accounts. A student's id is 404 here. */
@ApiTags('admin: users')
@ApiCookieAuth()
@RequirePermission('users.manage')
@Controller('admin/users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  list(@Query() query: ListStaffQueryDto, @CurrentUser() user: AuthUser) {
    return this.users.list(query, user);
  }

  /** Returns the temporary password once. Responses are `Cache-Control: no-store`. */
  @Post()
  @Throttle(CREDENTIALS_LIMIT)
  create(@Body() dto: CreateStaffDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.users.create(dto, user, requestMeta(req));
  }

  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStaffDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.users.update(id, dto, user, requestMeta(req));
  }

  @Patch(':id/status')
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStaffStatusDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.users.setStatus(id, dto, user, requestMeta(req));
  }

  /** Returns the temporary password once. Responses are `Cache-Control: no-store`. */
  @Post(':id/reset-password')
  @Throttle(CREDENTIALS_LIMIT)
  @HttpCode(HttpStatus.OK)
  resetPassword(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.users.resetPassword(id, user, requestMeta(req));
  }
}
