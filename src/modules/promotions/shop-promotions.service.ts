import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  Prisma,
  PromotionLimitType,
  PromotionPricingType,
  PromotionStatus,
  PromotionType,
  ShopOrderStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { PromotionsService } from './promotions.service';
import { LIVE_STATUSES } from './promotions.constants';
import { pricingSummary, promotionalPriceCents } from './promotion-pricing';
import { formatOrderNumber } from '../catalog/shop.util';

/**
 * How long an unpaid checkout may hold promotional units before it is
 * cancelled and the units go back. Short, because while it is held nobody
 * else can buy at the offer price.
 */
export const PROMOTION_HOLD_MINUTES = 30;

type Db = PrismaService | Prisma.TransactionClient;

/** A product's live Shop promotion, as checkout and the storefront see it. */
export interface ShopOffer {
  promotionId: string;
  code: string;
  name: string;
  title: string;
  pricingType: PromotionPricingType;
  pricingValue: number;
  summary: string;
  regularCents: number;
  promoCents: number;
  allowCodeStacking: boolean;
  limitType: PromotionLimitType;
  /** Units still available at the offer price; null when not quantity-limited. */
  remaining: number | null;
  endsAt: Date | null;
  termsText: string;
  termsVersion: number | null;
}

/** Statuses that count as a completed sale for the dashboard's Results. */
const SOLD_STATUSES: ShopOrderStatus[] = [
  ShopOrderStatus.PAID,
  ShopOrderStatus.SHIPPED,
  ShopOrderStatus.DOWNLOADED,
  ShopOrderStatus.REFUND_REQUESTED,
  ShopOrderStatus.REFUNDED,
];

/**
 * Shop promotions at the till: which price applies, how many promotional
 * units are left, holding them through checkout, and counting them once paid.
 *
 * A promotional unit is "held" while the order it is in is PENDING_PAYMENT.
 * Units sold + units held may never exceed the limit; checkout checks that
 * under a row lock on the promotion, so two buyers cannot both take the last
 * one. Holds end when the order is paid (the unit becomes sold) or cancelled
 * (it goes back) — unpaid holds are cancelled after PROMOTION_HOLD_MINUTES.
 */
@Injectable()
export class ShopPromotionsService {
  private readonly logger = new Logger(ShopPromotionsService.name);

  constructor(
    private prisma: PrismaService,
    private promotions: PromotionsService,
  ) {}

  /** Live offers for these products, keyed by product id. */
  async offersFor(
    products: { id: string; price: Prisma.Decimal | number }[],
    db: Db = this.prisma,
  ): Promise<Map<string, ShopOffer>> {
    const offers = new Map<string, ShopOffer>();
    if (!products.length) return offers;
    const now = new Date();

    const promos = await db.promotion.findMany({
      where: {
        type: PromotionType.SHOP,
        status: PromotionStatus.ACTIVE,
        archivedAt: null,
        productId: { in: products.map((p) => p.id) },
        // The scheduler runs once a minute; the end time is the end time.
        OR: [{ endsAt: null }, { endsAt: { gt: now } }],
      },
      include: {
        termsVersions: { orderBy: { version: 'desc' }, take: 1 },
      },
    });
    if (!promos.length) return offers;

    const held = await this.heldUnits(
      db,
      promos.map((p) => p.id),
    );
    const priceOf = new Map(
      products.map((p) => [p.id, Math.round(Number(p.price) * 100)]),
    );

    for (const p of promos) {
      if (!p.productId || offers.has(p.productId)) continue;
      const regularCents = priceOf.get(p.productId) ?? 0;
      const value = Number(p.pricingValue);
      offers.set(p.productId, {
        promotionId: p.id,
        code: p.code,
        name: p.name,
        title: p.title,
        pricingType: p.pricingType,
        pricingValue: value,
        summary: pricingSummary(p.type, p.pricingType, value, p.summaryText),
        regularCents,
        promoCents: promotionalPriceCents(regularCents, p.pricingType, value),
        allowCodeStacking: p.allowCodeStacking,
        limitType: p.limitType,
        remaining:
          p.limitType === PromotionLimitType.QUANTITY && p.quantityLimit
            ? Math.max(0, p.quantityLimit - p.unitsSold - (held.get(p.id) ?? 0))
            : null,
        endsAt: p.limitType === PromotionLimitType.DATE_RANGE ? p.endsAt : null,
        termsText: p.termsVersions[0]?.text ?? p.termsText,
        termsVersion: p.termsVersions[0]?.version ?? null,
      });
    }
    return offers;
  }

  /** Promotional units in unpaid checkouts, per promotion. */
  private async heldUnits(db: Db, promotionIds: string[]) {
    const rows = await db.shopOrderItem.groupBy({
      by: ['promotionId'],
      where: {
        promotionId: { in: promotionIds },
        order: { status: ShopOrderStatus.PENDING_PAYMENT },
      },
      _sum: { quantity: true },
    });
    return new Map(
      rows
        .filter((r) => r.promotionId)
        .map((r) => [r.promotionId!, r._sum.quantity ?? 0]),
    );
  }

