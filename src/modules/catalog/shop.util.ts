import { randomBytes, timingSafeEqual } from 'crypto';
import { Prisma } from '@prisma/client';

/** Dollars (number or Decimal) to whole cents. */
export const toCents = (v: number | Prisma.Decimal | string) =>
  Math.round(Number(v) * 100);

/** Whole cents to a Decimal-safe dollar amount. */
export const fromCents = (c: number) => (c / 100).toFixed(2);

/** "AS-2026-00042" */
export const formatOrderNumber = (number: number, createdAt: Date) =>
  `AS-${createdAt.getUTCFullYear()}-${String(number).padStart(5, '0')}`;

export const newAccessToken = () => randomBytes(24).toString('hex');

/** Constant-time comparison, so a token cannot be guessed one character at a time. */
export function tokenMatches(expected: string, given: string | undefined) {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Split `total` cents across lines in proportion to their weights, giving the
 * rounding remainder to the largest line so the parts always add up exactly.
 */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (total <= 0 || sum <= 0) return weights.map(() => 0);
  const parts = weights.map((w) => Math.floor((total * w) / sum));
  const remainder = total - parts.reduce((a, b) => a + b, 0);
  const largest = weights.indexOf(Math.max(...weights));
  parts[largest] += remainder;
  return parts;
}

/** Stripe Tax product tax codes used when a product sets none of its own. */
export const TAX_CODES = {
  physical: 'txcd_99999999', // General - Tangible Goods
  digital: 'txcd_10000000', // General - Electronically Supplied Services
} as const;

const US_STATES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA',
  colorado: 'CO', connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC',
  florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL',
  indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA',
  maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
  mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV',
  'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY',
  'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK',
  oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT',
  virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI',
  wyoming: 'WY', 'puerto rico': 'PR', guam: 'GU', 'american samoa': 'AS',
  'u.s. virgin islands': 'VI', 'united states virgin islands': 'VI',
  'northern mariana islands': 'MP',
};

const CA_PROVINCES: Record<string, string> = {
  alberta: 'AB', 'british columbia': 'BC', manitoba: 'MB', 'new brunswick': 'NB',
  'newfoundland and labrador': 'NL', 'nova scotia': 'NS', ontario: 'ON',
  'prince edward island': 'PE', quebec: 'QC', saskatchewan: 'SK',
  'northwest territories': 'NT', nunavut: 'NU', yukon: 'YT',
};

/**
 * The state as Stripe Tax wants it: the ISO subdivision code for the US and
 * Canada ("California" -> "CA"), whatever was typed elsewhere. Strips the
 * " County" style suffixes some state lists add.
 */
export function stateCode(countryCode: string, state?: string | null) {
  if (!state) return undefined;
  const raw = state.trim();
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase();
  const key = raw.toLowerCase().replace(/\s+(state|province)$/, '');
  if (countryCode === 'US') return US_STATES[key] ?? raw;
  if (countryCode === 'CA') return CA_PROVINCES[key] ?? raw;
  return raw;
}

export interface StoredAddress {
  name?: string;
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode: string;
  country: string;
  countryCode: string;
}

/** Escape text going into an HTML email. */
export const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
