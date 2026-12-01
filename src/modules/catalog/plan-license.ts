import { PrismaService } from 'src/prisma/prisma.service';
import { DEFAULT_PLAN_LICENSE_TEXT } from './catalog.constants';

/**
 * SiteSettings key for the plan agreement the architect saved as the default
 * from the product form ("Save as default"). Absent until they do.
 */
export const PLAN_LICENSE_SETTING_KEY = 'shop_plan_license_text';

/**
 * The agreement a plan is sold under when its product carries no text of its
 * own: the one the architect last saved as the default, or the standard one.
 */
export async function defaultPlanLicenseText(
  prisma: Pick<PrismaService, 'siteSettings'>,
): Promise<string> {
  const row = await prisma.siteSettings.findUnique({
    where: { key: PLAN_LICENSE_SETTING_KEY },
  });
  return row?.value?.trim() || DEFAULT_PLAN_LICENSE_TEXT;
}

/** Text compared without regard to line endings or runs of spaces. */
export const sameLicenseText = (a: string, b: string) =>
  a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
