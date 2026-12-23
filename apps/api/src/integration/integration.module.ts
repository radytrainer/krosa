import { Module } from '@nestjs/common';
import { ResultsModule } from '../results/results.module.js';
import { IntegrationLogInterceptor, KeyThrottleGuard } from './integration-request.js';
import { IntegrationStudentsController } from './integration-students.controller.js';
import { IntegrationStudentsService } from './integration-students.service.js';

/**
 * Part A of the Follow-up integration: read routes behind the shared API key. IntegrationAuth
 * lives in AuthModule, because the global AuthGuard checks the key.
 */
@Module({
  imports: [ResultsModule],
  controllers: [IntegrationStudentsController],
  providers: [IntegrationStudentsService, KeyThrottleGuard, IntegrationLogInterceptor],
})
export class IntegrationModule {}
