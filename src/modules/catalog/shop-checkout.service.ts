import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DiscountCode,
  DiscountType,
  ProductFulfillment,
  ProductStatus,
  ShopItemType,
  ShopOrderStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { StripeService } from '../payment/stripe.service';
import { PaymentService } from '../payment/payment.service';
import { AddressDto, CartLineDto, CheckoutDto, QuoteDto } from './dto/checkout.dto';
import { licenseRequired } from './catalog.constants';
import { defaultPlanLicenseText } from './plan-license';
import {
  allocate,
  formatOrderNumber,
  fromCents,
  newAccessToken,
  stateCode,
  StoredAddress,
  TAX_CODES,
  toCents,
  tokenMatches,
} from './shop.util';
import { ShopEmailsService } from './shop-emails.service';
import { ShopPromotionsService } from '../promotions/shop-promotions.service';
import {
  depositVerificationUrl,
  isClearing,
  type IntentLike,
  type IntentState,
} from '../payment/payment-intent-state';

export const SHOP_INTENT_KIND = 'shop_order';
const STRIPE_MIN_CENTS = 50;

export interface PricedLine {
  reference: string;
  productId: string;
  variantId: string | null;
  slug: string;
  title: string;
  itemType: ShopItemType;
  fulfillment: ProductFulfillment;
  size: string | null;
  color: string | null;
  imageUrl: string | null;
  unitCents: number;
  unitCostCents: number;
  quantity: number;
  subtotalCents: number;
  discountCents: number;
  taxCode: string;
  requiresLicense: boolean;
  licenseText: string | null;
  /** The product's own price; `unitCents` is lower when a promotion applies. */
  regularUnitCents: number;
  /** The Shop promotion this line is priced under, if any. */
  promotion: {
    id: string;
    code: string;
    title: string;
    summary: string;
    termsText: string;
    allowCodeStacking: boolean;
  } | null;
  /** (regular − promotional) × quantity. */
  promotionDiscountCents: number;
  /** Why a live promotion did not apply to this line (units all claimed). */
  promotionNote: string | null;
}

export interface PricedBasket {
  lines: PricedLine[];
  subtotalCents: number;
  discountCents: number;
  /** Already reflected in subtotalCents; reported, never subtracted again. */
  promotionDiscountCents: number;
  shippingCents: number;
  hasPhysical: boolean;
  discount: DiscountCode | null;
  /** Why a typed code did not apply; null when it did or none was typed. */
  discountMessage: string | null;
  /** Lines that cannot be bought as they are (sold out, removed…). */
  problems: { productId: string; variantId: string | null; message: string }[];
}

interface TaxResult {
  calculationId: string | null;
  taxCents: number;
  lineTaxCents: number[];
  /** False when Stripe Tax is switched off, so the summary can say so. */
  calculated: boolean;
}

@Injectable()
export class ShopCheckoutService implements OnModuleInit {
  private readonly logger = new Logger(ShopCheckoutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly payments: PaymentService,
    private readonly config: ConfigService,
    private readonly emails: ShopEmailsService,
    private readonly shopPromotions: ShopPromotionsService,
  ) {}

  onModuleInit() {
    // Stripe's webhook lands in PaymentService; shop payments come back here.
    this.payments.registerPaymentIntentHandler(SHOP_INTENT_KIND, (intent, state) =>
      this.handleIntent(intent, state),
    );
  }

  private get taxEnabled() {
    return this.config.get<string>('STRIPE_TAX_ENABLED') === 'true';
  }

  // ───────────────────────────────────────────── Pricing

