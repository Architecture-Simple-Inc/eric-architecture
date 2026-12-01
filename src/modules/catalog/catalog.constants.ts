import { ProductFulfillment, ShopItemType } from '@prisma/client';

/** Cloudinary folders. Direct uploads are signed for these and checked against them. */
export const CATALOG_FOLDERS = {
  productImages: 'catalog/products',
  productFiles: 'catalog/product-files',
  studioVideos: 'catalog/studio-videos',
  studioThumbnails: 'catalog/studio-thumbnails',
} as const;

/**
 * The plan agreement a buyer accepts before paying, shown under "Read
 * license" at checkout and copied onto the order line. It is what the product
 * form starts a new plan with, until the architect saves an edited version as
 * the default (see plan-license.ts); a product may also carry its own text.
 * Orders keep the text they were sold under.
 *
 * Its license, site-adaptation and professional-services sections follow the
 * Copyright Licensing & Shop Policy page; keep the two in step.
 */
export const DEFAULT_PLAN_LICENSE_TEXT = [
  'Architectural Plans - Licensing, Conditions & Professional Services Agreement',
  'Single-Use Construction License',
  'Each purchased plan package grants a limited, non-exclusive, non-transferable license to construct the building or complete configuration of buildings shown in the plans one time, at one location. The license covers only the number of buildings and scope expressly included in the purchased package.',
  'Permitted Use: Plans may be printed and shared with architects, engineers, contractors, and permitting authorities as needed for review, permitting, bidding, and construction of the authorized project. Such sharing does not grant recipients independent construction rights.',
  'Additional Construction: Each additional construction use, whether at the same or another location, requires a separate license from Architecture Simple Inc.',
  'Restrictions: Plans may not be resold, sublicensed, or distributed outside the authorized project. Modifying or adapting the plans does not grant additional construction rights.',
  'Ownership: All copyrights and intellectual property rights remain with Architecture Simple Inc.',
  "License Violations & Legal Action: Failure to comply with any provision of this Plan License Agreement constitutes a breach of the agreement and may subject the purchaser to legal action. Architecture Simple Inc. reserves the right to terminate the affected license and pursue all available legal remedies, including injunctive relief, monetary damages, and recovery of attorneys' fees and legal costs where permitted by law. Unauthorized construction, reproduction, distribution, or commercial use of the plans may also constitute copyright infringement.",
  'Plan Conditions & Site Adaptation',
  'Purchased plans represent the building design only. They are unstamped, unsealed, not site-specific, and not permit-ready.',
  "Site Conditions: Plans are not adapted to the purchaser's property, including zoning, setbacks, grading, soil conditions, utilities, drainage, or other site requirements, unless expressly stated.",
  'Code Compliance: Plans are intended to comply with the latest published edition of the International Building Code (IBC) identified in the purchased package, within the stated design scope. This does not include local municipal amendments, and jurisdiction-specific requirements.',
  'Design Corrections: If a purchaser identifies a potential error or omission in the original plans covered by the IBC, Architecture Simple will review the claim. Where a deficiency attributable to Architecture Simple is reasonably substantiated and falls within the original design scope and stated code basis, Architecture Simple will provide an appropriate correction to the digital plans at no additional charge. This excludes site-specific adaptations, state specific code changes, and revisions requested for personal preferences.',
  'Approval: Purchase does not guarantee that the design is suitable for a particular property or that a building permit will be approved.',
  'Professional Review & Additional Services',
  'Purchasers are responsible for obtaining all legally required professional reviews, site adaptations, engineering, permits, and approvals before construction.',
  'Professional Sealing: Where required by law, plans must be reviewed, adapted, signed, and sealed by an appropriately licensed professional.',
  'Services Not Included: Site adaptation, engineering, permit preparation, plan review responses, construction administration, and professional sealing are not included unless expressly stated.',
  'Additional Services: Architecture Simple may provide these services under a separate written professional services agreement. Purchasing plans alone does not establish an architect-client relationship.',
  'Indemnification & Liability',
  'To the extent permitted by law, purchasers agree to defend, indemnify, and hold harmless Architecture Simple Inc., its officers, directors, employees, and agents against third-party claims, damages, losses, and reasonable legal expenses arising from:',
  'Unauthorized construction, reproduction, or use beyond the purchased license.',
  'Modifications or adaptations made by purchasers or third parties.',
  'Failure to obtain required professional reviews, engineering, permits, or approvals.',
  "Site conditions, construction activities, or contractor errors outside Architecture Simple Inc's responsibility.",
  "This obligation does not apply to the extent a claim results from Architecture Simple Inc's negligence, professional misconduct, or other liability that cannot lawfully be excluded or transferred.",
  'Architecture Simple does not guarantee the suitability of generic plans for a particular project or jurisdiction. Nothing in this section limits non-waivable consumer rights or professional responsibilities imposed by applicable law.',
].join('\n\n');

/**
 * Whether buying this item means accepting the single-construction-use plan
 * license: plans only. Merchandise and other digital items have nothing to
 * license, whatever an older product's flag says.
 */
export function licenseRequired(itemType: ShopItemType): boolean {
  return itemType === ShopItemType.PLANS;
}

export function defaultFulfillment(itemType: ShopItemType): ProductFulfillment {
  return itemType === ShopItemType.MERCHANDISE
    ? ProductFulfillment.PHYSICAL
    : ProductFulfillment.DIGITAL;
}