  /**
   * Inside the transaction that creates the order: lock each promotion the
   * bag is priced under and confirm the units are still there. Throws when a
   * promotion ended or its units were claimed since the bag was priced; the
   * buyer re-prices and sees the regular price.
   */
  async lockAndVerify(
    tx: Prisma.TransactionClient,
    claims: { promotionId: string; quantity: number; title: string }[],
  ) {
    const wanted = new Map<string, { quantity: number; title: string }>();
    for (const c of claims) {
      const prev = wanted.get(c.promotionId);
      wanted.set(c.promotionId, {
        quantity: (prev?.quantity ?? 0) + c.quantity,
        title: c.title,
      });
    }
    // Always lock in the same order, so two checkouts cannot deadlock.
    const ids = [...wanted.keys()].sort();
    for (const id of ids) {
      await tx.$queryRaw`SELECT id FROM promotions WHERE id = ${id} FOR UPDATE`;
    }
    if (!ids.length) return;

    const now = new Date();
    const promos = await tx.promotion.findMany({ where: { id: { in: ids } } });
    const held = await this.heldUnits(tx, ids);
    const gone = (title: string) =>
      new BadRequestException(
        `The promotional price for "${title}" is no longer available. Please review your bag — the regular price now applies.`,
      );

    for (const id of ids) {
      const p = promos.find((x) => x.id === id);
      const { quantity, title } = wanted.get(id)!;
      if (
        !p ||
        p.status !== PromotionStatus.ACTIVE ||
        p.archivedAt ||
        (p.endsAt && p.endsAt <= now)
      ) {
        throw gone(title);
      }
      if (p.limitType === PromotionLimitType.QUANTITY && p.quantityLimit) {
        const left = p.quantityLimit - p.unitsSold - (held.get(id) ?? 0);
        if (left < quantity) {
          if (left <= 0) throw gone(title);
          throw new BadRequestException(
            `Only ${left} left at the promotional price for "${title}". Please reduce the quantity.`,
          );
        }
      }
    }
  }

  /**
   * Count promotional units once an order is paid, inside markPaid's
   * transaction. Returns the promotions this sale used up, which are closed
   * here (restoring the regular price) and announced by afterSale.
   */
  async recordSale(
    tx: Prisma.TransactionClient,
    items: { promotionId: string | null; quantity: number }[],
  ): Promise<string[]> {
    const units = new Map<string, number>();
    for (const i of items) {
      if (i.promotionId)
        units.set(i.promotionId, (units.get(i.promotionId) ?? 0) + i.quantity);
    }
    const closed: string[] = [];
    for (const [id, qty] of units) {
      const p = await tx.promotion.update({
        where: { id },
        data: { unitsSold: { increment: qty } },
      });
      if (
        p.limitType === PromotionLimitType.QUANTITY &&
        p.quantityLimit &&
        p.unitsSold >= p.quantityLimit
      ) {
        if (p.unitsSold > p.quantityLimit) {
          // Only possible if a payment landed after its hold was released.
          this.logger.warn(
            `Promotion ${p.code} sold ${p.unitsSold} of ${p.quantityLimit} units`,
          );
        }
        const { count } = await tx.promotion.updateMany({
          where: { id, status: { in: LIVE_STATUSES } },
          data: {
            status: PromotionStatus.CLOSED,
            closedAt: new Date(),
            closedReason: 'LIMIT_REACHED',
          },
        });
        if (count) closed.push(id);
      }
    }
    return closed;
  }

  /** After the payment commits: homepage and notifications for sold-out promotions. */
  async afterSale(closedIds: string[]) {
    for (const id of closedIds) {
      await this.promotions.afterClosed(id);
      const p = await this.prisma.promotion.findUnique({
        where: { id },
        select: { name: true, code: true, quantityLimit: true },
      });
      if (p) {
        await this.promotions.notify(
          id,
          'Promotion sold out',
          `"${p.name}" (${p.code}) sold all ${p.quantityLimit} promotional units. The regular price now applies.`,
        );
      }
    }
  }

  /** Completed sales per Shop promotion, for the dashboard's Results column. */
  async salesCountsFor(promotionIds: string[]) {
    const map = new Map<string, number>();
    if (!promotionIds.length) return map;
    const orders = await this.prisma.shopOrder.findMany({
      where: {
        status: { in: SOLD_STATUSES },
        items: { some: { promotionId: { in: promotionIds } } },
      },
      select: { items: { select: { promotionId: true } } },
    });
    for (const id of promotionIds) map.set(id, 0);
    for (const o of orders) {
      for (const id of new Set(o.items.map((i) => i.promotionId))) {
        if (id && map.has(id)) map.set(id, map.get(id)! + 1);
      }
    }
    return map;
  }

  /** The orders a Shop promotion sold through, with its share of each. */
  async ordersFor(promotionId: string) {
    const orders = await this.prisma.shopOrder.findMany({
      where: {
        status: { in: [...SOLD_STATUSES, ShopOrderStatus.PENDING_PAYMENT] },
        items: { some: { promotionId } },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        number: true,
        createdAt: true,
        paidAt: true,
        status: true,
        customerName: true,
        email: true,
        grandTotal: true,
        refundedTotal: true,
        items: {
          where: { promotionId },
          select: {
            quantity: true,
            lineSubtotal: true,
            lineDiscount: true,
            promotionDiscount: true,
          },
        },
      },
    });
    return orders.map((o) => ({
      id: o.id,
      orderNumber: formatOrderNumber(o.number, o.createdAt),
      createdAt: o.createdAt,
      paidAt: o.paidAt,
      status: o.status,
      customerName: o.customerName,
      email: o.email,
      units: o.items.reduce((s, i) => s + i.quantity, 0),
      /** Promotional lines only, after any discount code, before tax. */
      revenue:
        o.items.reduce(
          (s, i) =>
            s +
            Math.round(Number(i.lineSubtotal) * 100) -
            Math.round(Number(i.lineDiscount) * 100),
          0,
        ) / 100,
      promotionDiscount:
        o.items.reduce(
          (s, i) => s + Math.round(Number(i.promotionDiscount) * 100),
          0,
        ) / 100,
      refunded: Number(o.refundedTotal) > 0,
    }));
  }
}
