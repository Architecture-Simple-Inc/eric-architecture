import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  PromotionLimitType,
  PromotionPricingType,
  PromotionType,
} from '@prisma/client';
import { AssetCropDto } from 'src/modules/media/dto/update-media-asset.dto';
import { DESCRIPTION_MAX } from '../promotions.constants';

const CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,23}$/;
const CODE_MESSAGE =
  'Code must be 2–24 characters: capital letters, numbers and hyphens (e.g. FOUNDING20).';

/**
 * Everything editable on a promotion. All optional on update; the service
 * decides which fields are still changeable given the promotion's state, and
 * checks completeness at publish time rather than on every draft save.
 */
export class UpdatePromotionDto {
  @IsOptional()
  @IsString()
  @Matches(CODE_PATTERN, { message: CODE_MESSAGE })
  code?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(DESCRIPTION_MAX)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  ctaLabel?: string;

  @IsOptional()
  @IsEnum(PromotionPricingType)
  pricingType?: PromotionPricingType;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  pricingValue?: number;

  /** What the offer applies to ("Design Services"); the price is added to it. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  summaryText?: string;

  @IsOptional()
  @IsBoolean()
  allowCodeStacking?: boolean;

  @IsOptional()
  @IsEnum(PromotionLimitType)
  limitType?: PromotionLimitType;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  quantityLimit?: number | null;

  @IsOptional()
  @IsDateString()
  startsAt?: string | null;

  @IsOptional()
  @IsDateString()
  endsAt?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  termsText?: string;

  /** The promotion described on the View Details card, above the terms. */
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  detailsText?: string;

  @IsOptional()
  @IsUUID()
  productId?: string | null;
}

export class CreatePromotionDto extends UpdatePromotionDto {
  @IsEnum(PromotionType)
  type: PromotionType;

  @IsString()
  @Matches(CODE_PATTERN, { message: CODE_MESSAGE })
  declare code: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  declare name: string;
}

export class SetFeaturedPromotionDto {
  /** Null takes the current promotion off the homepage. */
  @IsOptional()
  @IsUUID()
  promotionId: string | null;
}

export class PromotionImageCropDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => AssetCropDto)
  crop: AssetCropDto | null;
}

export class ReviewCompleteDto {
  @IsBoolean()
  reviewComplete: boolean;
}

export class ListPromotionsQueryDto {
  @IsOptional()
  @IsString()
  archived?: string;
}
