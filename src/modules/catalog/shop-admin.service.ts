import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  ProductFulfillment,
  RefundStatus,
  ShopOrderStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { StripeService } from '../payment/stripe.service';
import { ShopEmailsService } from './shop-emails.service';
import { computeShopFinancials } from './shop-finance';
import { formatOrderNumber, fromCents, toCents } from './shop.util';
import {
  ApproveRefundDto,
  CreateShopExpenseDto,
  IssueRefundDto,
  MarkShippedDto,
  OrderListQueryDto,
  OrderRangeQueryDto,
  UpdateShopExpenseDto,
} from './dto/shop-admin.dto';

/** Orders that took money. Unpaid and abandoned checkouts are not orders. */
const PLACED = { paidAt: { not: null } } satisfies Prisma.ShopOrderWhereInput;
/** Paid by bank and still clearing: placed, but not paid yet. */
const CLEARING = {
  status: ShopOrderStatus.PAYMENT_PROCESSING,
} satisfies Prisma.ShopOrderWhereInput;

const ADMIN_ORDER_INCLUDE = {
  items: true,
  refundRequests: {
    orderBy: { createdAt: 'desc' },
    include: { reviewedBy: { select: { name: true, email: true } } },
  },
} satisfies Prisma.ShopOrderInclude;

type AdminOrder = Prisma.ShopOrderGetPayload<{ include: typeof ADMIN_ORDER_INCLUDE }>;

@Injectable()
export class ShopAdminService {
  private readonly logger = new Logger(ShopAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly emails: ShopEmailsService,
  ) {}

  // ───────────────────────────────────────────── Periods

  /**
   * A calendar year (1 January – 31 December) or a custom range of whole days.
   * Defaults to the current year. Local time, as Financials uses.
   */
  resolveRange(q: OrderRangeQueryDto): {
    from: Date;
    to: Date;
    fromDay: string;
    toDay: string;
    label: string;
  } {
    if (q.from || q.to) {
      if (!q.from || !q.to) throw new BadRequestException('Give both a start and an end date.');
      const fromDay = q.from.slice(0, 10);
      const toDay = q.to.slice(0, 10);
      const from = new Date(`${fromDay}T00:00:00`);
      const to = new Date(`${toDay}T23:59:59.999`);
      if (from > to) throw new BadRequestException('The start date is after the end date.');
      return { from, to, fromDay, toDay, label: `${fromDay} to ${toDay}` };
    }
    const year = q.year ?? new Date().getFullYear();
    return {
      from: new Date(year, 0, 1),
      to: new Date(year, 11, 31, 23, 59, 59, 999),
      // Plain calendar days travel to the browser unchanged; a timestamp for
      // 31 Dec 23:59 would read as 1 Jan in a time zone east of the server.
      fromDay: `${year}-01-01`,
      toDay: `${year}-12-31`,
      label: String(year),
    };
  }

  /** Every year with at least one paid order, newest first, always including this one. */
  async years() {
    const rows = await this.prisma.$queryRaw<{ year: number }[]>`
      SELECT DISTINCT EXTRACT(YEAR FROM "paidAt")::int AS year
      FROM "shop_orders" WHERE "paidAt" IS NOT NULL ORDER BY year DESC`;
    const years = new Set(rows.map((r) => Number(r.year)));
    years.add(new Date().getFullYear());
    return [...years].sort((a, b) => b - a);
  }

  // ───────────────────────────────────────────── Orders

  async list(q: OrderListQueryDto) {
    const { from, to } = this.resolveRange(q);
    const search = q.search?.trim();
    const numberSearch = search?.match(/(\d+)\s*$/)?.[1];

    const orders = await this.prisma.shopOrder.findMany({
      where: {
        // Paid in the period, or placed in it with a bank payment still
        // clearing — the studio should see those coming.
        OR: [
          { ...PLACED, paidAt: { gte: from, lte: to } },
          { ...CLEARING, createdAt: { gte: from, lte: to } },
        ],
        ...(q.status ? { status: q.status } : {}),
        ...(search
          ? {
              OR: [
                { customerName: { contains: search, mode: 'insensitive' } },
                { email: { contains: search, mode: 'insensitive' } },
                { items: { some: { title: { contains: search, mode: 'insensitive' } } } },
                ...(numberSearch ? [{ number: Number(numberSearch) }] : []),
              ],
            }
          : {}),
      },
      orderBy: [{ paidAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }],
      include: ADMIN_ORDER_INCLUDE,
    });
    return orders.map((o) => this.present(o));
  }

  async get(id: string) {
    return this.present(await this.find(id));
  }