  /**
   * Price a bag from the products as they are now. Nothing the browser says
   * about price is used; it only says what and how many.
   */
  async price(items: CartLineDto[], discountCode?: string): Promise<PricedBasket> {
    const productIds = [...new Set(items.map((i) => i.productId))];
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      include: {
        variants: true,
        images: { orderBy: { order: 'asc' }, take: 1 },
        _count: { select: { files: true } },
      },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    // Live Shop promotions on these products, with the units each has left.
    const offers = await this.shopPromotions.offersFor(
      products.filter((p) => !p.deletedAt && p.status === ProductStatus.ACTIVE),
    );

    const problems: PricedBasket['problems'] = [];
    const lines: PricedLine[] = [];

    // Merge duplicate lines so stock is checked against the combined quantity.
    const merged = new Map<string, CartLineDto>();
    for (const item of items) {
      const key = `${item.productId}:${item.variantId ?? '-'}`;
      const prev = merged.get(key);
      merged.set(key, prev ? { ...prev, quantity: prev.quantity + item.quantity } : { ...item });
    }

    // Read once, and only if a plan is in the bag.
    let planLicense: string | undefined;
    for (const item of merged.values()) {
      const variantId = item.variantId ?? null;
      const product = byId.get(item.productId);
      if (!product || product.deletedAt || product.status !== ProductStatus.ACTIVE) {
        problems.push({ productId: item.productId, variantId, message: 'This item is no longer available.' });
        continue;
      }

      const isPhysical = product.fulfillment === ProductFulfillment.PHYSICAL;
      let variant: (typeof product.variants)[number] | null = null;
      if (isPhysical) {
        const active = product.variants.filter((v) => v.isActive);
        variant =
          (variantId && active.find((v) => v.id === variantId)) ||
          (!variantId && active.length === 1 ? active[0] : null);
        if (!variant) {
          problems.push({
            productId: product.id,
            variantId,
            message: `${product.title}: that option is no longer available.`,
          });
          continue;
        }
        if (variant.inventory < item.quantity) {
          problems.push({
            productId: product.id,
            variantId,
            message:
              variant.inventory > 0
                ? `${product.title}: only ${variant.inventory} left.`
                : `${product.title} is sold out.`,
          });
          continue;
        }
      } else if (product._count.files === 0) {
        problems.push({
          productId: product.id,
          variantId,
          message: `${product.title} is not available for download yet.`,
        });
        continue;
      }

      // A live promotion sets the price — unless its units are all claimed,
      // when the regular price applies. Asking for more than are left is
      // refused rather than quietly mixing prices on one line.
      const regularUnitCents = toCents(product.price);
      const offer = offers.get(product.id);
      if (offer && offer.remaining !== null && offer.remaining > 0 && offer.remaining < item.quantity) {
        problems.push({
          productId: product.id,
          variantId,
          message: `${product.title}: only ${offer.remaining} left at the promotional price. Reduce the quantity to ${offer.remaining}.`,
        });
        continue;
      }
      const applied = !!offer && (offer.remaining === null || offer.remaining >= item.quantity);
      const unitCents = applied ? offer.promoCents : regularUnitCents;
      lines.push({
        reference: `L${lines.length + 1}`,
        productId: product.id,
        variantId: variant?.id ?? null,
        slug: product.slug,
        title: product.title,
        itemType: product.itemType,
        fulfillment: product.fulfillment,
        size: variant?.size ?? null,
        color: variant?.color ?? null,
        imageUrl: product.images[0]?.url ?? null,
        unitCents,
        // Downloads cost the studio nothing to deliver, whatever an older
        // product still has on file.
        unitCostCents: isPhysical ? toCents(product.unitCost) : 0,
        quantity: item.quantity,
        subtotalCents: unitCents * item.quantity,
        discountCents: 0,
        taxCode:
          product.taxCode || (isPhysical ? TAX_CODES.physical : TAX_CODES.digital),
        requiresLicense: licenseRequired(product.itemType),
        licenseText: licenseRequired(product.itemType)
          ? product.licenseText || (planLicense ??= await defaultPlanLicenseText(this.prisma))
          : null,
        regularUnitCents,
        promotion: applied
          ? {
              id: offer.promotionId,
              code: offer.code,
              title: offer.title,
              summary: offer.summary,
              termsText: offer.termsText,
              allowCodeStacking: offer.allowCodeStacking,
            }
          : null,
        promotionDiscountCents: applied
          ? (regularUnitCents - offer.promoCents) * item.quantity
          : 0,
        promotionNote:
          offer && !applied
            ? 'The promotional units have all been claimed; the regular price applies.'
            : null,
      });
    }

    const subtotalCents = lines.reduce((s, l) => s + l.subtotalCents, 0);
    const hasPhysical = lines.some((l) => l.fulfillment === ProductFulfillment.PHYSICAL);

    // A discount code applies to regular-priced lines, and to promotional
    // ones only where that promotion allows stacking (off by default).
    const eligible = lines.map((l) => !l.promotion || l.promotion.allowCodeStacking);
    const eligibleSubtotal = lines.reduce(
      (s, l, i) => s + (eligible[i] ? l.subtotalCents : 0),
      0,
    );
    let { discount, discountCents, message } = await this.applyDiscount(
      discountCode,
      eligibleSubtotal,
    );
    if (discountCode?.trim() && eligibleSubtotal === 0 && lines.some((l) => l.promotion)) {
      discount = null;
      discountCents = 0;
      message =
        "That discount code can't be combined with the promotional price on the items in your bag.";
    }
    allocate(
      discountCents,
      lines.map((l, i) => (eligible[i] ? l.subtotalCents : 0)),
    ).forEach((d, i) => {
      lines[i].discountCents = d;
    });

    return {
      lines,
      subtotalCents,
      discountCents,
      promotionDiscountCents: lines.reduce((s, l) => s + l.promotionDiscountCents, 0),
      // The studio ships free. (A flat rate used to be read from the
      // shop_flat_shipping_usd site setting; it no longer applies.)
      shippingCents: 0,
      hasPhysical,
      discount,
      discountMessage: message,
      problems,
    };
  }

