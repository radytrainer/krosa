import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Matches,
  Min,
} from 'class-validator';
import { CURSOR_MAX_LENGTH } from './integration-cursor.js';

/** Contract A8 limits. */
export const SEARCH_MAX_LIMIT = 20;
export const SYNC_MAX_LIMIT = 200;

export class BotLoginDto {
  @ApiProperty({ example: 'followup' })
  @IsString()
  @Length(1, 64)
  username!: string;

  @ApiProperty({ format: 'password' })
  @IsString()
  @Length(1, 256)
  password!: string;
}

/** Trimmed and NFC-normalised before the length check, so Khmer input compares as stored. */
const normaliseQuery = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.normalize('NFC').trim() : value;

export class SearchStudentsQueryDto {
  @ApiProperty({ minLength: 2, maxLength: 100, description: 'Part of a student ID or full name' })
  @Transform(normaliseQuery)
  @IsString()
  @Length(2, 100)
  q!: string;

  @ApiPropertyOptional({ minimum: 1, maximum: SEARCH_MAX_LIMIT, default: SEARCH_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(SEARCH_MAX_LIMIT)
  limit: number = SEARCH_MAX_LIMIT;
}

export class SyncStudentsQueryDto {
  @ApiPropertyOptional({ description: 'ISO 8601 time: only students changed after it' })
  @IsOptional()
  @IsISO8601({ strict: true })
  // A time zone is required (review N6): without one the instant would depend on the server.
  @Matches(/T.*(Z|[+-]\d{2}(:?\d{2})?)$/i, {
    message: 'updatedSince must include Z or a UTC offset',
  })
  updatedSince?: string;

  @ApiPropertyOptional({ description: 'nextCursor of the previous page' })
  @IsOptional()
  @IsString()
  @MaxLength(CURSOR_MAX_LENGTH)
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: SYNC_MAX_LIMIT, default: SYNC_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(SYNC_MAX_LIMIT)
  limit: number = SYNC_MAX_LIMIT;
}

/** Contract A3. */
export interface IntegrationStudent {
  studentId: string;
  fullName: string;
  firstName: string | null;
  lastName: string | null;
  gender: 'FEMALE' | 'MALE' | 'OTHER' | 'UNSPECIFIED';
  generationCode: string;
  currentTerm: { number: number } | null;
  class: string | null;
  program: { code: string; name: string } | null;
}

/** Contract A6 / A7. */
export interface IntegrationSyncStudent extends IntegrationStudent {
  studyStatus: 'ACTIVE' | 'WITHDRAWN' | 'DROPPED_OUT';
  updatedAt: string;
}

/** Contract A5. */
export interface IntegrationSubject {
  subjectCode: string;
  subjectName: string;
  status: 'COMPLETE' | 'INCOMPLETE';
  finalScore: string | null;
  grade: string | null;
}

export interface IntegrationStudentWithMarks extends IntegrationStudent {
  terms: { termNumber: number; subjects: IntegrationSubject[] }[];
}

export interface IntegrationSyncPage {
  students: IntegrationSyncStudent[];
  deleted: { studentId: string; deletedAt: string }[];
  nextCursor: string | null;
  syncedAt: string;
}

export interface BotLoginResponse {
  token: string;
  tokenType: 'Bearer';
  expiresAt: string;
}
