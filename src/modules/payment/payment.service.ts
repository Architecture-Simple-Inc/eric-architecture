import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { StripeService } from './stripe.service';
import { NotificationService } from '../notification/notification.service';
import { CreateCheckoutDto } from './dto/create-checkout.dto';
import {
  User,
  UserRole,
  Payment,
  PaymentType,
  PaymentStatus,
  ProposalStatus,
  ProposalType,
} from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { clientProjectLink } from 'src/common/notification-links';
import { InvoiceService } from '../project-manager/invoice/invoice.service';
import {
  intentState,
  isClearing,
  type IntentLike,
  type IntentState,
} from './payment-intent-state';

/**
 * Handles a PaymentIntent that another module created, whenever it moves.
 * Keyed by the intent's `metadata.kind`; see `registerPaymentIntentHandler`.
 */
export type PaymentIntentHandler = (
  paymentIntent: IntentLike,
  state: IntentState,
) => Promise<void>;

/**
 * Staff who may see any project's payment status. Everyone else sees only
 * projects they are the client of.
 */
const PAYMENT_STATUS_STAFF = new Set<UserRole>([
  UserRole.SUPER_ADMIN,
  UserRole.ADMIN,
  UserRole.FINANCE,
  UserRole.PROJECT_MANAGER,
  UserRole.HIGHER_MANAGER,
]);