  private async applyDiscount(code: string | undefined, subtotalCents: number) {
    const none = { discount: null, discountCents: 0, message: null as string | null };
    const typed = code?.trim().toUpperCase();
    if (!typed) return none;

    const discount = await this.prisma.discountCode.findUnique({ where: { code: typed } });
    const now = new Date();
    const invalid = (message: string) => ({ ...none, message });

    if (!discount || !discount.isActive) return invalid('That discount code is not valid.');
    if (discount.startsAt && discount.startsAt > now) return invalid('That discount code is not active yet.');
    if (discount.expiresAt && discount.expiresAt <= now) return invalid('That discount code has expired.');
    if (discount.maxRedemptions !== null && discount.timesRedeemed >= discount.maxRedemptions)
      return invalid('That discount code has been fully used.');
    if (discount.minSubtotal && subtotalCents < toCents(discount.minSubtotal))
      return invalid(
        `That code needs a subtotal of at least $${Number(discount.minSubtotal).toFixed(2)}.`,
      );

    const raw =
      discount.type === DiscountType.PERCENT
        ? Math.round((subtotalCents * Number(discount.value)) / 100)
        : toCents(discount.value);
    return { discount, discountCents: Math.min(raw, subtotalCents), message: null };
  }

  /**
   * Sales tax through Stripe Tax for the address the goods go to (or, for a
   * download-only bag, the billing address). With STRIPE_TAX_ENABLED unset,
   * tax is zero and reported as not calculated.
   */
  private async tax(basket: PricedBasket, address: AddressDto | undefined, source: 'shipping' | 'billing'): Promise<TaxResult> {
    const zero: TaxResult = {
      calculationId: null,
      taxCents: 0,
      lineTaxCents: basket.lines.map(() => 0),
      calculated: false,
    };
    if (!this.taxEnabled || !address || basket.lines.length === 0) return zero;

    try {
      const calc = await this.stripe.createTaxCalculation({
        lines: basket.lines.map((l) => ({
          reference: l.reference,
          amountCents: l.subtotalCents - l.discountCents,
          quantity: l.quantity,
          taxCode: l.taxCode,
        })),
        shippingCents: basket.shippingCents,
        address: {
          line1: address.line1,
          line2: address.line2 || undefined,
          city: address.city,
          state: stateCode(address.countryCode, address.state),
          postal_code: address.postalCode,
          country: address.countryCode,
        },
        addressSource: source,
      });
      return {
        calculationId: calc.id,
        taxCents: calc.taxCents,
        lineTaxCents: basket.lines.map((l) => calc.lineTaxCents[l.reference] ?? 0),
        calculated: true,
      };
    } catch (err) {
      const message = (err as { message?: string })?.message ?? String(err);
      this.logger.error(`Stripe Tax calculation failed: ${message}`);
      throw new BadRequestException(
        'We could not calculate tax for that address. Please check the address and try again.',
      );
    }
  }

