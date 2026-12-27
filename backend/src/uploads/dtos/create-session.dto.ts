import { OWNER_UPLOAD_KEY_PATTERN } from "../owner-admission-replay";
import {
  IsString,
  IsInt,
  IsNumber,
  IsOptional,
  MaxLength,
  Min,
  Matches,
  Length,
  ValidateIf,
} from "class-validator";

export class CreateSessionDto {
  @IsString()
  @MaxLength(255)
  filename!: string;

  @IsNumber()
  @Min(1)
  totalSize!: number;

  @IsNumber()
  @Min(1)
  chunkSize!: number;

  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @Length(64, 64)
  @Matches(/^[0-9a-f]{64}$/)
  expectedSha256?: string;

  @IsOptional()
  @IsNumber()
  parentId?: number;

  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @Matches(OWNER_UPLOAD_KEY_PATTERN)
  requestKey?: string;

  @ValidateIf((_object,value)=>value!==undefined)
  @IsInt()
  @Min(1)
  replacementFileId?:number;

  @ValidateIf((_object,value)=>value!==undefined && value!==null)
  @IsString()
  @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  replacementGeneration?:string|null;
}
