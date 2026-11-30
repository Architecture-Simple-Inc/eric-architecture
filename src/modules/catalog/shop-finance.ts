import { PrismaClient } from '@prisma/client';
import { toCents } from './shop.util';

/**
 * The Shop's money for a period, as Finance books it.
 *
 * A plain function over Prisma rather than a service, so the Financials module
 * can call it without importing the Catalog module (and with it the payment
 * module) — Finance reads, the Shop writes, and neither depends on the other.
 *
 * Rules:
 * - An order belongs to the period it was **paid** in.
 * - Refunds are spread across the order proportionally (refunded ÷ total
 *   paid), so a refund reduces product revenue, shipping and sales tax by the
 *   same share. Cost of goods follows the same share, on the basis that
 *   refunded goods come back; Stripe keeps its fee on refunds, so the fee
 *   does not.
 * - Sales tax is a liability held for the state, never revenue.
 * - Cost of goods and Stripe fees come from the orders themselves. Manual
 *   ShopExpense rows are only for costs no order carries (production runs,
 *   bulk packaging), so nothing is counted twice.
 * - A ShopExpense linked to a product bought that product's stock (75
 *   T-shirts for $400). It is stock, not an expense: Shop Cost counts it as
 *   the items sell, through each order line's unit cost ($400 ÷ 75 = $5.33),
 *   and unsold items are not a cost yet. It is reported as `stockPurchases`
 *   and never added to Shop Cost as well.
 */
export interface ShopFinancials {
  orderCount: number;
  /** Product sales after discounts, before refunds. Excludes tax and shipping. */
  grossSales: number;
  /** Discount-code savings. */
  discounts: number;
  /**
   * What Shop promotions took off regular prices. Informational: orders are
   * already priced at the promotional price, so this is never subtracted
   * from sales again.
   */
  promotionDiscounts: number;
  /** Refunded product + shipping, excluding the tax refunded with them. */
  refunds: number;
  /** Shop Revenue: product sales after discounts and refunds, excluding tax. */
  revenue: number;
  /** Shipping charged, after refunds. Tracked apart from product revenue. */
  shippingRevenue: number;
  /** Held for the state; a liability, not revenue. */
  salesTaxCollected: number;
  cost: {
    goods: number;
    processingFees: number;
    /** Shop expenses not linked to a product's stock. */
    expenses: number;
    total: number;
  };
  /**
   * Stock bought in the period (Shop expenses linked to a product).
   * Informational: it reaches Shop Cost through cost of goods as items sell.
   */
  stockPurchases: number;
  /** Shop Revenue + shipping − Shop Cost. */
  profit: number;
  /** Money in from customers, and money sent back to them. */
  paymentsReceived: number;
  refundsPaid: number;
}

type Db = Pick<PrismaClient, 'shopOrder' | 'shopExpense'>;

export async function computeShopFinancials(
  prisma: Db,
  range: { from?: Date; to?: Date },
): Promise<ShopFinancials> {
  const between = {
    ...(range.from ? { gte: range.from } : {}),
    ...(range.to ? { lte: range.to } : {}),
  };

  const expenseDates = range.from || range.to ? { date: between } : {};
  const [orders, expenses, stock] = await Promise.all([
    prisma.shopOrder.findMany({
      where: { paidAt: { not: null, ...between } },
      select: {
        subtotal: true,
        discountTotal: true,
        promotionDiscountTotal: true,
        shippingTotal: true,
        taxTotal: true,
        grandTotal: true,
        refundedTotal: true,
        costTotal: true,
        stripeFee: true,
      },
    }),
    prisma.shopExpense.aggregate({
      where: { ...expenseDates, products: { none: {} } },
      _sum: { amount: true },
    }),
    prisma.shopExpense.aggregate({
      where: { ...expenseDates, products: { some: {} } },
      _sum: { amount: true },
    }),
  ]);

  let grossSales = 0;
  let discounts = 0;
  let promotionDiscounts = 0;
  let refunds = 0;
  let revenue = 0;
  let shipping = 0;
  let tax = 0;
  let goods = 0;
  let fees = 0;
  let paymentsReceived = 0;
  let refundsPaid = 0;

  for (const o of orders) {
    const grand = toCents(o.grandTotal);
    const refunded = Math.min(toCents(o.refundedTotal), grand);
    const kept = grand > 0 ? 1 - refunded / grand : 1;

    const net = toCents(o.subtotal) - toCents(o.discountTotal);
    const ship = toCents(o.shippingTotal);

    grossSales += net;
    discounts += toCents(o.discountTotal);
    promotionDiscounts += toCents(o.promotionDiscountTotal);
    revenue += Math.round(net * kept);
    shipping += Math.round(ship * kept);
    refunds += Math.round((net + ship) * (1 - kept));
    tax += Math.round(toCents(o.taxTotal) * kept);
    goods += Math.round(toCents(o.costTotal) * kept);
    fees += toCents(o.stripeFee);
    paymentsReceived += grand;
    refundsPaid += refunded;
  }

  const expenseCents = toCents(expenses._sum.amount ?? 0);
  const costCents = goods + fees + expenseCents;
  const d = (c: number) => c / 100;

  return {
    orderCount: orders.length,
    grossSales: d(grossSales),
    discounts: d(discounts),
    promotionDiscounts: d(promotionDiscounts),
    refunds: d(refunds),
    revenue: d(revenue),
    shippingRevenue: d(shipping),
    salesTaxCollected: d(tax),
    cost: {
      goods: d(goods),
      processingFees: d(fees),
      expenses: d(expenseCents),
      total: d(costCents),
    },
    stockPurchases: d(toCents(stock._sum.amount ?? 0)),
    profit: d(revenue + shipping - costCents),
    paymentsReceived: d(paymentsReceived),
    refundsPaid: d(refundsPaid),
  };
}