  // ───────────────────────────────────────────── Quote (cart summary)

  async quote(dto: QuoteDto) {
    const basket = await this.price(dto.items, dto.discountCode);
    const tax = dto.taxAddress
      ? await this.tax(basket, dto.taxAddress, basket.hasPhysical ? 'shipping' : 'billing')
      : null;
    return this.summary(basket, tax);
  }

  private summary(basket: PricedBasket, tax: TaxResult | null) {
    const taxCents = tax?.taxCents ?? 0;
    return {
      lines: basket.lines.map((l) => ({
        productId: l.productId,
        variantId: l.variantId,
        slug: l.slug,
        title: l.title,
        itemType: l.itemType,
        fulfillment: l.fulfillment,
        size: l.size,
        color: l.color,
        imageUrl: l.imageUrl,
        unitPrice: l.unitCents / 100,
        regularUnitPrice: l.regularUnitCents / 100,
        quantity: l.quantity,
        lineTotal: l.subtotalCents / 100,
        requiresLicense: l.requiresLicense,
        licenseText: l.licenseText,
        promotion: l.promotion
          ? {
              code: l.promotion.code,
              title: l.promotion.title,
              summary: l.promotion.summary,
              termsText: l.promotion.termsText,
              allowCodeStacking: l.promotion.allowCodeStacking,
            }
          : null,
        promotionNote: l.promotionNote,
      })),
      problems: basket.problems,
      subtotal: basket.subtotalCents / 100,
      discount: basket.discountCents / 100,
      /** Savings already included in the line prices, for display. */
      promotionDiscount: basket.promotionDiscountCents / 100,
      discountCode: basket.discount?.code ?? null,
      discountMessage: basket.discountMessage,
      shipping: basket.shippingCents / 100,
      hasPhysical: basket.hasPhysical,
      tax: taxCents / 100,
      /** null: no address yet, or Stripe Tax is off. */
      taxCalculated: tax ? tax.calculated : null,
      total: (basket.subtotalCents - basket.discountCents + basket.shippingCents + taxCents) / 100,
    };
  }

  // ───────────────────────────────────────────── Checkout

