import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { DiscountType } from '@prisma/client';

export class CartLineDto {
  @IsUUID()
  productId!: string;

  @IsOptional()
  @IsUUID()
  variantId?: string | null;

  @IsInt()
  @Min(1)
  @Max(20)
  quantity!: number;
}

export class AddressDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  line1!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  line2?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  city!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  state?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(20)
  postalCode!: string;

  /** Display name, e.g. "United States". */
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  country!: string;

  /** ISO 3166-1 alpha-2, e.g. "US". Stripe Tax needs it. */
  @IsString()
  @Length(2, 2)
  @Matches(/^[A-Z]{2}$/)
  countryCode!: string;
}

export class QuoteDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CartLineDto)
  items!: CartLineDto[];

  @IsOptional()
  @IsString()
  @MaxLength(40)
  discountCode?: string;

  /** When present, tax is calculated for it. */
  @IsOptional()
  @ValidateNested()
  @Type(() => AddressDto)
  taxAddress?: AddressDto;
}

export class CheckoutDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CartLineDto)
  items!: CartLineDto[];

  @IsEmail()
  @MaxLength(200)
  email!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  firstName!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  lastName!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsBoolean()
  subscribeToUpdates?: boolean;

  /** Required when the bag holds anything physical. */
  @IsOptional()
  @ValidateNested()
  @Type(() => AddressDto)
  shippingAddress?: AddressDto;

  /** Omit to bill to the shipping address. Required for digital-only bags. */
  @IsOptional()
  @ValidateNested()
  @Type(() => AddressDto)
  billingAddress?: AddressDto;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  discountCode?: string;

  /** Products whose license the buyer ticked. Every licensed product must be here. */
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  acceptedLicenseProductIds?: string[];

  /**
   * An unpaid order this one replaces — the buyer closed the payment window
   * and changed their bag. It is cancelled so it does not linger.
   */
  @IsOptional()
  @IsUUID()
  replacesOrderId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  replacesOrderToken?: string;
}

export class RefundRequestDto {
  @IsString()
  @MinLength(5)
  @MaxLength(2000)
  reason!: string;
}

export class OrderTokenQueryDto {
  @IsString()
  @MinLength(16)
  @MaxLength(100)
  token!: string;
}

export class CreateDiscountCodeDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{3,40}$/, {
    message: 'Code must be 3–40 letters, numbers, dashes or underscores.',
  })
  code!: string;

  @IsEnum(DiscountType)
  type!: DiscountType;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  value!: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsString()
  startsAt?: string | null;

  @IsOptional()
  @IsString()
  expiresAt?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  maxRedemptions?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  minSubtotal?: number | null;
}

export class UpdateDiscountCodeDto {
  @IsOptional()
  @IsEnum(DiscountType)
  type?: DiscountType;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  value?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsString()
  startsAt?: string | null;

  @IsOptional()
  @IsString()
  expiresAt?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  maxRedemptions?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  minSubtotal?: number | null;
}
