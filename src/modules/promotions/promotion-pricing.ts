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
 * The offer in a few words. The price is always in it; the admin's own words
 * (`subject`, e.g. "Design Services") name what it applies to:
 *
 *   fixed price   "Design Services for $5,000"
 *   percent off   "15% off Design Services"
 *   amount off    "$2,500 off Design Services"
 *
 * Without them: "Architectural Services for $5,000", "15% off architectural
 * services", or for the Shop "Now $19,995" / "15% off".
 */
export function pricingSummary(
  type: PromotionType,
  pricingType: PromotionPricingType,
  value: number,
  subject?: string | null,
): string {
  const own = subject?.trim();
  const fallback =
    type === PromotionType.ARCHITECTURAL ? 'architectural services' : '';
  switch (pricingType) {
    case PromotionPricingType.FIXED_PRICE:
      if (own) return `${own} for ${usd(value)}`;
      return type === PromotionType.ARCHITECTURAL
        ? `Architectural Services for ${usd(value)}`
        : `Now ${usd(value)}`;
    case PromotionPricingType.PERCENT_OFF:
      return `${value}% off ${own || fallback}`.trim();
    case PromotionPricingType.AMOUNT_OFF:
      return `${usd(value)} off ${own || fallback}`.trim();
  }
}