/** Stripe events that report a PaymentIntent moving. */
const INTENT_EVENTS = new Set([
  'payment_intent.succeeded',
  'payment_intent.processing',
  'payment_intent.requires_action',
  'payment_intent.payment_failed',
  'payment_intent.canceled',
]);

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  /**
   * Stripe posts every event to the one webhook this module owns. Modules that
   * take payments of their own (the Shop) register here rather than this
   * module importing them, which would make the two depend on each other.
   */
  private readonly intentHandlers = new Map<string, PaymentIntentHandler>();

  registerPaymentIntentHandler(kind: string, handler: PaymentIntentHandler) {
    this.intentHandlers.set(kind, handler);
  }

  constructor(
    private prisma: PrismaService,
    private stripeService: StripeService,
    private notificationService: NotificationService,
    private config: ConfigService,
    // Invoices settle through this module's webhook but live in their own —
    // Stripe posts one endpoint, and splitting it would mean a second one to
    // register and keep in step.
    private invoices: InvoiceService,
  ) {}

  /**
   * Checks that a contract payment may be made and works out what it charges.
   */
  private async preparePayment(dto: CreateCheckoutDto) {
    const paymentType = dto.paymentType === 'LUMP_SUM'
      ? PaymentType.LUMP_SUM
      : PaymentType.INSTALLMENT;

    // A proposal the client never received must not be payable, regardless of
    // what the caller supplies.
    const proposal = await this.prisma.proposal.findUnique({
      where: { id: dto.proposalId },
      select: { id: true, status: true, projectRequestId: true },
    });

    if (!proposal) {
      throw new NotFoundException('Proposal not found');
    }

    if (proposal.projectRequestId !== dto.projectRequestId) {
      throw new BadRequestException(
        'Proposal does not belong to this project request',
      );
    }

    if (proposal.status === ProposalStatus.DRAFT) {
      throw new BadRequestException(
        'This proposal has not been sent to the client yet and cannot be paid',
      );
    }

    // Nothing may be paid for twice.
    //
    // There was no check here at all, so a client who came back to a stale
    // Stripe link, double-clicked Pay, or simply revisited a settled contract
    // could pay it again — and every completed row is summed into the firm's
    // revenue. One contract in this database had been paid six times over,
    // inflating Client Paid by $2.1m against a $420k contract.
    //
    // The slot is the contract for a lump sum, or one phase of it for an
    // installment, which is exactly how getPaymentStatus decides what shows as
    // paid. PENDING rows are deliberately not blocking: an abandoned checkout
    // leaves one behind, and treating that as settled would lock the client out
    // of paying at all.
    //
    // A bank payment still clearing counts as well: it cannot be called back,
    // so paying the same phase again would simply pay for it twice.
    const alreadyPaid = await this.prisma.payment.findFirst({
      where: {
        proposalId: dto.proposalId,
        paymentStatus: {
          in: [PaymentStatus.COMPLETED, PaymentStatus.PROCESSING],
        },
        ...(dto.stageId ? { stageId: dto.stageId } : { paymentType }),
      },
      select: { id: true, stageName: true, paymentStatus: true },
    });

    if (alreadyPaid?.paymentStatus === PaymentStatus.PROCESSING) {
      throw new BadRequestException(
        `A bank payment for ${alreadyPaid.stageName ? `"${alreadyPaid.stageName}"` : 'this contract'} is already on its way. It usually clears within 4 business days.`,
      );
    }
    if (alreadyPaid) {
      throw new BadRequestException(
        alreadyPaid.stageName
          ? `"${alreadyPaid.stageName}" has already been paid.`
          : 'This contract has already been paid in full.',
      );
    }

    // What is charged is decided here, from the contract, not taken from the
    // request. The browser's figure used to go straight to Stripe, so a
    // tampered request could pay any amount for a phase — and a promotional
    // discount has to be honoured the same way whatever the page sent.
    const amount = await this.expectedChargeAmount(
      dto.proposalId,
      paymentType,
      dto.stageId || null,
    );
    if (Math.abs(amount - Number(dto.amount)) > 0.005) {
      this.logger.warn(
        `Checkout for proposal ${dto.proposalId} sent ${dto.amount}; charging the contract amount ${amount}`,
      );
    }

    return { paymentType, amount };
  }

  /**
   * Starts paying a phase, or the whole contract, in the site's payment
   * window — by card or bank — and records the payment as pending.
   *
   * This replaced Stripe's hosted checkout page, which took cards only and
   * sent the client away from the site to pay.
   */
  async createPaymentIntent(dto: CreateCheckoutDto, user: User) {
    const paymentType = dto.paymentType === 'LUMP_SUM'
      ? PaymentType.LUMP_SUM
      : PaymentType.INSTALLMENT;

    // Earlier attempts at this same payment that were opened and never
    // finished (a closed window, a second tab) are closed first, so only one
    // can ever be paid. This runs before the checks below so that one which
    // turns out to have gone through after all is seen as paid.
    await this.closeOpenAttempts(
      user.id,
      dto.proposalId,
      dto.stageId || null,
      paymentType,
    );

    const { amount } = await this.preparePayment(dto);

    const payment = await this.prisma.payment.create({
      data: {
        userId: user.id,
        projectRequestId: dto.projectRequestId,
        proposalId: dto.proposalId,
        stageId: dto.stageId || null,
        stageName: dto.stageName || null,
        amount,
        paymentType,
        paymentStatus: PaymentStatus.PENDING,
      },
    });

    const description = dto.stageName
      ? `Payment for ${dto.stageName} — ${dto.projectName}`
      : `Lump sum payment — ${dto.projectName}`;
    let intent: { clientSecret: string; id: string };
    try {
      intent = await this.stripeService.createPaymentIntent({
        amount,
        description,
        metadata: {
          paymentId: payment.id,
          userId: user.id,
          projectRequestId: dto.projectRequestId,
          proposalId: dto.proposalId,
          stageId: dto.stageId || '',
          paymentType: dto.paymentType,
        },
      });
    } catch (err) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { paymentStatus: PaymentStatus.FAILED },
      });
      this.logger.error(
        `PaymentIntent for payment ${payment.id} failed: ${(err as Error).message}`,
      );
      throw new BadRequestException('Payment could not be started. Please try again.');
    }

    await this.prisma.payment.update({
      where: { id: payment.id },
      data: { stripePaymentIntentId: intent.id },
    });

    return {
      paymentId: payment.id,
      clientSecret: intent.clientSecret,
      amount,
      description,
    };
  }

  /** Cancels this client's unfinished attempts at the same payment. */
  private async closeOpenAttempts(
    userId: string,
    proposalId: string,
    stageId: string | null,
    paymentType: PaymentType,
  ) {
    const open = await this.prisma.payment.findMany({
      where: {
        userId,
        proposalId,
        paymentStatus: PaymentStatus.PENDING,
        stripePaymentIntentId: { not: null },
        ...(stageId ? { stageId } : { paymentType }),
      },
      select: { id: true, stripePaymentIntentId: true },
    });
    for (const p of open) {
      await this.stripeService.cancelPaymentIntent(p.stripePaymentIntentId!);
      try {
        const intent = await this.stripeService.retrievePaymentIntent(
          p.stripePaymentIntentId!,
        );
        await this.applyIntentToPayment(p.id, intent);
      } catch (err) {
        this.logger.warn(
          `Could not check earlier attempt ${p.id}: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Handle a Stripe webhook.
   *
   * Every PaymentIntent event is read the same way: what matters is where the
   * intent now stands, not which event said so. A bank payment sends several
   * over a few days — processing, then succeeded or payment_failed.
   */
  async handleWebhookEvent(event: { type: string; data: { object: unknown } }) {
    this.logger.log(`Received Stripe webhook event: ${event.type}`);

    if (INTENT_EVENTS.has(event.type)) {
      // A payment another module owns goes to its handler. Errors propagate
      // so the controller answers non-2xx and Stripe retries the delivery.
      await this.applyIntent(event.data.object as IntentLike);
      return;
    }

    // Stripe's hosted checkout page, which phases and invoices used before
    // the payment window. A session still open at the switch settles here.
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as {
        payment_intent?: string | { id: string } | null;
        metadata?: Record<string, string>;
      };
      const paymentIntentId =
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id;

      // Invoices settle through the same webhook but are not Payment rows —
      // they carry no proposal, so they were never a contract payment. The
      // metadata key is what tells the two apart.
      if (session.metadata?.invoiceId) {
        await this.invoices.markPaid(session.metadata.invoiceId, paymentIntentId);
        await this.notifyInvoice(session.metadata.invoiceId, 'paid');
        return;
      }

      const paymentId = session.metadata?.paymentId;
      if (!paymentId) return;
      const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
      if (!payment) {
        this.logger.warn(`Webhook: payment ${paymentId} not found in database`);
        return;
      }
      await this.completePayment(payment, paymentIntentId);
    }
  }

  /** Sends a PaymentIntent to whatever it pays for. */
  async applyIntent(intent: IntentLike) {
    const state = intentState(intent);
    const meta = intent?.metadata ?? {};
    const handler = meta.kind ? this.intentHandlers.get(meta.kind) : undefined;
    if (handler) return handler(intent, state);
    if (meta.invoiceId) return this.applyIntentToInvoice(meta.invoiceId, intent, state);
    if (meta.paymentId) return this.applyIntentToPayment(meta.paymentId, intent, state);
    if (meta.type === 'CONSULTATION_FEE') return this.applyIntentToConsultation(intent, state);
  }

  /**
   * Moves a contract payment along as its PaymentIntent does: from the
   * webhook, from the client's browser as the payment window closes, and from
   * the status page's own check. Every change is conditional on the state it
   * moves from, so arriving twice, or in any order, changes nothing.
   */
  async applyIntentToPayment(
    paymentId: string,
    intent: IntentLike,
    state: IntentState = intentState(intent),
  ) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) {
      this.logger.warn(`PaymentIntent ${intent.id} names unknown payment ${paymentId}`);
      return;
    }
    if (payment.stripePaymentIntentId && payment.stripePaymentIntentId !== intent.id) {
      this.logger.warn(
        `Payment ${paymentId} belongs to ${payment.stripePaymentIntentId}, not ${intent.id}`,
      );
      return;
    }

    if (state === 'succeeded') {
      await this.completePayment(payment, intent.id);
      return;
    }

    const what = payment.stageName ? `"${payment.stageName}"` : 'your lump sum payment';
    const amount = `$${Number(payment.amount).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
    const link = clientProjectLink(payment.projectRequestId, 'meetings');

    if (isClearing(state)) {
      const { count } = await this.prisma.payment.updateMany({
        where: { id: paymentId, paymentStatus: PaymentStatus.PENDING },
        data: { paymentStatus: PaymentStatus.PROCESSING },
      });
      if (count) {
        await this.notificationService.createNotification({
          userId: payment.userId,
          type: 'PAYMENT_PROCESSING',
          title: 'Bank payment on its way',
          message: `Your bank payment of ${amount} for ${what} is processing. It usually clears within 4 business days.`,
          link,
          projectRequestId: payment.projectRequestId,
        });
      }
      return;
    }

    if (state !== 'failed') return;

    if (payment.paymentStatus === PaymentStatus.PROCESSING) {
      const { count } = await this.prisma.payment.updateMany({
        where: { id: paymentId, paymentStatus: PaymentStatus.PROCESSING },
        data: { paymentStatus: PaymentStatus.FAILED },
      });
      if (!count) return;
      this.logger.warn(`Payment ${paymentId}: bank payment ${intent.id} failed`);
      await this.notificationService.createNotification({
        userId: payment.userId,
        type: 'PAYMENT_FAILED',
        title: 'Bank payment did not go through',
        message: `Your bank payment of ${amount} for ${what} did not go through. Please pay it again from your project.`,
        link,
        projectRequestId: payment.projectRequestId,
      });
      await this.notificationService.createNotificationsForAdminsAndPMs({
        type: 'PAYMENT_FAILED',
        title: 'Client bank payment failed',
        message: `A bank payment of ${amount} for ${payment.stageName ? `"${payment.stageName}"` : 'a lump sum'} was returned by the client's bank. It is payable again.`,
        projectRequestId: payment.projectRequestId,
      });
    } else if (
      payment.paymentStatus === PaymentStatus.PENDING &&
      intent.status === 'canceled'
    ) {
      // An attempt that was closed unpaid. Nothing to tell anyone.
      await this.prisma.payment.updateMany({
        where: { id: paymentId, paymentStatus: PaymentStatus.PENDING },
        data: { paymentStatus: PaymentStatus.FAILED },
      });
    }
  }

  /** Marks a contract payment received and tells the client. */
  private async completePayment(payment: Payment, paymentIntentId?: string) {
    const { count } = await this.prisma.payment.updateMany({
      where: {
        id: payment.id,
        paymentStatus: {
          in: [PaymentStatus.PENDING, PaymentStatus.PROCESSING, PaymentStatus.FAILED],
        },
      },
      data: {
        paymentStatus: PaymentStatus.COMPLETED,
        ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
      },
    });
    if (!count) {
      this.logger.log(`Payment ${payment.id} already settled`);
      return;
    }

    await this.notificationService.createNotification({
      userId: payment.userId,
      type: 'PAYMENT_CONFIRMED',
      title: 'Payment Confirmed',
      message: payment.stageName
        ? `Your payment of $${Number(payment.amount)} for "${payment.stageName}" has been confirmed.`
        : `Your lump sum payment of $${Number(payment.amount)} has been confirmed.`,
      link: payment.projectRequestId
        ? clientProjectLink(payment.projectRequestId, 'meetings')
        : '/user-dashboard',
      projectRequestId: payment.projectRequestId || undefined,
    });

    this.logger.log(`Payment ${payment.id} marked as COMPLETED`);
  }

  /** Moves an invoice along as its payment does, and tells the client. */
  private async applyIntentToInvoice(
    invoiceId: string,
    intent: IntentLike,
    state: IntentState,
  ) {
    const change = await this.invoices.applyIntent(invoiceId, intent, state);
    if (change) await this.notifyInvoice(invoiceId, change);
  }

  private async notifyInvoice(
    invoiceId: string,
    change: 'paid' | 'processing' | 'failed',
  ) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        name: true,
        amount: true,
        projectRequestId: true,
        projectRequest: { select: { userId: true } },
      },
    });
    if (!invoice) return;
    this.logger.log(`Invoice ${invoiceId}: ${change}`);

    const amount = `$${Number(invoice.amount).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
    const link = clientProjectLink(invoice.projectRequestId, 'meetings');
    const message = {
      paid: {
        type: 'PAYMENT_CONFIRMED',
        title: 'Invoice Paid',
        message: `Your payment of ${amount} for "${invoice.name}" has been confirmed.`,
      },
      processing: {
        type: 'PAYMENT_PROCESSING',
        title: 'Bank payment on its way',
        message: `Your bank payment of ${amount} for "${invoice.name}" is processing. It usually clears within 4 business days.`,
      },
      failed: {
        type: 'PAYMENT_FAILED',
        title: 'Bank payment did not go through',
        message: `Your bank payment of ${amount} for "${invoice.name}" did not go through. Please pay the invoice again.`,
      },
    }[change];

    if (invoice.projectRequest?.userId) {
      await this.notificationService.createNotification({
        userId: invoice.projectRequest.userId,
        ...message,
        link,
        projectRequestId: invoice.projectRequestId,
      });
    }
    if (change === 'failed') {
      await this.notificationService.createNotificationsForAdminsAndPMs({
        type: 'PAYMENT_FAILED',
        title: 'Client bank payment failed',
        message: `A bank payment of ${amount} for invoice "${invoice.name}" was returned by the client's bank. The invoice is unpaid again.`,
        projectRequestId: invoice.projectRequestId,
      });
    }
  }

  /**
   * A consultation fee paid by bank: the inquiry went ahead while it cleared,
   * so here it is marked paid — or failed, if the bank returned it.
   */
  private async applyIntentToConsultation(intent: IntentLike, state: IntentState) {
    // The inquiry is created from the client's browser once they have paid,
    // and reads the payment's state itself at that point. An event that
    // arrives before then has nothing to update.
    const request = await this.prisma.projectRequest.findFirst({
      where: { consultationPaymentId: intent.id },
      select: {
        id: true,
        projectName: true,
        userId: true,
        consultationPaymentStatus: true,
      },
    });
    if (!request) return;

    if (state === 'succeeded' && request.consultationPaymentStatus !== 'PAID') {
      await this.prisma.projectRequest.update({
        where: { id: request.id },
        data: { consultationPaymentStatus: 'PAID' },
      });
      this.logger.log(`Consultation fee for inquiry ${request.id} cleared`);
      return;
    }

    if (state === 'failed' && request.consultationPaymentStatus === 'PROCESSING') {
      await this.prisma.projectRequest.update({
        where: { id: request.id },
        data: { consultationPaymentStatus: 'FAILED' },
      });
      this.logger.warn(`Consultation fee for inquiry ${request.id} failed`);
      if (request.userId) {
        await this.notificationService.createNotification({
          userId: request.userId,
          type: 'PAYMENT_FAILED',
          title: 'Consultation fee did not go through',
          message: `Your bank payment of the consultation fee for "${request.projectName}" did not go through. We will be in touch about paying it another way.`,
          link: '/user-dashboard',
          projectRequestId: request.id,
        });
      }
      await this.notificationService.createNotificationsForAdminsAndPMs({
        type: 'PAYMENT_FAILED',
        title: 'Consultation fee failed',
        message: `The bank payment of the consultation fee for "${request.projectName}" was returned by the client's bank.`,
        projectRequestId: request.id,
      });
    }
  }

  /**
   * Confirm a payment the client has just made, by asking Stripe — the
   * webhook may be slow, and never arrives on a machine Stripe cannot reach.
   */
  async confirmPayment(paymentId: string, userId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });

    if (!payment) throw new NotFoundException('Payment not found');
    if (payment.userId !== userId) throw new BadRequestException('Unauthorized');

    // Paid in the payment window.
    const unsettled =
      payment.paymentStatus === PaymentStatus.PENDING ||
      payment.paymentStatus === PaymentStatus.PROCESSING;
    if (unsettled && payment.stripePaymentIntentId && !payment.stripeSessionId) {
      try {
        const intent = await this.stripeService.retrievePaymentIntent(
          payment.stripePaymentIntentId,
        );
        await this.applyIntentToPayment(payment.id, intent);
      } catch (err) {
        this.logger.error('Failed to verify payment with Stripe', err);
      }
      return this.prisma.payment.findUnique({ where: { id: paymentId } });
    }

    // Paid on Stripe's hosted checkout page.
    if (payment.paymentStatus === 'PENDING' && payment.stripeSessionId) {
      try {
        const session = await this.stripeService.retrieveSession(payment.stripeSessionId);
        if (session.payment_status === 'paid') {
          await this.prisma.payment.update({
            where: { id: paymentId },
            data: {
              paymentStatus: PaymentStatus.COMPLETED,
              stripePaymentIntentId: typeof session.payment_intent === 'string'
                ? session.payment_intent
                : session.payment_intent?.id,
            },
          });
          return { ...payment, paymentStatus: 'COMPLETED' };
        }
      } catch (err) {
        this.logger.error('Failed to verify payment with Stripe', err);
      }
    }

    return payment;
  }

  /**
   * What a contract is billed at: its service lines added up.
   *
   * Falls back to the stored total for a proposal that carries no lines at all
   * — there is nothing else to quote there, and returning zero would tell a
   * client they owe nothing.
   */
  private sumOfServices(
    services: { amount: unknown }[],
    storedTotal: unknown,
    discount: unknown = 0,
  ): number {
    if (!services?.length) return Number(storedTotal || 0);
    return this.discountedServiceAmounts(services, discount).reduce(
      (sum, a) => sum + a,
      0,
    );
  }

  /**
   * Each service line's fee after the contract's promotional discount,
   * spread in proportion to the line's share of the fee and rounded to the
   * cent, with the last line absorbing the rounding so the lines add up to
   * exactly the discounted fee. With no discount the lines are unchanged.
   */
  discountedServiceAmounts(
    services: { amount: unknown }[],
    discount: unknown,
  ): number[] {
    const cents = services.map((s) => Math.round(Number(s.amount || 0) * 100));
    const total = cents.reduce((a, b) => a + b, 0);
    const off = Math.min(Math.round(Number(discount || 0) * 100), total);
    if (!(off > 0) || !(total > 0)) return cents.map((c) => c / 100);

    let remaining = off;
    return cents.map((c, i) => {
      const share =
        i === cents.length - 1 ? remaining : Math.round((off * c) / total);
      const taken = Math.min(share, c, remaining);
      remaining -= taken;
      return (c - taken) / 100;
    });
  }

  /**
   * The amount a checkout must charge: the whole contract for a lump sum,
   * else the one phase (base contract: the stage at that position; amendment:
   * the service line itself, which is how its installments are keyed).
   */
  private async expectedChargeAmount(
    proposalId: string,
    paymentType: PaymentType,
    stageId: string | null,
  ): Promise<number> {
    const proposal = await this.prisma.proposal.findUnique({
      where: { id: proposalId },
      select: {
        projectRequestId: true,
        proposalType: true,
        totalAmount: true,
        promotionDiscount: true,
        services: { select: { id: true, amount: true }, orderBy: { order: 'asc' } },
      },
    });
    if (!proposal) throw new NotFoundException('Proposal not found');

    const amounts = this.discountedServiceAmounts(
      proposal.services,
      proposal.promotionDiscount,
    );
    let amount: number;
    if (paymentType === PaymentType.LUMP_SUM || !stageId) {
      amount = this.sumOfServices(
        proposal.services,
        proposal.totalAmount,
        proposal.promotionDiscount,
      );
    } else if (proposal.proposalType === ProposalType.AMENDMENT) {
      const idx = proposal.services.findIndex((s) => s.id === stageId);
      if (idx < 0) throw new BadRequestException('Unknown amendment phase.');
      amount = amounts[idx];
    } else {
      const stages = await this.prisma.projectStage.findMany({
        where: { projectRequestId: proposal.projectRequestId },
        orderBy: { order: 'asc' },
        select: { id: true },
      });
      const idx = stages.findIndex((st) => st.id === stageId);
      if (idx < 0) throw new BadRequestException('Unknown phase.');
      amount = amounts[idx] ?? 0;
    }

    amount = Math.round(amount * 100) / 100;
    if (!(amount > 0)) {
      throw new BadRequestException('There is nothing to pay for this item.');
    }
    return amount;
  }

  /**
   * Get payment status for all stages of a project
   */
  async getPaymentStatus(
    projectRequestId: string,
    user: Pick<User, 'id' | 'role'>,
  ) {
    // The project's own client, or staff. This used to answer any signed-in
    // account that knew a project's id — amounts, what was paid, and
    // whether the consultation fee had cleared.
    const owner = await this.prisma.projectRequest.findUnique({
      where: { id: projectRequestId },
      select: { userId: true },
    });
    if (!owner) throw new NotFoundException('Project not found');
    if (owner.userId !== user.id && !PAYMENT_STATUS_STAFF.has(user.role)) {
      throw new ForbiddenException('Not authorized to view payments for this project');
    }

    // Fetch ALL payments (including PENDING) to diagnose sync issues
    let payments = await this.prisma.payment.findMany({
      where: {
        projectRequestId,
      },
    });

    // SELF-HEALING: If we find PENDING payments, check their status with Stripe in real-time
    const pendingPayments = payments.filter(p => p.paymentStatus === 'PENDING' && p.stripeSessionId);
    if (pendingPayments.length > 0) {
      for (const p of pendingPayments) {
        try {
          const session = await this.stripeService.retrieveSession(p.stripeSessionId as string);
          
          if (session.payment_status === 'paid') {
            const updated = await this.prisma.payment.update({
              where: { id: p.id },
              data: {
                paymentStatus: PaymentStatus.COMPLETED,
                stripePaymentIntentId: typeof session.payment_intent === 'string' 
                  ? session.payment_intent 
                  : session.payment_intent?.id,
              },
            });
            // Update our local list
            const idx = payments.findIndex(item => item.id === p.id);
            if (idx !== -1) payments[idx] = updated;
          }
        } catch (error) {
          // Silently fail or log to a logger in production
        }
      }
    }

    // The same for payments made in the payment window: anything still
    // clearing, and attempts from the last day that may have gone through
    // without the webhook saying so yet.
    const dayAgo = Date.now() - 86_400_000;
    const unsettled = payments.filter(
      (p) =>
        p.stripePaymentIntentId &&
        !p.stripeSessionId &&
        (p.paymentStatus === PaymentStatus.PROCESSING ||
          (p.paymentStatus === PaymentStatus.PENDING && p.createdAt.getTime() > dayAgo)),
    );
    for (const p of unsettled) {
      try {
        const intent = await this.stripeService.retrievePaymentIntent(p.stripePaymentIntentId!);
        await this.applyIntentToPayment(p.id, intent);
      } catch {
        // Stripe unreachable: the webhook remains free to settle it.
      }
    }
    if (unsettled.length) {
      payments = await this.prisma.payment.findMany({ where: { projectRequestId } });
    }

    // Now filter for COMPLETED ones for calculations, but keep raw list for debugging
    const completedPayments = payments.filter(p => p.paymentStatus === 'COMPLETED');
    // Bank payments on their way: not paid yet, but not payable again either.
    const processingPayments = payments.filter(
      (p) => p.paymentStatus === PaymentStatus.PROCESSING,
    );

    // Get the proposal to check payment type.
    // Only an ACCEPTED base proposal creates a payment obligation — a DRAFT that
    // was never sent must never drive the client's amount due. Amendments are
    // billed separately below, so they are excluded here.
    const proposal = await this.prisma.proposal.findFirst({
      where: {
        projectRequestId,
        status: ProposalStatus.ACCEPTED,
        proposalType: ProposalType.NORMAL,
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        paymentMethod: true,
        paymentType: true,
        totalAmount: true,
        promotionDiscount: true,
        services: {
          select: { id: true, name: true, amount: true, order: true },
          orderBy: { order: 'asc' },
        },
        projectRequest: {
          select: { consultationPaymentId: true },
        },
      },
    });

    const project = await this.prisma.projectRequest.findUnique({
      where: { id: projectRequestId },
      select: { consultationPaymentId: true, consultationPaymentStatus: true },
    });

    // Get stages
    const stages = await this.prisma.projectStage.findMany({
      where: { projectRequestId },
      orderBy: { order: 'asc' },
    });

    const isLumpSum = proposal?.paymentMethod === 'lumpSum' ||
                      proposal?.paymentMethod === 'LUMP_SUM' ||
                      proposal?.paymentType === 'LUMP_SUM';

    // An amendment is a separate proposal with its own payments, billed in the
    // amendmentPayments block below. Those payments live under the same
    // projectRequestId, so anything carrying another proposal's id has to be
    // excluded here — counting them is what marked a $10 contract "fully paid"
    // once a $1 amendment was settled. Payments predating proposalId being
    // recorded fall back to the base contract.
    const baseProposalPayments = completedPayments.filter(
      p => !p.proposalId || p.proposalId === proposal?.id,
    );

    const isLumpSumPaid = baseProposalPayments.some(p => p.paymentType === 'LUMP_SUM');

    // Build a map of paid stages. Only COMPLETED payments count — a checkout
    // session that was started and abandoned must not unlock a phase.
    const paidStageIds = new Set(
      baseProposalPayments
        .filter(p => p.paymentType === 'INSTALLMENT' && p.stageId)
        .map(p => p.stageId),
    );
    const baseProcessing = processingPayments.filter(
      (p) => !p.proposalId || p.proposalId === proposal?.id,
    );
    const isLumpSumProcessing = baseProcessing.some((p) => p.paymentType === 'LUMP_SUM');
    const processingStageIds = new Set(
      baseProcessing
        .filter((p) => p.paymentType === 'INSTALLMENT' && p.stageId)
        .map((p) => p.stageId),
    );

    // Phase prices after any promotional discount — the same figures the Pay
    // buttons are charged at (see expectedChargeAmount).
    const phaseAmounts = proposal
      ? this.discountedServiceAmounts(proposal.services, proposal.promotionDiscount)
      : [];

    // Build payment status per stage
    const stagePaymentStatus = stages.map((stage, idx) => {
      // Find corresponding service for pricing
      const amount = phaseAmounts[idx] ?? 0;

      // Deliverables need both halves: the phase has to be finished AND paid
      // for. Payment alone would expose folders for unfinished phases;
      // completion alone would hand over work that hasn't been paid for.
      const stageCompleted = stage.status === 'COMPLETED';

      if (isLumpSum) {
        return {
          stageId: stage.id,
          stageName: stage.name,
          amount,
          paid: isLumpSumPaid,
          processing: !isLumpSumPaid && isLumpSumProcessing,
          completed: stageCompleted,
          // only show pay for lump sum at top level
          canPay: !isLumpSumPaid && !isLumpSumProcessing,
          canViewFiles: isLumpSumPaid && stageCompleted,
        };
      }

      // Installment logic
      const isPaid = paidStageIds.has(stage.id);
      const isProcessing = !isPaid && processingStageIds.has(stage.id);
      // Can pay if: previous stage is completed or it's the first stage
      const previousCompleted = idx === 0 || stages[idx - 1]?.status === 'COMPLETED';

      return {
        stageId: stage.id,
        stageName: stage.name,
        amount,
        paid: isPaid,
        processing: isProcessing,
        completed: stageCompleted,
        canPay: !isPaid && !isProcessing && previousCompleted,
        canViewFiles: isPaid && stageCompleted,
      };
    });

    // ─── Amendment Proposals Payment Status ────────────────────────────
    // Every amendment the client has actually received is surfaced, not just
    // the accepted ones — otherwise an amendment awaiting signature is simply
    // invisible and the client has no idea why they cannot pay it.
    const amendmentProposals = await this.prisma.proposal.findMany({
      where: {
        projectRequestId,
        proposalType: 'AMENDMENT',
        status: {
          in: [
            ProposalStatus.SENT,
            ProposalStatus.VIEWED,
            ProposalStatus.ACCEPTED,
          ],
        },
      },
      select: {
        id: true,
        proposalNumber: true,
        title: true,
        projectName: true,
        totalAmount: true,
        status: true,
        paymentMethod: true,
        paymentType: true,
        services: {
          select: { id: true, name: true, amount: true, order: true },
          orderBy: { order: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Build amendment payment status
    const amendmentPayments = amendmentProposals.map((ap) => {
      // Amount Due is the sum of the lines the client is actually billed for,
      // not `totalAmount`.
      //
      // `totalAmount` carries tax on top of the service lines, but every Pay
      // button charges a line amount — so a by-phase amendment collected the
      // subtotal, marked itself settled, and left the tax uncharged while the
      // header had been quoting the larger figure all along. Quoting the same
      // number the buttons charge makes the two agree for every project,
      // whatever its lines add up to.
      const amountDue = this.sumOfServices(ap.services, ap.totalAmount);
      const amendmentIsLumpSum =
        ap.paymentMethod === 'lumpSum' ||
        ap.paymentMethod === 'LUMP_SUM' ||
        ap.paymentType === PaymentType.LUMP_SUM;

      const paymentsForAmendment = completedPayments.filter(
        (p) => p.proposalId === ap.id,
      );
      const paidStageIdsForAmendment = new Set(
        paymentsForAmendment.map((p) => p.stageId).filter(Boolean),
      );
      const processingForAmendment = processingPayments.filter(
        (p) => p.proposalId === ap.id,
      );
      const processingIdsForAmendment = new Set(
        processingForAmendment.map((p) => p.stageId).filter(Boolean),
      );

      // Lump sum: one payment clears it. By-phase: each service is billed as
      // its own installment, mirroring how the base proposal works.
      const servicePayments = ap.services.map((s) => ({
        serviceId: s.id,
        name: s.name,
        amount: Number(s.amount),
        paid: amendmentIsLumpSum
          ? paymentsForAmendment.length > 0
          : paidStageIdsForAmendment.has(s.id),
        processing: amendmentIsLumpSum
          ? processingForAmendment.length > 0
          : processingIdsForAmendment.has(s.id),
      }));

      const isPaid = amendmentIsLumpSum
        ? paymentsForAmendment.length > 0
        : servicePayments.length > 0 && servicePayments.every((s) => s.paid);

      const awaitingSignature = ap.status !== ProposalStatus.ACCEPTED;
      const lumpSumProcessing =
        amendmentIsLumpSum && !isPaid && processingForAmendment.length > 0;

      return {
        proposalId: ap.id,
        proposalNumber: ap.proposalNumber,
        title: ap.title || ap.projectName,
        projectName: ap.projectName,
        amount: amountDue,
        paid: isPaid,
        processing: lumpSumProcessing,
        status: ap.status,
        // The client must sign the amendment contract before it becomes payable.
        awaitingSignature,
        canPay: !awaitingSignature && !isPaid && !lumpSumProcessing,
        paymentMethod: amendmentIsLumpSum ? 'LUMP_SUM' : 'INSTALLMENT',
        services: servicePayments,
      };
    });

    return {
      paymentMethod: isLumpSum ? 'LUMP_SUM' : 'INSTALLMENT',
      // Same basis as the amendments above: what the Pay buttons will actually
      // charge, so the contract header and its phases reconcile.
      totalAmount: proposal
        ? this.sumOfServices(
            proposal.services,
            proposal.totalAmount,
            proposal.promotionDiscount,
          )
        : 0,
      promotionDiscount: proposal?.promotionDiscount
        ? Number(proposal.promotionDiscount)
        : 0,
      // Paired with totalAmount above, which is the base contract only.
      totalPaid: baseProposalPayments.reduce((sum, p) => sum + Number(p.amount), 0),
      totalPaidIncludingAmendments: completedPayments.reduce(
        (sum, p) => sum + Number(p.amount),
        0,
      ),
      lumpSumPaid: isLumpSumPaid,
      lumpSumProcessing: !isLumpSumPaid && isLumpSumProcessing,
      consultationPaid:
        !!project?.consultationPaymentId &&
        project.consultationPaymentStatus === 'PAID',
      consultationProcessing:
        !!project?.consultationPaymentId &&
        project.consultationPaymentStatus === 'PROCESSING',
      stages: stagePaymentStatus,
      proposal: proposal ? {
        id: proposal.id,
        services: proposal.services,
      } : null,
      amendmentPayments,
    };
  }

  /**
   * Get user's payment history
   */
  async getMyPayments(userId: string) {
    return this.prisma.payment.findMany({
      where: { userId },
      include: {
        projectRequest: { select: { id: true, projectName: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Get payments for a project (admin view)
   */
  async getProjectPayments(projectRequestId: string) {
    return this.prisma.payment.findMany({
      where: { projectRequestId },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Read the current admin-adjustable consultation fee (USD), falling back
   * to $250 if no rate has been saved yet.
   */
  private async getConsultationFeeUsd(): Promise<number> {
    const setting = await this.prisma.siteSettings.findUnique({
      where: { key: 'consultation_fee_usd' },
    });
    const parsed = setting ? parseFloat(setting.value) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 250;
  }

  /**
   * Create a PaymentIntent for the consultation fee
   */
  async createConsultationIntent(user: User) {
    const amount = await this.getConsultationFeeUsd();
    const { clientSecret, id } = await this.stripeService.createPaymentIntent({
      amount,
      metadata: {
        userId: user.id,
        type: 'CONSULTATION_FEE',
      },
      description: `Consultation Fee — ${user.name || user.email}`,
    });

    return {
      clientSecret,
      paymentIntentId: id,
      amount,
    };
  }

  /**
   * Verify that a consultation fee PaymentIntent is valid and paid — or, for
   * a bank payment, on its way. Returns which, for the inquiry to record:
   * the inquiry goes ahead while a bank payment clears, but only a PAID fee
   * counts as revenue.
   */
  async verifyConsultationPayment(
    paymentIntentId: string,
    userId: string,
  ): Promise<'PAID' | 'PROCESSING'> {
    try {
      const intent = await this.stripeService.retrievePaymentIntent(paymentIntentId);
      const state = intentState(intent);

      if (state !== 'succeeded' && !isClearing(state)) {
        throw new BadRequestException('Payment has not gone through yet');
      }

      const expectedFeeUsd = await this.getConsultationFeeUsd();
      if (intent.amount !== Math.round(expectedFeeUsd * 100)) {
        throw new BadRequestException('Incorrect payment amount');
      }

      if (intent.metadata.userId !== userId) {
        throw new BadRequestException('Payment was made by a different user');
      }

      return state === 'succeeded' ? 'PAID' : 'PROCESSING';
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      this.logger.error(`Failed to verify payment intent ${paymentIntentId}`, err);
      throw new BadRequestException('Invalid payment intent');
    }
  }

  /**
   * Consultation-fee PaymentIntent for a visitor who has NO account yet
   * (public New Project flow). The intent carries the typed email instead of a
   * userId; verification later matches on that email.
   */
  async createConsultationIntentPublic(email: string) {
    const normalizedEmail = (email || '').toLowerCase().trim();
    if (!normalizedEmail) {
      throw new BadRequestException('Email is required');
    }

    const amount = await this.getConsultationFeeUsd();
    const { clientSecret, id } = await this.stripeService.createPaymentIntent({
      amount,
      metadata: {
        type: 'CONSULTATION_FEE',
        email: normalizedEmail,
        anonymous: 'true',
      },
      description: `Consultation Fee — ${normalizedEmail} (no account)`,
    });

    return { clientSecret, paymentIntentId: id, amount };
  }

  /**
   * Verify an account-less consultation payment. Checks status, amount, that
   * the intent was raised for this email, and — the replay guard — that no
   * other project request has already consumed it.
   */
  async verifyConsultationPaymentAnonymous(
    paymentIntentId: string,
    email: string,
  ): Promise<'PAID' | 'PROCESSING'> {
    const normalizedEmail = (email || '').toLowerCase().trim();

    let intent: Awaited<ReturnType<StripeService['retrievePaymentIntent']>>;
    try {
      intent = await this.stripeService.retrievePaymentIntent(paymentIntentId);
    } catch (err) {
      this.logger.error(`Failed to retrieve payment intent ${paymentIntentId}`, err);
      throw new BadRequestException('Invalid payment intent');
    }

    const state = intentState(intent);
    if (state !== 'succeeded' && !isClearing(state)) {
      throw new BadRequestException('Payment has not gone through yet');
    }

    const expectedFeeUsd = await this.getConsultationFeeUsd();
    if (intent.amount !== Math.round(expectedFeeUsd * 100)) {
      throw new BadRequestException('Incorrect payment amount');
    }

    if (intent.metadata?.type !== 'CONSULTATION_FEE') {
      throw new BadRequestException('Payment is not a consultation fee');
    }

    if (
      normalizedEmail &&
      intent.metadata?.email &&
      intent.metadata.email.toLowerCase().trim() !== normalizedEmail
    ) {
      throw new BadRequestException(
        'This payment was made for a different email address',
      );
    }

    const alreadyUsed = await this.prisma.projectRequest.findFirst({
      where: { consultationPaymentId: paymentIntentId },
      select: { id: true },
    });
    if (alreadyUsed) {
      throw new BadRequestException(
        'This payment has already been used for another project request',
      );
    }

    return state === 'succeeded' ? 'PAID' : 'PROCESSING';
  }

  /**
   * The dollar amount actually charged on a consultation PaymentIntent — the
   * figure to snapshot on a ConsultationRefund and refund back to the card.
   */
  async getPaidConsultationAmount(paymentIntentId: string): Promise<number> {
    try {
      const intent = await this.stripeService.retrievePaymentIntent(paymentIntentId);
      return (intent.amount ?? 0) / 100;
    } catch (err) {
      this.logger.error(
        `Failed to read amount for PaymentIntent ${paymentIntentId}`,
        err,
      );
      // Fall back to the configured fee so a refund record can still be raised.
      return this.getConsultationFeeUsd();
    }
  }

  /**
   * Refund a consultation fee to the card or bank account it came from.
   * Returns the Stripe refund id so the
   * caller can record it against the ConsultationRefund row.
   */
  async refundConsultationPayment(paymentIntentId: string) {
    try {
      return await this.stripeService.refundPaymentIntent(paymentIntentId);
    } catch (err) {
      this.logger.error(
        `Failed to refund consultation PaymentIntent ${paymentIntentId}`,
        err,
      );
      throw new BadRequestException(
        (err as Error)?.message || 'Stripe refund failed',
      );
    }
  }
}