  async checkout(dto: CheckoutDto, userId: string | null) {
    const basket = await this.price(dto.items, dto.discountCode);

    if (basket.problems.length) {
      throw new BadRequestException(basket.problems.map((p) => p.message).join(' '));
    }
    if (basket.lines.length === 0) throw new BadRequestException('Your bag is empty.');
    if (dto.discountCode?.trim() && !basket.discount) {
      throw new BadRequestException(basket.discountMessage ?? 'That discount code is not valid.');
    }
    if (basket.hasPhysical && !dto.shippingAddress) {
      throw new BadRequestException('A shipping address is required for physical items.');
    }
    const billing = dto.billingAddress ?? dto.shippingAddress;
    if (!billing) throw new BadRequestException('A billing address is required.');

    const accepted = new Set(dto.acceptedLicenseProductIds ?? []);
    const unaccepted = basket.lines.find((l) => l.requiresLicense && !accepted.has(l.productId));
    if (unaccepted) {
      throw new BadRequestException(
        `Please accept the license for "${unaccepted.title}" before checking out.`,
      );
    }

    const tax = basket.hasPhysical
      ? await this.tax(basket, dto.shippingAddress, 'shipping')
      : await this.tax(basket, billing, 'billing');

    const grandCents =
      basket.subtotalCents - basket.discountCents + basket.shippingCents + tax.taxCents;
    if (grandCents < STRIPE_MIN_CENTS) {
      throw new BadRequestException('The order total must be at least $0.50.');
    }

    // The previous attempt from this bag, abandoned when the buyer went back
    // to change something.
    if (dto.replacesOrderId && dto.replacesOrderToken) {
      await this.cancelPendingOrder(dto.replacesOrderId, dto.replacesOrderToken);
    }

    const name = `${dto.firstName.trim()} ${dto.lastName.trim()}`;
    const toStored = (a: AddressDto): StoredAddress => ({
      name,
      line1: a.line1.trim(),
      ...(a.line2?.trim() ? { line2: a.line2.trim() } : {}),
      city: a.city.trim(),
      ...(a.state?.trim() ? { state: a.state.trim() } : {}),
      postalCode: a.postalCode.trim(),
      country: a.country.trim(),
      countryCode: a.countryCode,
    });
    const now = new Date();

    // The order (and with it the hold on any promotional units) is created
    // in the same transaction that locks those promotions and re-checks the
    // units — so the last unit cannot go to two buyers.
    const claims = basket.lines
      .filter((l) => l.promotion)
      .map((l) => ({ promotionId: l.promotion!.id, quantity: l.quantity, title: l.title }));
    const order = await this.prisma.$transaction(async (tx) => {
      await this.shopPromotions.lockAndVerify(tx, claims);
      return tx.shopOrder.create({
      data: {
        userId,
        email: dto.email.trim().toLowerCase(),
        customerName: name,
        phone: dto.phone?.trim() || null,
        subscribeToUpdates: dto.subscribeToUpdates ?? false,
        shippingAddress: dto.shippingAddress ? (toStored(dto.shippingAddress) as any) : undefined,
        billingAddress: toStored(billing) as any,
        status: ShopOrderStatus.PENDING_PAYMENT,
        subtotal: fromCents(basket.subtotalCents),
        discountTotal: fromCents(basket.discountCents),
        shippingTotal: fromCents(basket.shippingCents),
        taxTotal: fromCents(tax.taxCents),
        grandTotal: fromCents(grandCents),
        costTotal: fromCents(
          basket.lines.reduce((s, l) => s + l.unitCostCents * l.quantity, 0),
        ),
        discountCodeId: basket.discount?.id ?? null,
        discountCodeText: basket.discount?.code ?? null,
        promotionDiscountTotal: fromCents(basket.promotionDiscountCents),
        stripeTaxCalculationId: tax.calculationId,
        accessToken: newAccessToken(),
        items: {
          create: basket.lines.map((l, i) => ({
            productId: l.productId,
            variantId: l.variantId,
            title: l.title,
            itemType: l.itemType,
            fulfillment: l.fulfillment,
            size: l.size,
            color: l.color,
            unitPrice: fromCents(l.unitCents),
            unitCost: fromCents(l.unitCostCents),
            quantity: l.quantity,
            lineSubtotal: fromCents(l.subtotalCents),
            lineDiscount: fromCents(l.discountCents),
            lineTax: fromCents(tax.lineTaxCents[i] ?? 0),
            licenseAcceptedAt: l.requiresLicense ? now : null,
            licenseText: l.licenseText,
            promotionId: l.promotion?.id ?? null,
            promotionCode: l.promotion?.code ?? null,
            regularUnitPrice: l.promotion ? fromCents(l.regularUnitCents) : null,
            promotionDiscount: fromCents(l.promotionDiscountCents),
            promotionTermsText: l.promotion?.termsText ?? null,
          })),
        },
      },
      });
    });

    const orderNumber = formatOrderNumber(order.number, order.createdAt);
    let intent: { clientSecret: string; id: string };
    try {
      intent = await this.stripe.createShopPaymentIntent({
        amountCents: grandCents,
        description: `Architecture Simple order ${orderNumber}`,
        metadata: {
          kind: SHOP_INTENT_KIND,
          orderId: order.id,
          orderNumber,
        },
      });
    } catch (err) {
      await this.prisma.shopOrder.update({
        where: { id: order.id },
        data: { status: ShopOrderStatus.CANCELED, canceledAt: new Date() },
      });
      this.logger.error(`PaymentIntent for ${orderNumber} failed: ${(err as Error).message}`);
      throw new BadRequestException('Payment could not be started. Please try again.');
    }

    await this.prisma.shopOrder.update({
      where: { id: order.id },
      data: { stripePaymentIntentId: intent.id },
    });

    return {
      orderId: order.id,
      orderNumber,
      accessToken: order.accessToken,
      clientSecret: intent.clientSecret,
      ...this.summary(basket, tax),
    };
  }

