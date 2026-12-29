import { Module } from '@nestjs/common';
import { AcademicModule } from '../academic/academic.module.js';
import { ResultsModule } from '../results/results.module.js';
import { SheetsSourcesModule } from '../sheets-sources/sheets-sources.module.js';
import { SyncModule } from '../sync/sync.module.js';
import { UsersModule } from '../users/users.module.js';
import { StudentsController } from './students.controller.js';
import { StudentDeletionService } from './student-deletion.service.js';
import { StudentSyncService } from './student-sync.service.js';
import { StudentsService } from './students.service.js';

@Module({
  imports: [ResultsModule, AcademicModule, SheetsSourcesModule, SyncModule, UsersModule],
  controllers: [StudentsController],
  providers: [StudentsService, StudentDeletionService, StudentSyncService],
  exports: [StudentsService],
})
export class StudentsModule {}
