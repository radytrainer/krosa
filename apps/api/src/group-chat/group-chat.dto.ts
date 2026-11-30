import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import { MAX_PAGE } from '../common/pagination.js';

export class SetGroupChatDto {
  @ApiProperty({ description: 'true turns notices on (needs a verified group), false off' })
  @IsBoolean()
  enabled!: boolean;
}

export class NoticePageQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: MAX_PAGE, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page: number = 1;
}
