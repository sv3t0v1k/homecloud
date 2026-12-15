import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { SHARE_COVER_MAX_INPUT_LENGTH } from "../share-appearance";

import { SHOWCASE_INTRO_MAX } from "../share-showcase";

export class CreateShareDto {
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  fileId!: number;

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  password?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(36500)
  expiresInDays?: number;

  /** null/undefined = unlimited. Must be a positive integer when provided. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  maxDownloads?: number | null;

  @IsOptional()
  @IsBoolean()
  isFolder?: boolean;

  @IsOptional()
  @IsBoolean()
  allowUpload?: boolean;

  @IsOptional()
  @IsBoolean()
  showcase?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(SHOWCASE_INTRO_MAX)
  showcaseIntro?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483647)
  showcaseFeaturedFileId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(SHARE_COVER_MAX_INPUT_LENGTH)
  coverImage?: string;
}
