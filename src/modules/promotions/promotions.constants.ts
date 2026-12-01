import { PromotionStatus, PromotionType } from '@prisma/client';

export const PROMOTION_IMAGE_FOLDER = 'promotions';

/** SiteSettings key holding the one promotion on the homepage. */
export const FEATURED_PROMOTION_KEY = 'homepage_featured_promotion_id';

/** Statuses a promotion may be published, featured or ended from. */
export const LIVE_STATUSES: PromotionStatus[] = [
  PromotionStatus.SCHEDULED,
  PromotionStatus.ACTIVE,
];

/** The homepage description stays short; detail belongs in the terms. */
export const DESCRIPTION_MAX = 280;

export const DEFAULT_CTA_LABEL: Record<PromotionType, string> = {
  ARCHITECTURAL: 'Start Your Project',
  SHOP: 'Shop Now',
};

/**
 * Standard rules for architectural promotions, from the client brief. The
 * editor starts from these and the architect may change them before
 * publishing.
 */
export const DEFAULT_ARCHITECTURAL_TERMS = [
  '1. All project submissions are subject to architect review and acceptance.',
  '2. Submitting a project does not guarantee acceptance or promotional eligibility.',
  '3. Discounts apply only to the agreed architectural services fee unless expressly stated otherwise.',
  '4. Permit fees, consultants, construction costs, and other third-party expenses are excluded unless expressly included.',
  '5. Additional services, scope changes, and contract amendments are excluded from the promotion unless otherwise specified.',
  '6. Promotions cannot be combined with other offers unless expressly permitted.',
  '7. Accepted promotional terms remain associated with the project after the promotion ends, subject to the executed agreement.',
].join('\n');

export const DEFAULT_SHOP_TERMS = [
  'Promotional pricing applies only while the promotion is active and, for quantity-limited offers, only until the promotional units are sold.',
  'The promotional price is confirmed at checkout. Regular pricing resumes automatically when the promotion ends.',
].join('\n');

/** "FOUNDING20" + 7 → "FOUNDING20-007". */
export function promotionIdentifier(code: string, sequence: number): string {
  return `${code}-${String(sequence).padStart(3, '0')}`;
}