  private async find(id: string): Promise<AdminOrder> {
    const order = await this.prisma.shopOrder.findUnique({
      where: { id },
      include: ADMIN_ORDER_INCLUDE,
    });
    if (
      !order ||
      (!order.paidAt && order.status !== ShopOrderStatus.PAYMENT_PROCESSING)
    ) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  /**
   * Record the tracking number and mark the order shipped. Entering it again
   * corrects it without re-dating the shipment; the customer is emailed each
   * time so they always have the right number.
   */
  async markShipped(id: string, dto: MarkShippedDto) {
    const order = await this.find(id);
    if (!order.items.some((i) => i.fulfillment === ProductFulfillment.PHYSICAL)) {
      throw new BadRequestException('This order has nothing to ship.');
    }
    const shippable: ShopOrderStatus[] = [
      ShopOrderStatus.PAID,
      ShopOrderStatus.DOWNLOADED,
      ShopOrderStatus.SHIPPED,
    ];
    if (!shippable.includes(order.status)) {
      throw new BadRequestException(
        order.status === ShopOrderStatus.REFUND_REQUESTED
          ? 'Resolve the open refund request before shipping.'
          : 'This order can no longer be shipped.',
      );
    }

    await this.prisma.shopOrder.update({
      where: { id },
      data: {
        status: ShopOrderStatus.SHIPPED,
        trackingNumber: dto.trackingNumber.trim(),
        carrier: dto.carrier?.trim() || null,
        shippedAt: order.shippedAt ?? new Date(),
      },
    });

    try {
      await this.emails.sendShipped(id);
    } catch (err) {
      this.logger.error(`Shipping email for order ${id} failed: ${(err as Error).message}`);
    }
    return this.get(id);
  }

  // ───────────────────────────────────────────── Refunds

  /** What can still be refunded on an order, in cents. */
  private refundableCents(order: AdminOrder) {
    return toCents(order.grandTotal) - toCents(order.refundedTotal);
  }

  async approveRefund(requestId: string, dto: ApproveRefundDto, adminId: string) {
    const request = await this.prisma.shopRefundRequest.findUnique({
      where: { id: requestId },
    });
    if (!request) throw new NotFoundException('Refund request not found');
    if (request.status !== RefundStatus.PENDING) {
      throw new ConflictException('This refund request has already been decided.');
    }
    const order = await this.find(request.orderId);
    const amountCents = toCents(dto.amount ?? request.amount);
    this.assertRefundable(order, amountCents);

    // Claim the request first so two admins cannot both refund it.
    const { count } = await this.prisma.shopRefundRequest.updateMany({
      where: { id: requestId, status: RefundStatus.PENDING },
      data: {
        status: RefundStatus.APPROVED,
        amount: fromCents(amountCents),
        reviewedById: adminId,
        reviewedAt: new Date(),
        adminNote: dto.note?.trim() || null,
      },
    });
    if (count === 0) throw new ConflictException('This refund request has already been decided.');

    try {
      await this.refundThroughStripe(order, amountCents, requestId, dto.restock ?? false);
    } catch (err) {
      // Nothing was refunded; put the request back so it can be tried again.
      await this.prisma.shopRefundRequest.update({
        where: { id: requestId },
        data: { status: RefundStatus.PENDING, reviewedById: null, reviewedAt: null },
      });
      throw err;
    }

    await this.notify(() => this.emails.sendRefundDecision(order.id, requestId));
    return this.get(order.id);
  }

  async rejectRefund(requestId: string, note: string, adminId: string) {
    const request = await this.prisma.shopRefundRequest.findUnique({
      where: { id: requestId },
    });
    if (!request) throw new NotFoundException('Refund request not found');

    const rejected = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.shopRefundRequest.updateMany({
        where: { id: requestId, status: RefundStatus.PENDING },
        data: {
          status: RefundStatus.REJECTED,
          reviewedById: adminId,
          reviewedAt: new Date(),
          adminNote: note.trim(),
        },
      });
      if (count === 0) return false;
      // The order goes back to where it was: paid, shipped or downloaded.
      await tx.shopOrder.update({
        where: { id: request.orderId },
        data: { status: request.previousStatus },
      });
      return true;
    });
    if (!rejected) throw new ConflictException('This refund request has already been decided.');

