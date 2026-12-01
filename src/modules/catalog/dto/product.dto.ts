import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import {
  ProductFulfillment,
  ProductStatus,
  ShopItemType,
} from '@prisma/client';

export class ProductVariantDto {
  /** Present when editing an existing variant; absent for a new one. */
  @IsOptional()
  @IsUUID()
  id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  size?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  color?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  sku?: string | null;

  @IsInt()
  @Min(0)
  inventory!: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateProductDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @IsString()
  @MinLength(1)
  description!: string;

  @IsEnum(ShopItemType)
  itemType!: ShopItemType;

  /** Defaults from the item type: merchandise ships, the rest download. */
  @IsOptional()
  @IsEnum(ProductFulfillment)
  fulfillment?: ProductFulfillment;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.5) // Stripe's minimum charge in USD
  price!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  unitCost?: number;

  /** The Shop expense that bought the stock. Physical items only. */
  @IsOptional()
  @IsUUID()
  shopExpenseId?: string | null;

  // No status: a new product is always a draft, because its images and files
  // are uploaded after it exists. Publishing is an update once they are in.

  @IsOptional()
  @IsBoolean()
  requiresLicense?: boolean;

  @IsOptional()
  @IsString()
  licenseText?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  taxCode?: string | null;

  @IsOptional()
  @IsInt()
  displayOrder?: number;

  @IsOptional()
  @IsBoolean()
  isFeatured?: boolean;

  /** Physical products only. Omitted or empty creates one default variant. */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductVariantDto)
  variants?: ProductVariantDto[];
}

export class UpdateProductDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  description?: string;

  @IsOptional()
  @IsEnum(ShopItemType)
  itemType?: ShopItemType;

  @IsOptional()
  @IsEnum(ProductFulfillment)
  fulfillment?: ProductFulfillment;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.5)
  price?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  unitCost?: number;

  /** The Shop expense that bought the stock; null unlinks it. */
  @IsOptional()
  @IsUUID()
  shopExpenseId?: string | null;

  @IsOptional()
  @IsEnum(ProductStatus)
  status?: ProductStatus;

  @IsOptional()
  @IsBoolean()
  requiresLicense?: boolean;

  @IsOptional()
  @IsString()
  licenseText?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  taxCode?: string | null;

  @IsOptional()
  @IsInt()
  displayOrder?: number;

  @IsOptional()
  @IsBoolean()
  isFeatured?: boolean;

  /**
   * The full variant list. Variants missing from it are removed, or only
   * deactivated when an order already references them.
   */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductVariantDto)
  variants?: ProductVariantDto[];
}

export class RecordProductFileDto {
  @IsString()
  @MinLength(1)
  publicId!: string;

  @IsIn(['raw', 'image', 'video'])
  resourceType!: 'raw' | 'image' | 'video';

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  fileName!: string;
}

export class PlanLicenseDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60000)
  text!: string;
}

export class ReorderIdsDto {
  @IsArray()
  @IsUUID('all', { each: true })
  ids!: string[];
}

/** Public and admin listing filters. Query strings, so booleans stay strings. */
export class ProductQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsEnum(ShopItemType)
  itemType?: ShopItemType;

  @IsOptional()
  @IsIn(['newest', 'oldest', 'name-asc', 'name-desc', 'order'])
  sort?: 'newest' | 'oldest' | 'name-asc' | 'name-desc' | 'order';

  /** Admin listing only. */
  @IsOptional()
  @IsEnum(ProductStatus)
  status?: ProductStatus;

  @IsOptional()
  @Transform(({ obj }) => obj.featured === 'true' || obj.featured === true)
  @IsBoolean()
  featured?: boolean;
}
