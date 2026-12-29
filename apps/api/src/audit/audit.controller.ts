import { Controller, Get, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser, RequirePermission } from '../auth/decorators.js';
import { AuditLogService } from './audit-log.service.js';
import { ListAuditLogsQueryDto } from './audit.dto.js';

@ApiTags('admin: audit')
@ApiCookieAuth()
@RequirePermission('audit.read', 'audit.accounts.read')
@Controller('admin/audit-logs')
export class AuditController {
  constructor(private readonly logs: AuditLogService) {}

  /** With `audit.accounts.read` alone, account events only, whatever the filters say. */
  @Get()
  list(@Query() query: ListAuditLogsQueryDto, @CurrentUser() user: AuthUser) {
    return this.logs.list(query, user.permissions);
  }
}
