import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  STUDY_STATUS_REASON_MAX,
  TRANSCRIPT_CATEGORY_CODES,
  TRANSCRIPT_TEXT_MAX,
  type StudyStatus,
  type TranscriptCategory,
  type TranscriptFormat,
} from '@ssrs/shared';
import {
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { IsDateOnly, Trim } from '../common/validation.js';

export class UpdateTranscriptSettingsDto {
  @ApiPropertyOptional({ nullable: true, maxLength: TRANSCRIPT_TEXT_MAX })
  @IsOptional()
  @Trim()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(TRANSCRIPT_TEXT_MAX)
  signerName?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: TRANSCRIPT_TEXT_MAX })
  @IsOptional()
  @Trim()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(TRANSCRIPT_TEXT_MAX)
  signerTitle?: string | null;

  @ApiPropertyOptional({ maxLength: TRANSCRIPT_TEXT_MAX })
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, TRANSCRIPT_TEXT_MAX)
  place?: string;
}

export class UpdateOfferingTranscriptDto {
  @ApiPropertyOptional({ nullable: true, maxLength: TRANSCRIPT_TEXT_MAX })
  @IsOptional()
  @Trim()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(TRANSCRIPT_TEXT_MAX)
  transcriptTitle?: string | null;

  /** A decimal string, e.g. "1.5". Sending it (even unchanged) confirms the credits. */
  @ApiPropertyOptional({ example: '1.5' })
  @IsOptional()
  @IsString()
  @Matches(/^(?!0+(\.0)?$)\d{1,3}(\.\d)?$/, {
    message: 'credits must be a positive number with at most 1 decimal',
  })
  credits?: string;

  @ApiPropertyOptional({ nullable: true, enum: TRANSCRIPT_CATEGORY_CODES })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsIn(TRANSCRIPT_CATEGORY_CODES)
  category?: TranscriptCategory | null;
}

export class ExportTranscriptDto {
  @ApiProperty({ enum: ['DOCX', 'PDF'] })
  @IsIn(['DOCX', 'PDF'])
  format!: TranscriptFormat;

  /** yyyy-mm-dd; default today in Phnom Penh. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsDateOnly()
  issueDate?: string;
}

export class StudyStatusDto {
  @ApiProperty({ enum: ['ACTIVE', 'WITHDRAWN', 'DROPPED_OUT'] })
  @IsIn(['ACTIVE', 'WITHDRAWN', 'DROPPED_OUT'])
  status!: StudyStatus;

  /** Required unless ACTIVE. */
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsDateOnly()
  date?: string | null;

  /** Required unless ACTIVE; at most 200 characters. Never written to logs or audit. */
  @ApiPropertyOptional({ nullable: true, maxLength: STUDY_STATUS_REASON_MAX })
  @IsOptional()
  @Trim()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(STUDY_STATUS_REASON_MAX)
  reason?: string | null;
}
