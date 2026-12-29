import { Controller, Get, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../auth/decorators.js';
import { StudentAccountsService } from './student-accounts.service.js';
import { ListStudentAccountsQueryDto } from './users.dto.js';

/** Student accounts for issuing passwords: identity, class and status, nothing academic. */
@ApiTags('admin: student accounts')
@ApiCookieAuth()
@RequirePermission('users.credentials.issue')
@Controller('admin/student-accounts')
export class StudentAccountsController {
  constructor(private readonly accounts: StudentAccountsService) {}

  @Get()
  list(@Query() query: ListStudentAccountsQueryDto) {
    return this.accounts.list(query);
  }

  /** The filter options: generations that have students, and their classes. */
  @Get('groups')
  groups() {
    return this.accounts.groups();
  }
}
