import { Module } from '@nestjs/common';
import { BotLoginLockout } from '../auth/login-lockout.js';
import { ResultsModule } from '../results/results.module.js';
import { IntegrationAuthController } from './integration-auth.controller.js';
import { IntegrationAuthService } from './integration-auth.service.js';
import { BotThrottleGuard, IntegrationAuditInterceptor } from './integration-request.js';
import { IntegrationStudentsController } from './integration-students.controller.js';
import { IntegrationStudentsService } from './integration-students.service.js';

/**
 * Part A of the Follow-up integration (decisions.md FU1–FU13). IntegrationTokenService lives in
 * AuthModule, because the global AuthGuard verifies bot tokens.
 */
@Module({
  imports: [ResultsModule],
  controllers: [IntegrationAuthController, IntegrationStudentsController],
  providers: [
    IntegrationAuthService,
    IntegrationStudentsService,
    BotLoginLockout,
    BotThrottleGuard,
    IntegrationAuditInterceptor,
  ],
})
export class IntegrationModule {}
