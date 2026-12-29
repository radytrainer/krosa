import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Length, Max, MaxLength, Min } from 'class-validator';

/** Contract A7 limits. */
export const SEARCH_MAX_LIMIT = 20;
export const SYNC_MAX_LIMIT = 200;
/** A cursor is the base64url of one student ID; anything longer is refused before decoding. */
export const CURSOR_MAX_LENGTH = 200;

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
  @ApiPropertyOptional({ description: 'nextCursor of the previous page' })
  /** `?cursor=` (blank, as in the contract example) is the first page. */
  @Transform(({ value }: { value: unknown }) => (value === '' ? undefined : value))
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

/** Contract A2. */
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

/** Contract A5 / A6. */
export interface IntegrationSyncStudent extends IntegrationStudent {
  studyStatus: 'ACTIVE' | 'WITHDRAWN' | 'DROPPED_OUT';
}

/** Contract A4. */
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
  nextCursor: string | null;
}
