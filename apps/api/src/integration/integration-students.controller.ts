import { Controller, Get, Param, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { BotThrottleGuard, IntegrationAuditInterceptor } from './integration-request.js';
import { IntegrationStudentsService } from './integration-students.service.js';
import { Integration } from './integration.decorators.js';
import {
  SearchStudentsQueryDto,
  SyncStudentsQueryDto,
  type IntegrationStudent,
  type IntegrationStudentWithMarks,
  type IntegrationSyncPage,
  type IntegrationSyncStudent,
} from './integration.dto.js';

/**
 * Contract A4–A7 (docs/integration/follow-up-api.md). Bot bearer token only; every call is
 * rate-limited per bot and audited.
 */
@ApiTags('integration')
@ApiBearerAuth()
@Controller('integration')
@Integration()
@UseGuards(BotThrottleGuard)
@UseInterceptors(IntegrationAuditInterceptor)
export class IntegrationStudentsController {
  constructor(private readonly students: IntegrationStudentsService) {}

  @Get('generations/:generationCode/students')
  @ApiOkResponse({ description: 'ACTIVE students matching q (at most 20)' })
  async search(
    @Param('generationCode') generationCode: string,
    @Query() query: SearchStudentsQueryDto,
  ): Promise<{ students: IntegrationStudent[] }> {
    return { students: await this.students.search(generationCode, query.q, query.limit) };
  }

  @Get('generations/:generationCode/students/sync')
  @ApiOkResponse({ description: 'One page of the generation sync' })
  sync(
    @Param('generationCode') generationCode: string,
    @Query() query: SyncStudentsQueryDto,
  ): Promise<IntegrationSyncPage> {
    return this.students.sync(generationCode, query);
  }

  @Get('students/:studentId')
  @ApiOkResponse({ description: 'An ACTIVE student with released marks' })
  student(@Param('studentId') studentId: string): Promise<IntegrationStudentWithMarks> {
    return this.students.student(studentId);
  }

  @Get('students/:studentId/sync')
  @ApiOkResponse({ description: 'One student, any study status' })
  syncOne(@Param('studentId') studentId: string): Promise<IntegrationSyncStudent> {
    return this.students.syncOne(studentId);
  }
}
