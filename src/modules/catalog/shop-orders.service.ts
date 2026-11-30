import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  Prisma,
  ProductFulfillment,
  RefundStatus,
  ShopOrderStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { CloudinaryStrategy } from 'src/upload/strategies/cloudinary.strategy';
import { StripeService } from '../payment/stripe.service';
import { ShopCheckoutService } from './shop-checkout.service';
import { ShopEmailsService } from './shop-emails.service';
import { formatOrderNumber, toCents, tokenMatches } from './shop.util';
import { PROMOTION_HOLD_MINUTES } from '../promotions/shop-promotions.service';
import { intentState, isClearing } from '../payment/payment-intent-state';

/** Physical items may be returned this many days after they ship. */
const RETURN_WINDOW_DAYS = 30;
/** Unpaid orders older than this are cancelled. */
const ABANDONED_AFTER_HOURS = 24;

const ORDER_INCLUDE = {
  items: {
    include: {
      product: {
        select: {
          slug: true,
          deletedAt: true,
          images: { orderBy: { order: 'asc' }, take: 1, select: { url: true } },
          files: {
            orderBy: { order: 'asc' },
            select: { id: true, fileName: true, size: true, format: true },
          },
        },
      },
    },
  },
  refundRequests: { orderBy: { createdAt: 'desc' } },
} satisfies Prisma.ShopOrderInclude;

type OrderWithItems = Prisma.ShopOrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

/** Orders whose files may be downloaded. */
const DOWNLOADABLE: ShopOrderStatus[] = [
  ShopOrderStatus.PAID,
  ShopOrderStatus.SHIPPED,
  ShopOrderStatus.DOWNLOADED,
];

@Injectable()
export class ShopOrdersService {
  private readonly logger = new Logger(ShopOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly cloudinary: CloudinaryStrategy,
    private readonly checkout: ShopCheckoutService,
    private readonly emails: ShopEmailsService,
  ) {}

  // ───────────────────────────────────────────── Access

  /** The order, if `token` is its secret. Same error either way, so ids cannot be probed. */
  private async findWithToken(orderId: string, token: string): Promise<OrderWithItems> {
    const order = await this.prisma.shopOrder.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order || !tokenMatches(order.accessToken, token)) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  async view(orderId: string, token: string) {
    return this.present(await this.findWithToken(orderId, token));
  }

  /** The PDF receipt, for whoever holds the order's link. Paid orders only. */
  async receiptPdf(orderId: string, token: string) {
    await this.findWithToken(orderId, token);
    const pdf = await this.emails.receiptPdf(orderId);
    if (!pdf) throw new NotFoundException('A receipt is available once the order is paid.');
    return pdf;
  }

  /**
   * Called by the confirmation page right after payment. The webhook normally
   * gets there first; this covers a webhook that is slow or not configured
   * locally, by asking Stripe directly.
   */
  async confirm(orderId: string, token: string) {
    const order = await this.findWithToken(orderId, token);
    const awaiting: ShopOrderStatus[] = [
      ShopOrderStatus.PENDING_PAYMENT,
      ShopOrderStatus.PAYMENT_PROCESSING,
      ShopOrderStatus.CANCELED,
    ];
    if (awaiting.includes(order.status) && order.stripePaymentIntentId) {
      const intent = await this.stripe.retrievePaymentIntent(order.stripePaymentIntentId);
      const state = intentState(intent);
      if (state === 'succeeded') {
        await this.checkout.markPaid(order.id, intent);
      } else if (isClearing(state)) {
        await this.checkout.markProcessing(order.id, intent);
      } else if (state === 'failed') {
        await this.checkout.markPaymentFailed(order.id, intent);
      }
    }
    return this.view(orderId, token);
  }

