import { ProductFulfillment, ShopItemType } from '@prisma/client';

/** Cloudinary folders. Direct uploads are signed for these and checked against them. */
export const CATALOG_FOLDERS = {
  productImages: 'catalog/products',
  productFiles: 'catalog/product-files',
  studioVideos: 'catalog/studio-videos',
  studioThumbnails: 'catalog/studio-thumbnails',
} as const;

/**
 * The license a plan buyer accepts before paying. Mirrors "Architectural
 * Plans - Single-Use Construction License" in the Copyright Licensing & Shop
 * Policy; a product may override it with its own text.
 */
export const DEFAULT_PLAN_LICENSE_TEXT = [
  'Each purchased plan package grants a limited, non-exclusive, non-transferable license to construct the building or complete configuration of buildings depicted in the plans one time, at one location. The license covers only the quantity, arrangement, and scope expressly shown in the purchased package.',
  'Purchasers may print, reproduce, and share drawings as reasonably necessary for professional review, coordination, permitting, bidding, and construction of the authorized project. Multiple copies for that project do not constitute additional uses.',
  'Plans may not be used for subsequent construction, additional buildings, or construction at another location without a separate license. Resale, sublicensing, and distribution unrelated to the authorized project are prohibited. Copyright remains with Architecture Simple.',
  'Unless otherwise specified, shop plans are generic, not site-specific, and do not include project-specific professional services. Purchasers must obtain all professional review, adaptation, engineering, permits, approvals, and other services legally required for their projects.',
].join('\n\n');

/**
 * Whether buying this item means accepting the single-construction-use plan
 * license. Plans always do; merchandise never does (whatever the flag says —
 * a T-shirt has nothing to license); other digital items follow the flag.
 */
export function licenseRequired(
  itemType: ShopItemType,
  requiresLicense: boolean,
): boolean {
  if (itemType === ShopItemType.PLANS) return true;
  if (itemType === ShopItemType.MERCHANDISE) return false;
  return requiresLicense;
}

export function defaultFulfillment(itemType: ShopItemType): ProductFulfillment {
  return itemType === ShopItemType.MERCHANDISE
    ? ProductFulfillment.PHYSICAL
    : ProductFulfillment.DIGITAL;
}
