import { PromotionPricingType, PromotionType } from '@prisma/client';

/**
 * The promotional price for a regular price, in cents. Never below zero —
 * a $2,500-off promotion on a $1,000 item makes it free, not negative.
 */
export function promotionalPriceCents(
  regularCents: number,
  pricingType: PromotionPricingType,
  value: number,
): number {
  let price: number;
  switch (pricingType) {
    case PromotionPricingType.FIXED_PRICE:
      price = Math.round(value * 100);
      break;
    case PromotionPricingType.PERCENT_OFF:
      price = regularCents - Math.round((regularCents * value) / 100);
      break;
    case PromotionPricingType.AMOUNT_OFF:
      price = regularCents - Math.round(value * 100);
      break;
  }
  return Math.max(0, Math.min(price, regularCents));
}

const usd = (amount: number) =>
  `$${amount.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;

/**
 * "15% off", "$2,500 off", or "$19,995" — the offer in a few words. The
 * admin's own wording (`custom`) wins when there is one.
 */
export function pricingSummary(
  type: PromotionType,
  pricingType: PromotionPricingType,
  value: number,
  custom?: string | null,
): string {
  if (custom?.trim()) return custom.trim();
  const subject =
    type === PromotionType.ARCHITECTURAL ? ' architectural services' : '';
  switch (pricingType) {
    case PromotionPricingType.FIXED_PRICE:
      return type === PromotionType.ARCHITECTURAL
        ? `Architectural Services for ${usd(value)}`
        : `Now ${usd(value)}`;
    case PromotionPricingType.PERCENT_OFF:
      return `${value}% off${subject}`;
    case PromotionPricingType.AMOUNT_OFF:
      return `${usd(value)} off${subject}`;
  }
}
