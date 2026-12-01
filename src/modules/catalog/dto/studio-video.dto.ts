import {
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  StudioVideoCategory,
  StudioVideoSource,
  StudioVideoStatus,
} from '@prisma/client';

/**
 * Puts a video on the home page. An uploaded video gives the second to take
 * the frame from; a linked one names one of the pictures it offers.
 */
export class FeatureStudioVideoDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  frameTime?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  frameUrl?: string;
}

export class CreateStudioVideoDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsEnum(StudioVideoCategory)
  category!: StudioVideoCategory;

  @IsEnum(StudioVideoSource)
  source!: StudioVideoSource;

  /** UPLOAD: the public ID Cloudinary returned for the direct upload. */
  @ValidateIf((o) => o.source === StudioVideoSource.UPLOAD)
  @IsString()
  @MinLength(1)
  videoPublicId?: string;

  /** LINK: a YouTube, Vimeo or direct video URL. */
  @ValidateIf((o) => o.source === StudioVideoSource.LINK)
  @IsUrl({ protocols: ['https', 'http'], require_protocol: true })
  externalUrl?: string;

  @IsOptional()
  @IsEnum(StudioVideoStatus)
  status?: StudioVideoStatus;

  @IsOptional()
  @IsInt()
  displayOrder?: number;

  @IsOptional()
  @IsDateString()
  uploadDate?: string;
}

export class UpdateStudioVideoDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsEnum(StudioVideoCategory)
  category?: StudioVideoCategory;

  /** Changing source requires the matching field below. */
  @IsOptional()
  @IsEnum(StudioVideoSource)
  source?: StudioVideoSource;

  @IsOptional()
  @IsString()
  @MinLength(1)
  videoPublicId?: string;

  @IsOptional()
  @IsUrl({ protocols: ['https', 'http'], require_protocol: true })
  externalUrl?: string;

  @IsOptional()
  @IsEnum(StudioVideoStatus)
  status?: StudioVideoStatus;

  @IsOptional()
  @IsInt()
  displayOrder?: number;

  @IsOptional()
  @IsDateString()
  uploadDate?: string;
}

export class StudioVideoQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsEnum(StudioVideoCategory)
  category?: StudioVideoCategory;

  @IsOptional()
  @IsIn(['order', 'newest', 'oldest', 'name-asc', 'name-desc'])
  sort?: 'order' | 'newest' | 'oldest' | 'name-asc' | 'name-desc';

  /** Admin listing only. */
  @IsOptional()
  @IsEnum(StudioVideoStatus)
  status?: StudioVideoStatus;
}

export class SignUploadDto {
  @IsIn(['studio-video', 'product-file'])
  kind!: 'studio-video' | 'product-file';
}
