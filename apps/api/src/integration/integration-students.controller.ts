import {
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { API_ENV, type ApiEnv } from '../config/env.js';
import { IntegrationLogInterceptor, KeyThrottleGuard } from './integration-request.js';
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
 * SITS uses the two sync routes (docs/integration/sits-student-sync.md); the other two are older
 * (docs/archive/follow-up-api.md A3, A4). Shared API key only; every call is
 * rate-limited per key and logged (one line, no database row).
 */
@ApiTags('integration')
@ApiBearerAuth()
@Controller('integration')
@Integration()
@UseGuards(KeyThrottleGuard)
@UseInterceptors(IntegrationLogInterceptor)
export class IntegrationStudentsController {
  constructor(
    private readonly students: IntegrationStudentsService,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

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

  /** The only integration route with marks: 404 unless INTEGRATION_STUDENT_RESULTS_ENABLED. */
  @Get('students/:studentId')
  @ApiOkResponse({ description: 'An ACTIVE student with released marks (off by default)' })
  async student(@Param('studentId') studentId: string): Promise<IntegrationStudentWithMarks> {
    if (!this.env.INTEGRATION_STUDENT_RESULTS_ENABLED) {
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Not found' });
    }
    return this.students.student(studentId);
  }

  @Get('students/:studentId/sync')
  @ApiOkResponse({ description: 'One student, any study status' })
  syncOne(@Param('studentId') studentId: string): Promise<IntegrationSyncStudent> {
    return this.students.syncOne(studentId);
  }
}