  /** Orders placed by this account, or with its verified email as a guest. */
  async mine(user: { id: string; email: string; emailVerified: boolean }) {
    const orders = await this.prisma.shopOrder.findMany({
      where: {
        status: { not: ShopOrderStatus.PENDING_PAYMENT },
        OR: [
          { userId: user.id },
          ...(user.emailVerified ? [{ email: user.email.toLowerCase() }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
      include: ORDER_INCLUDE,
    });
    return orders.map((o) => this.present(o));
  }

  // ───────────────────────────────────────────── Downloads

  /**
   * A five-minute link to one purchased file. Downloading is what makes a
   * digital item non-refundable, so it is recorded here.
   */
  async download(orderId: string, token: string, itemId: string, fileId: string) {
    const order = await this.findWithToken(orderId, token);
    if (!DOWNLOADABLE.includes(order.status)) {
      throw new ForbiddenException(
        order.status === ShopOrderStatus.REFUND_REQUESTED
          ? 'Downloads are paused while your refund request is reviewed.'
          : 'This order has no downloads available.',
      );
    }
    const item = order.items.find((i) => i.id === itemId);
    if (!item || item.fulfillment !== ProductFulfillment.DIGITAL || !item.productId) {
      throw new NotFoundException('Download not found');
    }
    const file = await this.prisma.productFile.findFirst({
      where: { id: fileId, productId: item.productId },
    });
    if (!file) throw new NotFoundException('Download not found');

    const url = this.cloudinary.privateDownloadUrl(file.publicId, {
      resourceType: file.resourceType,
      format: file.format,
      fileName: file.fileName.replace(/\.[^.]+$/, ''),
      expiresInSeconds: 300,
    });

    const now = new Date();
    const hasPhysical = order.items.some((i) => i.fulfillment === ProductFulfillment.PHYSICAL);
    await this.prisma.$transaction([
      this.prisma.shopOrderItem.update({
        where: { id: item.id },
        data: {
          downloadCount: { increment: 1 },
          ...(item.firstDownloadedAt ? {} : { firstDownloadedAt: now }),
        },
      }),
      this.prisma.shopOrder.update({
        where: { id: order.id },
        data: {
          ...(order.downloadedAt ? {} : { downloadedAt: now }),
          // A download-only order moves from Paid to Downloaded. One that also
          // ships keeps following the parcel (Paid → Shipped).
          ...(!hasPhysical && order.status === ShopOrderStatus.PAID
            ? { status: ShopOrderStatus.DOWNLOADED }
            : {}),
        },
      }),
    ]);

    return { url, fileName: file.fileName };
  }

  // ───────────────────────────────────────────── Refunds

  /**
   * What could be refunded right now, under the Shop Policy: physical items
   * within 30 days of shipping (or not yet shipped), digital items only if
   * never downloaded. Shipping comes back only if nothing has shipped yet.
   */
  refundEligibility(order: OrderWithItems) {
    const none = (reason: string) => ({ eligible: false, amount: 0, reason });

    if (order.refundRequests.some((r) => r.status === RefundStatus.PENDING)) {
      return none('A refund request for this order is being reviewed.');
    }
    if (!DOWNLOADABLE.includes(order.status)) {
      return none(
        order.status === ShopOrderStatus.REFUNDED
          ? 'This order has been refunded.'
          : 'This order is not eligible for a refund.',
      );
    }

    const shipped = Boolean(order.shippedAt);
    const windowOpen =
      !shipped ||
      Date.now() - order.shippedAt!.getTime() <= RETURN_WINDOW_DAYS * 86_400_000;

    let cents = 0;
    let blockedByDownload = false;
    for (const i of order.items) {
      const eligible =
        i.fulfillment === ProductFulfillment.PHYSICAL ? windowOpen : i.downloadCount === 0;
      if (i.fulfillment === ProductFulfillment.DIGITAL && i.downloadCount > 0) blockedByDownload = true;
      if (!eligible) continue;
      cents += toCents(i.lineSubtotal) - toCents(i.lineDiscount) + toCents(i.lineTax);
    }

    const hasPhysical = order.items.some((i) => i.fulfillment === ProductFulfillment.PHYSICAL);
    if (hasPhysical && !shipped) {
      // Nothing has left the studio, so shipping (and its tax) comes back too.
      const allLineTax = order.items.reduce((s, i) => s + toCents(i.lineTax), 0);
      cents += toCents(order.shippingTotal) + (toCents(order.taxTotal) - allLineTax);
    }

    // Never more than what was paid and not yet refunded.
    cents = Math.min(cents, toCents(order.grandTotal) - toCents(order.refundedTotal));

    if (cents <= 0) {
      return none(
        blockedByDownload
          ? 'Digital items are not refundable once downloaded.'
          : `Physical items can only be returned within ${RETURN_WINDOW_DAYS} days of delivery.`,
      );
    }
    return {
      eligible: true,
      amount: cents / 100,
      reason: blockedByDownload
        ? 'Downloaded items are not included in the refund amount.'
        : null,
    };
  }

  async requestRefund(orderId: string, token: string, reason: string) {
    const order = await this.findWithToken(orderId, token);
    const eligibility = this.refundEligibility(order);
    if (!eligibility.eligible) throw new BadRequestException(eligibility.reason);

    const created = await this.prisma.$transaction(async (tx) => {
      // Guard against two requests racing past the check above.
      const { count } = await tx.shopOrder.updateMany({
        where: { id: order.id, status: order.status },
        data: { status: ShopOrderStatus.REFUND_REQUESTED },
      });
      if (count === 0) return false;
      await tx.shopRefundRequest.create({
        data: {
          orderId: order.id,
          reason: reason.trim(),
          amount: eligibility.amount.toFixed(2),
          previousStatus: order.status,
        },
      });
      return true;
    });
    if (!created) throw new BadRequestException('This order changed. Please reload and try again.');

    await this.emails.sendRefundRequested(order.id, eligibility.amount, reason.trim());
    return this.view(orderId, token);
  }

  // ───────────────────────────────────────────── Housekeeping

  /** Cancel checkouts nobody paid for, so they do not clutter orders and reports. */
  @Cron(CronExpression.EVERY_HOUR)
  async cancelAbandoned() {
    const cutoff = new Date(Date.now() - ABANDONED_AFTER_HOURS * 3_600_000);
    const stale = await this.prisma.shopOrder.findMany({
      where: { status: ShopOrderStatus.PENDING_PAYMENT, createdAt: { lt: cutoff } },
      select: { id: true, stripePaymentIntentId: true },
      take: 200,
    });
    for (const o of stale) {
      if (o.stripePaymentIntentId) await this.stripe.cancelPaymentIntent(o.stripePaymentIntentId);
      await this.prisma.shopOrder.updateMany({
        where: { id: o.id, status: ShopOrderStatus.PENDING_PAYMENT },
        data: { status: ShopOrderStatus.CANCELED, canceledAt: new Date() },
      });
    }
    if (stale.length) this.logger.log(`Cancelled ${stale.length} abandoned shop checkout(s)`);
  }

  /**
   * Release promotional units held by checkouts nobody paid for. An unpaid
   * order holds its promotional units, so it is cancelled after
   * PROMOTION_HOLD_MINUTES rather than the usual day — but only once its
   * PaymentIntent is confirmed cancelled, so a buyer paying at that moment
   * keeps the units they are paying for.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async releasePromotionHolds() {
    const cutoff = new Date(Date.now() - PROMOTION_HOLD_MINUTES * 60_000);
    const stale = await this.prisma.shopOrder.findMany({
      where: {
        status: ShopOrderStatus.PENDING_PAYMENT,
        createdAt: { lt: cutoff },
        items: { some: { promotionId: { not: null } } },
      },
      select: { id: true, stripePaymentIntentId: true },
      take: 100,
    });
    let released = 0;
    for (const o of stale) {
      if (o.stripePaymentIntentId) {
        await this.stripe.cancelPaymentIntent(o.stripePaymentIntentId);
        const status = await this.stripe.getPaymentIntentStatus(o.stripePaymentIntentId);
        // Paid or paying after all (the webhook will complete it), or Stripe
        // could not be reached (try again next run).
        if (status !== 'canceled') continue;
      }
      const { count } = await this.prisma.shopOrder.updateMany({
        where: { id: o.id, status: ShopOrderStatus.PENDING_PAYMENT },
        data: { status: ShopOrderStatus.CANCELED, canceledAt: new Date() },
      });
      released += count;
    }
    if (released) {
      this.logger.log(`Released promotional units from ${released} unpaid checkout(s)`);
    }
  }

  // ───────────────────────────────────────────── Shape for the customer

  /** What the customer sees. No cost, fee, Stripe or storage identifiers. */
  present(order: OrderWithItems) {
    const paid = DOWNLOADABLE.includes(order.status);
    return {
      id: order.id,
      orderNumber: formatOrderNumber(order.number, order.createdAt),
      accessToken: order.accessToken,
      status: order.status,
      email: order.email,
      customerName: order.customerName,
      phone: order.phone,
      shippingAddress: order.shippingAddress,
      billingAddress: order.billingAddress,
      subtotal: Number(order.subtotal),
      discount: Number(order.discountTotal),
      discountCode: order.discountCodeText,
      promotionDiscount: Number(order.promotionDiscountTotal),
      shipping: Number(order.shippingTotal),
      tax: Number(order.taxTotal),
      total: Number(order.grandTotal),
      refunded: Number(order.refundedTotal),
      trackingNumber: order.trackingNumber,
      carrier: order.carrier,
      createdAt: order.createdAt,
      paidAt: order.paidAt,
      shippedAt: order.shippedAt,
      refundedAt: order.refundedAt,
      items: order.items.map((i) => ({
        id: i.id,
        title: i.title,
        itemType: i.itemType,
        fulfillment: i.fulfillment,
        size: i.size,
        color: i.color,
        unitPrice: Number(i.unitPrice),
        quantity: i.quantity,
        lineTotal: Number(i.lineSubtotal),
        // Bought at a Shop promotion's price: kept as it was at purchase.
        promotion: i.promotionId || i.promotionCode
          ? {
              code: i.promotionCode,
              regularUnitPrice:
                i.regularUnitPrice === null ? null : Number(i.regularUnitPrice),
              discount: Number(i.promotionDiscount),
              termsText: i.promotionTermsText,
            }
          : null,
        slug: i.product && !i.product.deletedAt ? i.product.slug : null,
        imageUrl: i.product?.images[0]?.url ?? null,
        licenseText: i.licenseText,
        licenseAcceptedAt: i.licenseAcceptedAt,
        downloaded: i.downloadCount > 0,
        // Files are listed only once paid, and never while a refund is open.
        files:
          paid && i.fulfillment === ProductFulfillment.DIGITAL
            ? (i.product?.files ?? []).map((f) => ({
                id: f.id,
                fileName: f.fileName,
                size: f.size,
              }))
            : [],
      })),
      refundRequests: order.refundRequests.map((r) => ({
        id: r.id,
        status: r.status,
        amount: Number(r.amount),
        reason: r.reason,
        createdAt: r.createdAt,
        reviewedAt: r.reviewedAt,
      })),
      refund: this.refundEligibility(order),
    };
  }
}