  /** Cancel an unpaid order the buyer abandoned. Quietly ignores anything else. */
  async cancelPendingOrder(orderId: string, token: string) {
    const order = await this.prisma.shopOrder.findUnique({ where: { id: orderId } });
    if (
      !order ||
      order.status !== ShopOrderStatus.PENDING_PAYMENT ||
      !tokenMatches(order.accessToken, token)
    ) {
      return;
    }
    if (order.stripePaymentIntentId) {
      await this.stripe.cancelPaymentIntent(order.stripePaymentIntentId);
    }
    await this.prisma.shopOrder.updateMany({
      where: { id: orderId, status: ShopOrderStatus.PENDING_PAYMENT },
      data: { status: ShopOrderStatus.CANCELED, canceledAt: new Date() },
    });
  }

  // ───────────────────────────────────────────── Payment

  private async handleIntent(intent: IntentLike, state: IntentState) {
    const orderId = intent.metadata?.orderId;
    if (!orderId) return;
    if (state === 'succeeded') return this.markPaid(orderId, intent);
    if (isClearing(state)) return this.markProcessing(orderId, intent);
    if (state === 'failed') return this.markPaymentFailed(orderId, intent);
  }

  /**
   * A bank payment is on its way. The order is placed — the buyer sees it in
   * their orders, and the abandoned-checkout cleanup leaves it alone — but
   * nothing ships, downloads, leaves stock or counts as a sale until the
   * money clears and markPaid runs.
   */
  async markProcessing(orderId: string, intent: IntentLike) {
    const order = await this.prisma.shopOrder.findUnique({ where: { id: orderId } });
    if (!order) return;
    if (order.stripePaymentIntentId && order.stripePaymentIntentId !== intent.id) {
      this.logger.warn(`Order ${orderId} has a bank payment on unexpected PaymentIntent ${intent.id}`);
      return;
    }
    // CANCELED too: the cleanup may have closed the order while the buyer was
    // still at the bank.
    const { count } = await this.prisma.shopOrder.updateMany({
      where: {
        id: orderId,
        status: { in: [ShopOrderStatus.PENDING_PAYMENT, ShopOrderStatus.CANCELED] },
      },
      data: { status: ShopOrderStatus.PAYMENT_PROCESSING, canceledAt: null },
    });
    if (!count) return;

    const orderNumber = formatOrderNumber(order.number, order.createdAt);
    this.logger.log(`Shop order ${orderNumber}: bank payment processing`);
    try {
      await this.emails.sendBankPaymentProcessing(orderId, depositVerificationUrl(intent));
    } catch (err) {
      this.logger.error(`Processing email for ${orderNumber} failed: ${(err as Error).message}`);
    }
  }

  /** The buyer's bank returned the payment: the order is cancelled. */
  async markPaymentFailed(orderId: string, intent: IntentLike) {
    const { count } = await this.prisma.shopOrder.updateMany({
      where: {
        id: orderId,
        status: ShopOrderStatus.PAYMENT_PROCESSING,
        stripePaymentIntentId: intent.id,
      },
      data: { status: ShopOrderStatus.CANCELED, canceledAt: new Date() },
    });
    if (!count) return;
    this.logger.warn(`Shop order ${orderId}: bank payment ${intent.id} failed; order cancelled`);
    try {
      await this.emails.sendBankPaymentFailed(orderId);
    } catch (err) {
      this.logger.error(`Payment-failed email for ${orderId} failed: ${(err as Error).message}`);
    }
  }

