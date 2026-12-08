import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
} from 'class-validator';
import { PaginationQueryDto } from '../common/pagination.js';
import { Trim } from '../common/validation.js';

/** The filter becomes a case-insensitive LIKE, where these three characters are special. */
const CLASS_NAME = /^[^%_\\]+$/;
const CLASS_NAME_MESSAGE = 'className must not contain %, _ or a backslash';

export class ListStudentsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  generationId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 60)
  @Matches(CLASS_NAME, { message: CLASS_NAME_MESSAGE })
  className?: string;

  @ApiPropertyOptional({
    description: 'Students enrolled in this term (class then means this term)',
  })
  @IsOptional()
  @IsUUID()
  termId?: string;

  @ApiPropertyOptional({ example: 'WEP', description: 'Program code, with or without a term' })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(2, 16)
  program?: string;

  @ApiPropertyOptional({ enum: ['PENDING', 'ACTIVE', 'DISABLED'] })
  @IsOptional()
  @IsEnum(['PENDING', 'ACTIVE', 'DISABLED'])
  status?: 'PENDING' | 'ACTIVE' | 'DISABLED';

  @ApiPropertyOptional({ description: 'Search by student ID or name' })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 100)
  q?: string;
}

/**
 * PATCH /admin/students/:id/name. Fields left out keep their value; null clears a first or last
 * name. With both a first and a last name and no full name, the full name is "FIRST LAST".
 */
export class UpdateStudentNameDto {
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 200 })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 200)
  firstName?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 200 })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 200)
  lastName?: string | null;

  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 200)
  fullName?: string;
}

export class UpdateStudentStatusDto {
  @ApiProperty({ enum: ['ACTIVE', 'DISABLED'] })
  @IsEnum(['ACTIVE', 'DISABLED'])
  status!: 'ACTIVE' | 'DISABLED';
}

export class IssueCredentialsDto {
  @ApiPropertyOptional({ type: [String], description: 'Specific students (max 500)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  studentIds?: string[];

  @ApiPropertyOptional({ description: 'All matching students of a generation' })
  @IsOptional()
  @IsUUID()
  generationId?: string;

  @ApiPropertyOptional({ description: 'Narrow a generation to one class' })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 60)
  @Matches(CLASS_NAME, { message: CLASS_NAME_MESSAGE })
  className?: string;

  @ApiPropertyOptional({
    default: true,
    description:
      'Only accounts without credentials. false also RESETS passwords of active accounts.',
  })
  @IsOptional()
  @IsBoolean()
  onlyPending?: boolean;
}

export class DeleteStudentDto {
  @ApiProperty({ description: 'The student ID, typed again to confirm (case-insensitive)' })
  @IsString()
  @Length(1, 100)
  confirmStudentId!: string;
}

/** Confirms a student sync preview: the hash of the changes the admin saw. */
export class StudentSyncDto {
  @ApiProperty({ description: 'changeHash of the confirmed preview (SHA-256, hex)' })
  @IsString()
  @Matches(/^[0-9a-f]{64}$/, { message: 'changeHash must be a preview change hash' })
  changeHash!: string;
}