    await this.notify(() => this.emails.sendRefundDecision(request.orderId, requestId));
    return this.get(request.orderId);
  }

  /**
   * A refund the studio starts itself — a cancellation, a damaged parcel, a
   * goodwill gesture. Recorded as an approved request so every refund has the
   * same trail.
   */
  async issueRefund(orderId: string, dto: IssueRefundDto, adminId: string) {
    const order = await this.find(orderId);
    if (order.refundRequests.some((r) => r.status === RefundStatus.PENDING)) {
      throw new ConflictException('This order has an open refund request. Approve or reject it instead.');
    }
    const amountCents = toCents(dto.amount);
    this.assertRefundable(order, amountCents);

    const request = await this.prisma.shopRefundRequest.create({
      data: {
        orderId,
        reason: dto.reason.trim(),
        amount: fromCents(amountCents),
        status: RefundStatus.APPROVED,
        previousStatus: order.status,
        reviewedById: adminId,
        reviewedAt: new Date(),
        adminNote: 'Issued by the studio',
      },
    });
    try {
      await this.refundThroughStripe(order, amountCents, request.id, dto.restock ?? false);
    } catch (err) {
      await this.prisma.shopRefundRequest.delete({ where: { id: request.id } });
      throw err;
    }

    await this.notify(() => this.emails.sendRefundDecision(orderId, request.id));
    return this.get(orderId);
  }

  private assertRefundable(order: AdminOrder, amountCents: number) {
    if (!order.stripePaymentIntentId) {
      throw new BadRequestException('This order has no card payment to refund.');
    }
    const remaining = this.refundableCents(order);
    if (remaining <= 0) throw new BadRequestException('This order has already been fully refunded.');
    if (amountCents <= 0 || amountCents > remaining) {
      throw new BadRequestException(
        `The refund must be between $0.01 and $${(remaining / 100).toFixed(2)}.`,
      );
    }
  }

  /**
   * Send the money back and book it. Stripe first: if the card refund fails,
   * nothing about the order changes. Once it succeeds the order, stock and
   * Stripe Tax are brought in line; failures there are logged, never undone,
   * because the customer has already been refunded.
   */
  private async refundThroughStripe(
    order: AdminOrder,
    amountCents: number,
    requestId: string,
    restock: boolean,
  ) {
    const orderNumber = formatOrderNumber(order.number, order.createdAt);
    let refund: { id: string };
    try {
      refund = await this.stripe.createShopRefund({
        paymentIntentId: order.stripePaymentIntentId!,
        amountCents,
        metadata: { orderId: order.id, orderNumber, refundRequestId: requestId },
      });
    } catch (err) {
      this.logger.error(`Stripe refund for ${orderNumber} failed: ${(err as Error).message}`);
      throw new BadRequestException(
        `Stripe could not refund this payment: ${(err as Error).message}`,
      );
    }

    const refundedCents = toCents(order.refundedTotal) + amountCents;
    await this.prisma.$transaction(async (tx) => {
      await tx.shopRefundRequest.update({
        where: { id: requestId },
        data: { stripeRefundId: refund.id },
      });
      await tx.shopOrder.update({
        where: { id: order.id },
        data: {
          refundedTotal: fromCents(refundedCents),
          refundedAt: new Date(),
          status: ShopOrderStatus.REFUNDED,
        },
      });
      if (restock) {
        for (const item of order.items) {
          if (item.fulfillment !== ProductFulfillment.PHYSICAL || !item.variantId) continue;
          await tx.productVariant.updateMany({
            where: { id: item.variantId },
            data: { inventory: { increment: item.quantity } },
          });
        }
      }
    });

    if (order.stripeTaxTransactionId && toCents(order.taxTotal) > 0) {
      const full = refundedCents >= toCents(order.grandTotal) && toCents(order.refundedTotal) === 0;
      try {
        await this.stripe.createTaxReversal({
          originalTransactionId: order.stripeTaxTransactionId,
          reference: `${orderNumber}-refund-${requestId.slice(0, 8)}`,
          full,
          flatAmountCents: amountCents,
        });
      } catch (err) {
        this.logger.error(
          `Stripe Tax reversal for ${orderNumber} failed — reverse it in the Stripe dashboard: ${(err as Error).message}`,
        );
      }
    }
  }

  private async notify(send: () => Promise<void>) {
    try {
      await send();
    } catch (err) {
      this.logger.error(`Shop email failed: ${(err as Error).message}`);
    }
  }

  // ───────────────────────────────────────────── Money

  async summary(q: OrderRangeQueryDto) {
    const { from, to, ...rest } = this.resolveRange(q);
    return { period: { from, to, ...rest }, ...(await computeShopFinancials(this.prisma, { from, to })) };
  }

  /** Everything the PDF and Excel exports need for a period. */
  async report(q: OrderRangeQueryDto) {
    const { from, to, ...rest } = this.resolveRange(q);
    const [orders, totals] = await Promise.all([
      this.prisma.shopOrder.findMany({
        where: { ...PLACED, paidAt: { gte: from, lte: to } },
        orderBy: { paidAt: 'asc' },
        include: ADMIN_ORDER_INCLUDE,
      }),
      computeShopFinancials(this.prisma, { from, to }),
    ]);
    return {
      period: { from, to, ...rest },
      generatedAt: new Date(),
      orders: orders.map((o) => this.present(o)),
      totals,
    };
  }

  async listExpenses(q: OrderRangeQueryDto) {
    const { from, to } = this.resolveRange(q);
    const rows = await this.prisma.shopExpense.findMany({
      where: { date: { gte: from, lte: to } },
      orderBy: { date: 'desc' },
      include: {
        createdBy: { select: { name: true, email: true } },
        // The products whose stock it bought, for reference.
        products: { select: { id: true, title: true } },
      },
    });
    return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
  }

  async createExpense(dto: CreateShopExpenseDto, userId: string) {
    const row = await this.prisma.shopExpense.create({
      data: {
        // Noon, so the stored date stays on the chosen day in any time zone.
        date: new Date(`${dto.date.slice(0, 10)}T12:00:00`),
        category: dto.category,
        description: dto.description.trim(),
        amount: dto.amount,
        createdById: userId,
      },
    });
    return { ...row, amount: Number(row.amount) };
  }

  async updateExpense(id: string, dto: UpdateShopExpenseDto) {
    const existing = await this.prisma.shopExpense.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Expense not found');
    const row = await this.prisma.shopExpense.update({
      where: { id },
      data: {
        // Noon, so the stored date stays on the chosen day in any time zone.
        ...(dto.date ? { date: new Date(`${dto.date.slice(0, 10)}T12:00:00`) } : {}),
        ...(dto.category ? { category: dto.category } : {}),
        ...(dto.description !== undefined ? { description: dto.description.trim() } : {}),
        ...(dto.amount !== undefined ? { amount: dto.amount } : {}),
      },
    });
    return { ...row, amount: Number(row.amount) };
  }

  async deleteExpense(id: string) {
    const row = await this.prisma.shopExpense.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Expense not found');
    await this.prisma.shopExpense.delete({ where: { id } });
    return { id };
  }

  // ───────────────────────────────────────────── Shape

  /** The admin view: everything, including cost and Stripe's fee. */
  present(o: AdminOrder) {
    const hasPhysical = o.items.some((i) => i.fulfillment === ProductFulfillment.PHYSICAL);
    const hasDigital = o.items.some((i) => i.fulfillment === ProductFulfillment.DIGITAL);
    const refunded = Number(o.refundedTotal);
    const total = Number(o.grandTotal);
    return {
      id: o.id,
      orderNumber: formatOrderNumber(o.number, o.createdAt),
      status: o.status,
      paymentStatus:
        o.status === ShopOrderStatus.PAYMENT_PROCESSING
          ? 'Bank payment processing'
          : refunded <= 0
            ? 'Paid'
            : refunded >= total
              ? 'Refunded'
              : 'Partially refunded',
      fulfillmentStatus: hasPhysical
        ? o.shippedAt
          ? 'Shipped'
          : 'Awaiting shipment'
        : hasDigital
          ? o.downloadedAt
            ? 'Downloaded'
            : 'Not downloaded'
          : '—',
      hasPhysical,
      customerName: o.customerName,
      email: o.email,
      phone: o.phone,
      shippingAddress: o.shippingAddress,
      billingAddress: o.billingAddress,
      subtotal: Number(o.subtotal),
      discount: Number(o.discountTotal),
      discountCode: o.discountCodeText,
      promotionDiscount: Number(o.promotionDiscountTotal),
      shipping: Number(o.shippingTotal),
      tax: Number(o.taxTotal),
      total,
      refunded,
      refundable: Math.max(0, total - refunded),
      costOfGoods: Number(o.costTotal),
      stripeFee: Number(o.stripeFee),
      trackingNumber: o.trackingNumber,
      carrier: o.carrier,
      createdAt: o.createdAt,
      paidAt: o.paidAt,
      shippedAt: o.shippedAt,
      downloadedAt: o.downloadedAt,
      refundedAt: o.refundedAt,
      items: o.items.map((i) => ({
        id: i.id,
        title: i.title,
        itemType: i.itemType,
        fulfillment: i.fulfillment,
        size: i.size,
        color: i.color,
        unitPrice: Number(i.unitPrice),
        quantity: i.quantity,
        lineSubtotal: Number(i.lineSubtotal),
        lineDiscount: Number(i.lineDiscount),
        lineTax: Number(i.lineTax),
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
        licenseAcceptedAt: i.licenseAcceptedAt,
        downloadCount: i.downloadCount,
        firstDownloadedAt: i.firstDownloadedAt,
      })),
      refundRequests: o.refundRequests.map((r) => ({
        id: r.id,
        status: r.status,
        amount: Number(r.amount),
        reason: r.reason,
        adminNote: r.adminNote,
        createdAt: r.createdAt,
        reviewedAt: r.reviewedAt,
        reviewedBy: r.reviewedBy?.name || r.reviewedBy?.email || null,
      })),
    };
  }
}