  /**
   * Turn a pending order into a paid one. Safe to call more than once and from
   * both the webhook and the buyer's browser: only the first call that finds
   * the order still pending does anything.
   */
  async markPaid(orderId: string, intent: any) {
    const order = await this.prisma.shopOrder.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order) {
      this.logger.warn(`Paid PaymentIntent ${intent?.id} names unknown order ${orderId}`);
      return;
    }
    if (intent?.status !== 'succeeded') return;
    if (order.stripePaymentIntentId && order.stripePaymentIntentId !== intent.id) {
      this.logger.warn(`Order ${orderId} paid by unexpected PaymentIntent ${intent.id}`);
      return;
    }
    if (intent.amount_received !== toCents(order.grandTotal) || intent.currency !== 'usd') {
      // Should be impossible — the amount is set server-side — but money that
      // does not match the order must not quietly mark it paid.
      this.logger.error(
        `Order ${orderId}: received ${intent.amount_received} ${intent.currency}, expected ${toCents(order.grandTotal)} usd`,
      );
      return;
    }

    const orderNumber = formatOrderNumber(order.number, order.createdAt);
    let closedPromotions: string[] = [];
    const transitioned = await this.prisma.$transaction(async (tx) => {
      // A payment can succeed after the cleanup job cancelled the order (the
      // buyer paid in an old tab), so CANCELED is accepted here too — as is a
      // bank payment that has been processing.
      const { count } = await tx.shopOrder.updateMany({
        where: {
          id: orderId,
          status: {
            in: [
              ShopOrderStatus.PENDING_PAYMENT,
              ShopOrderStatus.PAYMENT_PROCESSING,
              ShopOrderStatus.CANCELED,
            ],
          },
        },
        data: {
          status: ShopOrderStatus.PAID,
          paidAt: new Date(),
          canceledAt: null,
          stripePaymentIntentId: intent.id,
        },
      });
      if (count === 0) return false;

      for (const item of order.items) {
        if (item.fulfillment !== ProductFulfillment.PHYSICAL || !item.variantId) continue;
        const variant = await tx.productVariant.findUnique({ where: { id: item.variantId } });
        if (!variant) continue;
        if (variant.inventory < item.quantity) {
          this.logger.warn(
            `Order ${orderNumber}: "${item.title}" oversold — ${item.quantity} ordered, ${variant.inventory} in stock.`,
          );
        }
        await tx.productVariant.update({
          where: { id: variant.id },
          data: { inventory: Math.max(0, variant.inventory - item.quantity) },
        });
      }

      if (order.discountCodeId) {
        await tx.discountCode.update({
          where: { id: order.discountCodeId },
          data: { timesRedeemed: { increment: 1 } },
        });
      }

      // Held units become sold; a promotion that is now used up closes here
      // and the regular price returns.
      closedPromotions = await this.shopPromotions.recordSale(tx, order.items);
      return true;
    });

    if (!transitioned) return;
    await this.shopPromotions.afterSale(closedPromotions);
    this.logger.log(`Shop order ${orderNumber} paid`);

    // After the commit: none of these may undo a payment that has happened.
    await this.recordTaxTransaction(orderId, order.stripeTaxCalculationId, orderNumber);
    await this.recordStripeFee(orderId, intent.id);
    try {
      await this.emails.sendReceipt(orderId);
    } catch (err) {
      this.logger.error(`Receipt for ${orderNumber} failed: ${(err as Error).message}`);
    }
  }

  private async recordTaxTransaction(orderId: string, calculationId: string | null, reference: string) {
    if (!calculationId) return;
    try {
      const txId = await this.stripe.createTaxTransaction(calculationId, reference);
      await this.prisma.shopOrder.update({
        where: { id: orderId },
        data: { stripeTaxTransactionId: txId },
      });
    } catch (err) {
      this.logger.error(`Stripe Tax transaction for ${reference} failed: ${(err as Error).message}`);
    }
  }

  /** Read the processing fee once Stripe has it. Shop Cost uses it. */
  async recordStripeFee(orderId: string, paymentIntentId: string) {
    try {
      const fee = await this.stripe.getPaymentIntentFeeCents(paymentIntentId);
      if (fee === null) return;
      await this.prisma.shopOrder.update({
        where: { id: orderId },
        data: { stripeFee: fromCents(fee) },
      });
    } catch (err) {
      this.logger.warn(`Stripe fee for order ${orderId} not recorded: ${(err as Error).message}`);
    }
  }
}
