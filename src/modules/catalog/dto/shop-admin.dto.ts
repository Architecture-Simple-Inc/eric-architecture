import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ShopOrderStatus } from '@prisma/client';

export const SHOP_EXPENSE_CATEGORIES = [
  'MERCHANDISE',
  'PRODUCTION',
  'PACKAGING',
  'SHIPPING',
  'PAYMENT_PROCESSING',
  'OTHER',
] as const;

/** Either a calendar year or a custom from/to range (inclusive dates). */
export class OrderRangeQueryDto {
  @IsOptional()
  @Transform(({ value }) => (value === undefined || value === '' ? undefined : Number(value)))
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;
}

export class OrderListQueryDto extends OrderRangeQueryDto {
  @IsOptional()
  @IsEnum(ShopOrderStatus)
  status?: ShopOrderStatus;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class MarkShippedDto {
  @IsString()
  @MinLength(3)
  @MaxLength(100)
  trackingNumber!: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  carrier?: string;
}

export class ApproveRefundDto {
  /** Defaults to the amount requested. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount?: number;

  /** Put the order's physical items back into stock. */
  @IsOptional()
  @IsBoolean()
  restock?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}

export class RejectRefundDto {
  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  note!: string;
}

/** A refund (or cancellation) the studio starts itself. */
export class IssueRefundDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;

  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  reason!: string;

  @IsOptional()
  @IsBoolean()
  restock?: boolean;
}

export class CreateShopExpenseDto {
  @IsDateString()
  date!: string;

  @IsIn(SHOP_EXPENSE_CATEGORIES)
  category!: (typeof SHOP_EXPENSE_CATEGORIES)[number];

  @IsString()
  @MinLength(1)
  @MaxLength(300)
  description!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;
}

/** Corrects a Shop expense; only the fields given change. */
export class UpdateShopExpenseDto {
  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsIn(SHOP_EXPENSE_CATEGORIES)
  category?: (typeof SHOP_EXPENSE_CATEGORIES)[number];

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  description?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount?: number;
}
