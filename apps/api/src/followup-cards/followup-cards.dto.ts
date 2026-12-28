import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import {
  FOLLOWUP_CARD_STATUSES,
  FOLLOWUP_FILE_KINDS,
  FOLLOWUP_LABEL_COLORS,
  FOLLOWUP_LABEL_NAME_MAX,
  FOLLOWUP_REASON_MAX,
  type AssignFollowupTutorBody,
  type CreateFollowupCardBody,
  type CreateFollowupLabelBody,
  type FollowupCardStatus,
  type FollowupFileKind,
  type FollowupLabelColor,
  type MoveFollowupCardBody,
  type UpdateFollowupCardBody,
} from '@ssrs/shared';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Matches, ValidateBy, ValidateIf } from 'class-validator';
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

/** Spaces of any kind become one space. Control and direction characters stay and are refused. */
const labelName = (value: unknown) =>
  typeof value === 'string'
    ? value
        .normalize('NFC')
        .replace(/[^\S\p{Cc}]+/gu, ' ')
        .trim()
    : value;

export class CreateFollowupLabelDto implements CreateFollowupLabelBody {
  @ApiProperty({ minLength: 1, maxLength: FOLLOWUP_LABEL_NAME_MAX, description: 'Plain text' })
  @Transform(({ value }: { value: unknown }) => labelName(value))
  @TextUpTo(FOLLOWUP_LABEL_NAME_MAX)
  // Direction marks would show the name in another order; the last part asks for a visible character.
  @Matches(
    /^(?=.*[\p{L}\p{N}\p{P}\p{S}])[^\p{Cc}\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]*$/u,
    {
      message: 'name must be plain text without control characters',
    },
  )
  name!: string;

  @ApiProperty({ enum: FOLLOWUP_LABEL_COLORS })
  @IsIn(FOLLOWUP_LABEL_COLORS)
  color!: FollowupLabelColor;
}

export class DeleteFollowupLabelQueryDto {
  @ApiProperty({ type: 'integer', minimum: 0, description: 'The number of cards the user saw' })
  // Digits only: Number() would read an empty value as 0.
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN,
  )
  @IsInt()
  cards!: number;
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
