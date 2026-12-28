import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import {
  FOLLOWUP_CARD_STATUSES,
  FOLLOWUP_COMMENT_MAX,
  FOLLOWUP_FILE_KINDS,
  FOLLOWUP_REASON_MAX,
  type AssignFollowupTutorBody,
  type CreateFollowupCardBody,
  type FollowupCardStatus,
  type FollowupCommentBody,
  type FollowupFileKind,
  type MoveFollowupCardBody,
  type UpdateFollowupCardBody,
} from '@ssrs/shared';
import { IsIn, IsOptional, IsUUID, ValidateBy, ValidateIf } from 'class-validator';
import { Trim } from '../common/validation.js';
import { SearchStudentsQueryDto } from '../integration/integration.dto.js';

/** Not blank, at most `max` characters counted like PostgreSQL's char_length (code points). */
const TextUpTo = (max: number) =>
  ValidateBy({
    name: 'textUpTo',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' && value.length > 0 && [...value].length <= max,
      defaultMessage: (args) => `${args?.property} must be 1 to ${max} characters`,
    },
  });

/** The integration search's `q`: trimmed, NFC, 2 to 100 characters. */
export class FollowupSearchQueryDto extends PickType(SearchStudentsQueryDto, ['q'] as const) {}

export class UpdateFollowupCardDto implements UpdateFollowupCardBody {
  @ApiProperty({ minLength: 1, maxLength: FOLLOWUP_REASON_MAX, description: 'Plain text' })
  @Trim()
  @TextUpTo(FOLLOWUP_REASON_MAX)
  reason!: string;
}

export class CreateFollowupCardDto extends UpdateFollowupCardDto implements CreateFollowupCardBody {
  @ApiProperty()
  @IsUUID()
  studentId!: string;
}

export class MoveFollowupCardDto implements MoveFollowupCardBody {
  @ApiProperty({ enum: FOLLOWUP_CARD_STATUSES })
  @IsIn(FOLLOWUP_CARD_STATUSES)
  to!: FollowupCardStatus;
}

export class AssignFollowupTutorDto implements AssignFollowupTutorBody {
  @ApiProperty({ type: String, nullable: true, description: 'Null: no tutor' })
  @ValidateIf((dto: AssignFollowupTutorDto) => dto.tutorId !== null)
  @IsUUID()
  tutorId!: string | null;
}

export class FollowupCommentDto implements FollowupCommentBody {
  @ApiProperty({
    minLength: 1,
    maxLength: FOLLOWUP_COMMENT_MAX,
    description: 'Markdown: bold, italic, lists, line breaks and links',
  })
  @Trim()
  @TextUpTo(FOLLOWUP_COMMENT_MAX)
  body!: string;
}

export class UploadFollowupFileQueryDto {
  @ApiProperty({ enum: FOLLOWUP_FILE_KINDS })
  @IsIn(FOLLOWUP_FILE_KINDS)
  kind!: FollowupFileKind;

  @ApiPropertyOptional({
    enum: ['true', 'false'],
    description: 'A photo only: delete the current one',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  replace?: 'true' | 'false';
}
