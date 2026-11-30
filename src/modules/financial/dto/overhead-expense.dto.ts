import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

/** Money moving between owner and company is recorded, never counted as overhead. */
export const EXPENSE_ENTRY_TYPES = [
  'EXPENSE',
  'OWNER_CONTRIBUTION',
  'LOAN',
  'TRANSFER',
] as const;
export const EXPENSE_PAYMENT_STATUSES = ['PAID', 'UNPAID'] as const;

class OverheadExpenseFields {
  @IsOptional()
  @IsIn(EXPENSE_ENTRY_TYPES)
  entryType?: (typeof EXPENSE_ENTRY_TYPES)[number];

  @IsOptional()
  @IsDateString()
  expenseDate?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  vendor?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  paymentMethod?: string | null;

  @IsOptional()
  @IsIn(EXPENSE_PAYMENT_STATUSES)
  paymentStatus?: (typeof EXPENSE_PAYMENT_STATUSES)[number];

  @IsOptional()
  @IsBoolean()
  paidPersonally?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  receiptUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  notes?: string | null;
}

export class CreateOverheadExpenseDto extends OverheadExpenseFields {
  @IsString()
  name!: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount!: number;

  @IsString()
  frequency!: string; // "monthly", "yearly", "one-time" ("semi-annually" legacy)

  @IsString()
  category!: string;
}

export class UpdateOverheadExpenseDto extends OverheadExpenseFields {
  @IsString()
  @IsOptional()
  name?: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @IsOptional()
  amount?: number;

  @IsString()
  @IsOptional()
  frequency?: string;

  @IsString()
  @IsOptional()
  category?: string;
}
