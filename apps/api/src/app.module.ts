import { Module, type DynamicModule } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { AcademicModule } from './academic/academic.module.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { buildLoggerParams } from './common/logger.js';
import type { ApiEnv } from './config/env.js';
import { EnvModule } from './config/env.module.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { FollowupCardsModule } from './followup-cards/followup-cards.module.js';
import { GenerationsModule } from './generations/generations.module.js';
import { GroupChatModule } from './group-chat/group-chat.module.js';
import { TranscriptsModule } from './transcripts/transcripts.module.js';
import { HealthModule } from './health/health.module.js';
import { InfraModule } from './infra/infra.module.js';
import { IntegrationModule } from './integration/integration.module.js';
import { MonitoringModule } from './monitoring/monitoring.module.js';
import { ProgramsModule } from './programs/programs.module.js';
import { ResultsModule } from './results/results.module.js';
import { SheetMappingsModule } from './sheet-mappings/sheet-mappings.module.js';
import { SheetsSourcesModule } from './sheets-sources/sheets-sources.module.js';
import { SyncModule } from './sync/sync.module.js';
import { StudentsModule } from './students/students.module.js';
import { UsersModule } from './users/users.module.js';

@Module({})
export class AppModule {
  static forRoot(env: ApiEnv): DynamicModule {
    return {
      module: AppModule,
      imports: [
        EnvModule.forRoot(env),
        LoggerModule.forRoot(buildLoggerParams(env)),
        InfraModule,
        AuditModule,
        AuthModule,
        AcademicModule,
        HealthModule,
        GenerationsModule,
        GroupChatModule,
        StudentsModule,
        UsersModule,
        ResultsModule,
        ProgramsModule,
        SheetsSourcesModule,
        SheetMappingsModule,
        SyncModule,
        DashboardModule,
        MonitoringModule,
        TranscriptsModule,
        IntegrationModule,
        FollowupCardsModule,
      ],
    };
  }
}
