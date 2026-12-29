import { Module } from '@nestjs/common';
import { StudentAccountsController } from './student-accounts.controller.js';
import { StudentAccountsService } from './student-accounts.service.js';
import { UsersController } from './users.controller.js';
import { UsersService } from './users.service.js';

@Module({
  controllers: [UsersController, StudentAccountsController],
  providers: [UsersService, StudentAccountsService],
  exports: [StudentAccountsService],
})
export class UsersModule {}
