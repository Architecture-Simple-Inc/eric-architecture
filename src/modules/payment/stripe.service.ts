import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';

@Injectable()
export class StripeService {
  private readonly logger = new Logger(StripeService.name);
  private stripe: Stripe.Stripe;

  constructor(private config: ConfigService) {
    const secretKey = this.config.get<string>('STRIPE_SECRET_KEY');
    if (!secretKey) {
      this.logger.warn('STRIPE_SECRET_KEY not configured — Stripe payments disabled');
    }
    this.stripe = new Stripe(secretKey || '', {
      apiVersion: '2024-12-18.acacia' as any,
    });
  }

  /**
   * Create a Stripe Checkout Session for a one-time payment
   */
  async createCheckoutSession(params: {
    amount: number; // in dollars
    projectName: string;
    stageName?: string;
    paymentType: string;
    successUrl: string;
    cancelUrl: string;
    metadata: Record<string, string>;
  }): Promise<{ sessionId: string; url: string }> {
    const description = params.stageName
      ? `Payment for ${params.stageName} — ${params.projectName}`
      : `Lump Sum Payment — ${params.projectName}`;

    const session = await this.stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: description,
              description: `Project: ${params.projectName}`,
            },
            unit_amount: Math.round(params.amount * 100), // Stripe expects cents
          },
          quantity: 1,
        },
      ],
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      metadata: params.metadata,
    });

    this.logger.log(`Stripe checkout session created: ${session.id}`);
    return { sessionId: session.id, url: session.url! };
  }

  /**
   * Construct and verify a Stripe webhook event
   */
  constructWebhookEvent(payload: Buffer, signature: string): any {
    const webhookSecret = this.config.get<string>('STRIPE_WEBHOOK_SECRET');
    if (!webhookSecret) {
      throw new Error('STRIPE_WEBHOOK_SECRET not configured');
    }
    return this.stripe.webhooks.constructEvent(payload, signature, webhookSecret);
  }

  /**
   * Retrieve a checkout session with payment details
   */
  async retrieveSession(sessionId: string): Promise<any> {
    return this.stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['payment_intent'],
    });
  }

  /**
   * Create a PaymentIntent for embedded payment flow (Stripe Elements)
   */
  async createPaymentIntent(params: {
    amount: number;
    metadata: Record<string, string>;
    description: string;
  }): Promise<{ clientSecret: string; id: string }> {
    const intent = await this.stripe.paymentIntents.create({
      amount: Math.round(params.amount * 100),
      currency: 'usd',
      metadata: params.metadata,
      description: params.description,
      automatic_payment_methods: {
        enabled: true,
      },
    });

    this.logger.log(`Stripe PaymentIntent created: ${intent.id}`);
    return { clientSecret: intent.client_secret!, id: intent.id };
  }

  /**
   * Retrieve a PaymentIntent by ID
   */
  async retrievePaymentIntent(id: string): Promise<any> {
    return this.stripe.paymentIntents.retrieve(id);
  }

  // ───────────────────────────────────────────── Shop

  /** A PaymentIntent for a shop order. Amounts are in cents. */
  async createShopPaymentIntent(params: {
    amountCents: number;
    description: string;
    metadata: Record<string, string>;
  }): Promise<{ clientSecret: string; id: string }> {
    const intent = await this.stripe.paymentIntents.create({
      amount: params.amountCents,
      currency: 'usd',
      description: params.description,
      metadata: params.metadata,
      automatic_payment_methods: { enabled: true },
    });
    this.logger.log(`Stripe shop PaymentIntent created: ${intent.id}`);
    return { clientSecret: intent.client_secret!, id: intent.id };
  }

  /** Cancel an unpaid PaymentIntent. Already-final intents are left alone. */
  async cancelPaymentIntent(id: string): Promise<void> {
    try {
      const intent = await this.stripe.paymentIntents.retrieve(id);
      if (
        ['requires_payment_method', 'requires_confirmation', 'requires_action', 'requires_capture'].includes(
          intent.status,
        )
      ) {
        await this.stripe.paymentIntents.cancel(id);
      }
    } catch (err) {
      this.logger.warn(
        `Could not cancel PaymentIntent ${id}: ${(err as Error).message}`,
      );
    }
  }

  /** A PaymentIntent's current status, or null if it could not be read. */
  async getPaymentIntentStatus(id: string): Promise<string | null> {
    try {
      const intent = await this.stripe.paymentIntents.retrieve(id);
      return intent.status;
    } catch (err) {
      this.logger.warn(
        `Could not read PaymentIntent ${id}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Stripe's processing fee for a succeeded PaymentIntent, in cents, read from
   * its charge's balance transaction. Null when Stripe has not settled it yet.
   */
  async getPaymentIntentFeeCents(id: string): Promise<number | null> {
    const intent: any = await this.stripe.paymentIntents.retrieve(id, {
      expand: ['latest_charge.balance_transaction'],
    });
    const fee = intent?.latest_charge?.balance_transaction?.fee;
    return typeof fee === 'number' ? fee : null;
  }

  /**
   * Stripe Tax: calculate sales tax for a basket. Line amounts are the
   * line's total in cents after discount; tax is added on top (exclusive).
   */
  async createTaxCalculation(params: {
    lines: { reference: string; amountCents: number; quantity: number; taxCode: string }[];
    shippingCents: number;
    address: {
      line1?: string;
      line2?: string;
      city?: string;
      state?: string;
      postal_code?: string;
      country: string;
    };
    addressSource: 'shipping' | 'billing';
  }): Promise<{
    id: string;
    taxCents: number;
    shippingTaxCents: number;
    lineTaxCents: Record<string, number>;
  }> {
    const calc: any = await (this.stripe as any).tax.calculations.create({
      currency: 'usd',
      line_items: params.lines.map((l) => ({
        reference: l.reference,
        amount: l.amountCents,
        quantity: l.quantity,
        tax_code: l.taxCode,
        tax_behavior: 'exclusive',
      })),
      ...(params.shippingCents > 0
        ? { shipping_cost: { amount: params.shippingCents, tax_behavior: 'exclusive' } }
        : {}),
      customer_details: {
        address: params.address,
        address_source: params.addressSource,
      },
      expand: ['line_items'],
    });

    const lineTaxCents: Record<string, number> = {};
    for (const li of calc.line_items?.data ?? []) {
      lineTaxCents[li.reference] = li.amount_tax ?? 0;
    }
    return {
      id: calc.id,
      taxCents: calc.tax_amount_exclusive ?? 0,
      shippingTaxCents: calc.shipping_cost?.amount_tax ?? 0,
      lineTaxCents,
    };
  }

  /**
   * Record a paid order's tax with Stripe Tax so it appears in Stripe's tax
   * reports and filings. Call once, after payment succeeds.
   */
  async createTaxTransaction(calculationId: string, reference: string): Promise<string> {
    const tx: any = await (this.stripe as any).tax.transactions.createFromCalculation({
      calculation: calculationId,
      reference,
    });
    return tx.id;
  }

  /** Refund part or all of a shop payment back to the card. */
  async createShopRefund(params: {
    paymentIntentId: string;
    amountCents: number;
    metadata: Record<string, string>;
  }): Promise<{ id: string; status: string | null }> {
    const refund = await this.stripe.refunds.create({
      payment_intent: params.paymentIntentId,
      amount: params.amountCents,
      reason: 'requested_by_customer',
      metadata: params.metadata,
    });
    this.logger.log(
      `Stripe shop refund ${refund.id}: ${params.amountCents} cents on ${params.paymentIntentId}`,
    );
    return { id: refund.id, status: refund.status };
  }

  /**
   * Reverse the tax on a refund in Stripe Tax, so the refunded tax drops out
   * of its reports. `flatAmountCents` is the refunded amount including tax.
   */
  async createTaxReversal(params: {
    originalTransactionId: string;
    reference: string;
    full: boolean;
    flatAmountCents: number;
  }): Promise<string> {
    const tx: any = await (this.stripe as any).tax.transactions.createReversal({
      original_transaction: params.originalTransactionId,
      reference: params.reference,
      mode: params.full ? 'full' : 'partial',
      ...(params.full ? {} : { flat_amount: -Math.abs(params.flatAmountCents) }),
    });
    return tx.id;
  }

  /**
   * Refund a succeeded PaymentIntent back to the original card.
   * Used for the consultation fee when the studio declines an inquiry.
   */
  async refundPaymentIntent(
    paymentIntentId: string,
  ): Promise<{ id: string; status: string | null }> {
    const refund = await this.stripe.refunds.create({
      payment_intent: paymentIntentId,
      reason: 'requested_by_customer',
    });
    this.logger.log(
      `Stripe refund created: ${refund.id} for PaymentIntent ${paymentIntentId} (${refund.status})`,
    );
    return { id: refund.id, status: refund.status };
  }
}
