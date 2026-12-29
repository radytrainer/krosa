import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { STAFF_ROLE_CODES, type StaffRoleCode } from '@ssrs/shared';
import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  ValidateIf,
  type ValidationOptions,
} from 'class-validator';
import { PaginationQueryDto } from '../common/pagination.js';
import { Trim } from '../common/validation.js';
import { STAFF_USERNAME_MESSAGE, STAFF_USERNAME_PATTERN } from './staff-account.js';

const ACCOUNT_STATUSES = ['PENDING', 'ACTIVE', 'DISABLED'] as const;
type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/** Control characters and zero-width characters: they cannot be seen. */
const VISIBLE = /^[^\p{Cc}\u200B-\u200D\u2060\uFEFF]+$/u;
const VISIBLE_MESSAGE: ValidationOptions = {
  message: 'displayName must not contain control or zero-width characters',
};
/** Left out is fine; null is not. */
const Optional = () => ValidateIf((_o: unknown, value: unknown) => value !== undefined);

export class ListStaffQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: 'Search by username or name' })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 100)
  q?: string;

  @ApiPropertyOptional({ enum: STAFF_ROLE_CODES })
  @IsOptional()
  @IsIn(STAFF_ROLE_CODES)
  role?: StaffRoleCode;

  @ApiPropertyOptional({ enum: ACCOUNT_STATUSES })
  @IsOptional()
  @IsIn(ACCOUNT_STATUSES)
  status?: AccountStatus;
}

export class CreateStaffDto {
  @ApiProperty({ example: 'coordinator1' })
  @Trim()
  @IsString()
  @Matches(STAFF_USERNAME_PATTERN, { message: `username: ${STAFF_USERNAME_MESSAGE}` })
  username!: string;

  @ApiProperty({ maxLength: 120 })
  @Trim()
  @IsString()
  @Length(1, 120)
  @Matches(VISIBLE, VISIBLE_MESSAGE)
  displayName!: string;

  @ApiProperty({ enum: STAFF_ROLE_CODES })
  @IsIn(STAFF_ROLE_CODES)
  role!: StaffRoleCode;
}

export class UpdateStaffDto {
  @ApiPropertyOptional({ maxLength: 120 })
  @Optional()
  @Trim()
  @IsString()
  @Length(1, 120)
  @Matches(VISIBLE, VISIBLE_MESSAGE)
  displayName?: string;

  @ApiPropertyOptional({ enum: STAFF_ROLE_CODES })
  @Optional()
  @IsIn(STAFF_ROLE_CODES)
  role?: StaffRoleCode;
}

export class UpdateStaffStatusDto {
  @ApiProperty({ enum: ['ACTIVE', 'DISABLED'] })
  @IsIn(['ACTIVE', 'DISABLED'])
  status!: 'ACTIVE' | 'DISABLED';
}

export class ListStudentAccountsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  generationId?: string;

  @ApiPropertyOptional({ description: 'The class as listed by /groups' })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 60)
  className?: string;

  @ApiPropertyOptional({ enum: ACCOUNT_STATUSES })
  @IsOptional()
  @IsIn(ACCOUNT_STATUSES)
  status?: AccountStatus;

  @ApiPropertyOptional({ description: 'Search by student ID or name' })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 100)
  q?: string;
}
