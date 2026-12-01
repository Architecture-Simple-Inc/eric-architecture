import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProductFulfillment } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { MailerService } from 'src/utils/email/email.service';
import { esc, formatOrderNumber, StoredAddress } from './shop.util';
import { buildReceiptPdf } from './shop-receipt-pdf';

/** Matches SiteSettingsService's key and default (promotion dates use it too). */
const BUSINESS_TIMEZONE_KEY = 'business_timezone';
const DEFAULT_TIMEZONE = 'America/Los_Angeles';

const money = (v: unknown) => `$${Number(v).toFixed(2)}`;

/**
 * Customer emails for the Shop, sent from the contact mailbox — the address
 * the Shop Policy gives for orders, returns and refunds.
 */
@Injectable()
export class ShopEmailsService {
  private readonly logger = new Logger(ShopEmailsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mailer: MailerService,
    private readonly config: ConfigService,
  ) {}

  private frontendUrl() {
    const raw = this.config.get<string>('FRONTEND_URL', 'http://localhost:5173');
    return raw.split(',')[0].trim().replace(/\/$/, '');
  }

  /** The order page: receipt, downloads, tracking and refund requests. */
  orderUrl(orderId: string, token: string) {
    return `${this.frontendUrl()}/shop/order/${orderId}?token=${token}`;
  }

  private shell(title: string, body: string) {
    return `
    <div style="font-family: 'Segoe UI', Arial, Helvetica, sans-serif; max-width: 600px; margin: 0 auto; background: #fff; border: 1px solid #e5e7eb;">
      <div style="padding: 28px 32px 16px; border-bottom: 1px solid #e5e7eb;">
        <p style="margin: 0; font-size: 18px; letter-spacing: 0.5px; color: #111;">Architecture Simple</p>
        <h1 style="margin: 12px 0 0; font-size: 20px; font-weight: 600; color: #111;">${title}</h1>
      </div>
      <div style="padding: 24px 32px; color: #333; font-size: 14px; line-height: 1.6;">${body}</div>
      <div style="padding: 16px 32px 24px; border-top: 1px solid #e5e7eb; font-size: 12px; color: #6b7280;">
        Questions? Reply to this email or write to contactus@architecturesimple.com.<br/>
        © ${new Date().getFullYear()} Architecture Simple Inc. All rights reserved.
      </div>
    </div>`;
  }

  private button(href: string, label: string) {
    return `<a href="${esc(href)}" style="display: inline-block; margin: 8px 0 16px; padding: 10px 22px; border: 1px solid #111; color: #111; text-decoration: none; font-size: 14px;">${esc(label)}</a>`;
  }

  private address(a: StoredAddress | null | undefined) {
    if (!a) return '';
    return [
      a.name,
      a.line1,
      a.line2,
      [a.city, a.state, a.postalCode].filter(Boolean).join(', '),
      a.country,
    ]
      .filter(Boolean)
      .map(esc)
      .join('<br/>');
  }

  private async timeZone(): Promise<string> {
    const row = await this.prisma.siteSettings.findUnique({
      where: { key: BUSINESS_TIMEZONE_KEY },
    });
    try {
      if (row?.value) {
        new Intl.DateTimeFormat('en-US', { timeZone: row.value });
        return row.value;
      }
    } catch {
      /* fall through to the default */
    }
    return DEFAULT_TIMEZONE;
  }

  /** The PDF receipt for a paid order, or null if it has not been paid. */
  async receiptPdf(
    orderId: string,
  ): Promise<{ filename: string; content: Buffer } | null> {
    const order = await this.prisma.shopOrder.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order?.paidAt) return null;
    const content = await buildReceiptPdf(order, {
      timeZone: await this.timeZone(),
    });
    return {
      filename: `Architecture-Simple-Receipt-${formatOrderNumber(order.number, order.createdAt)}.pdf`,
      content,
    };
  }

  /** Receipt, sent once when the payment succeeds, with the PDF attached. */
  async sendReceipt(orderId: string) {
    const order = await this.prisma.shopOrder.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order) return;

    const number = formatOrderNumber(order.number, order.createdAt);
    const url = this.orderUrl(order.id, order.accessToken);
    const hasDigital = order.items.some((i) => i.fulfillment === ProductFulfillment.DIGITAL);
    const hasPhysical = order.items.some((i) => i.fulfillment === ProductFulfillment.PHYSICAL);
    const hasLicense = order.items.some((i) => i.licenseAcceptedAt);

    const rows = order.items
      .map((i) => {
        const options = [i.size && `Size ${i.size}`, i.color].filter(Boolean).join(' · ');
        const promo =
          i.promotionCode && i.regularUnitPrice !== null
            ? `<br/><span style="color:#6b21a8;font-size:12px;">Promotional price (${esc(i.promotionCode)}) — regular ${money(i.regularUnitPrice)} each</span>`
            : '';
        return `<tr>
          <td style="padding: 8px 0; border-bottom: 1px solid #f0f0f0;">${esc(i.title)}${
            options ? `<br/><span style="color:#6b7280;font-size:12px;">${esc(options)}</span>` : ''
          }${promo}</td>
          <td style="padding: 8px 0; border-bottom: 1px solid #f0f0f0; text-align: center;">${i.quantity}</td>
          <td style="padding: 8px 0; border-bottom: 1px solid #f0f0f0; text-align: right;">${money(i.lineSubtotal)}</td>
        </tr>`;
      })
      .join('');

    const totalRow = (label: string, value: string, bold = false) =>
      `<tr><td colspan="2" style="padding: 4px 0;${bold ? 'font-weight:600;' : ''}">${label}</td><td style="padding: 4px 0; text-align: right;${bold ? 'font-weight:600;' : ''}">${value}</td></tr>`;

    const body = `
      <p>Hi ${esc(order.customerName)},</p>
      <p>Thank you for your order. Your payment has been received.</p>
      <p style="margin: 0 0 4px;"><strong>Order ${esc(number)}</strong> · ${order.paidAt?.toLocaleDateString('en-US') ?? ''}</p>
      <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin: 12px 0;">
        <tr style="color:#6b7280; font-size:12px; text-transform:uppercase;">
          <td style="padding-bottom:6px;">Item</td><td style="padding-bottom:6px;text-align:center;">Qty</td><td style="padding-bottom:6px;text-align:right;">Amount</td>
        </tr>
        ${rows}
        ${totalRow('Subtotal', money(order.subtotal))}
        ${Number(order.discountTotal) > 0 ? totalRow(`Discount${order.discountCodeText ? ` (${esc(order.discountCodeText)})` : ''}`, `−${money(order.discountTotal)}`) : ''}
        ${Number(order.promotionDiscountTotal) > 0 ? `<tr><td colspan="3" style="padding: 4px 0; color:#6b21a8; font-size:12px;">You saved ${money(order.promotionDiscountTotal)} with promotional pricing (included above).</td></tr>` : ''}
        ${hasPhysical ? totalRow('Shipping', Number(order.shippingTotal) > 0 ? money(order.shippingTotal) : 'Free') : ''}
        ${totalRow('Taxes', money(order.taxTotal))}
        ${totalRow('Total paid', money(order.grandTotal), true)}
      </table>
      ${
        hasDigital
          ? `<p>Your downloads are ready on your order page. The link below is private to you — please don't share it.</p>`
          : ''
      }
      ${hasPhysical ? `<p>We'll email you a tracking number as soon as your order ships.</p>` : ''}
      ${this.button(url, hasDigital ? 'View order & download' : 'View your order')}
      ${
        hasPhysical && order.shippingAddress
          ? `<p style="margin-top:0;"><strong>Shipping to</strong><br/>${this.address(order.shippingAddress as unknown as StoredAddress)}</p>`
          : ''
      }
      ${
        hasLicense
          ? `<p style="font-size:12px;color:#6b7280;">Plans are licensed for a single construction at one location, as accepted at checkout. Acceptance of that agreement constitutes your digital signature. The full license is on your order page.</p>`
          : ''
      }
      <p style="font-size:12px;color:#6b7280;">Need a refund? You can request one from your order page. Physical items can be returned within 30 days of delivery; digital items are refundable only before they are downloaded. See our Shop Policy for details.</p>
    `;

    // The PDF is a courtesy copy: if it cannot be made, the email still goes.
    let receipt: { filename: string; content: Buffer } | null = null;
    try {
      receipt = await this.receiptPdf(order.id);
    } catch (err) {
      this.logger.error(
        `PDF receipt for ${number} failed: ${(err as Error).message}`,
      );
    }

    await this.mailer.sendMail({
      mailbox: 'contact',
      to: order.email,
      subject: `Your Architecture Simple order ${number}`,
      html: this.shell(
        'Thank you for your order',
        body +
          (receipt
            ? `<p style="font-size:12px;color:#6b7280;">Your receipt is attached as a PDF.</p>`
            : ''),
      ),
      attachments: receipt
        ? [{ ...receipt, contentType: 'application/pdf' }]
        : undefined,
    });
  }

  /**
   * A bank payment was made and is clearing. Sent once, when the order moves
   * to Payment processing; the receipt follows when the money arrives.
   */
  async sendBankPaymentProcessing(orderId: string, verificationUrl: string | null) {
    const order = await this.prisma.shopOrder.findUnique({ where: { id: orderId } });
    if (!order) return;
    const number = formatOrderNumber(order.number, order.createdAt);
    const verify = verificationUrl
      ? `<p>Because you entered your bank details by hand, your bank will receive two small deposits from Stripe within 1–2 business days. Confirm their amounts to start the payment:</p>
         ${this.button(verificationUrl, 'Confirm the deposits')}`
      : '';

    await this.mailer.sendMail({
      mailbox: 'contact',
      to: order.email,
      subject: `Order ${number} received – bank payment processing`,
      html: this.shell(
        'Thank you — your order is in',
        `<p>Hi ${esc(order.customerName)},</p>
         <p>We've received order <strong>${esc(number)}</strong> (${money(order.grandTotal)}). Bank payments usually take about 4 business days to clear; we'll send your receipt then, and ship or release your downloads as soon as it does.</p>
         ${verify}
         ${this.button(this.orderUrl(order.id, order.accessToken), 'View your order')}`,
      ),
    });
  }

  /** A bank payment that was clearing came back; the order is cancelled. */
  async sendBankPaymentFailed(orderId: string) {
    const order = await this.prisma.shopOrder.findUnique({ where: { id: orderId } });
    if (!order) return;
    const number = formatOrderNumber(order.number, order.createdAt);

    await this.mailer.sendMail({
      mailbox: 'contact',
      to: order.email,
      subject: `Payment for order ${number} did not go through`,
      html: this.shell(
        'Your bank payment did not go through',
        `<p>Hi ${esc(order.customerName)},</p>
         <p>Your bank returned the payment for order <strong>${esc(number)}</strong> (${money(order.grandTotal)}), so the order has been cancelled and nothing was charged. You're welcome to place it again with a card or another bank account.</p>
         <p>If you have questions, just reply to this email.</p>`,
      ),
    });
  }

  /** Shipping confirmation with the tracking number. */
  async sendShipped(orderId: string) {
    const order = await this.prisma.shopOrder.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order?.trackingNumber) return;
    const number = formatOrderNumber(order.number, order.createdAt);
    const shipped = order.items
      .filter((i) => i.fulfillment === ProductFulfillment.PHYSICAL)
      .map((i) => `<li>${esc(i.title)}${i.size ? ` · Size ${esc(i.size)}` : ''}${i.color ? ` · ${esc(i.color)}` : ''} × ${i.quantity}</li>`)
      .join('');

    await this.mailer.sendMail({
      mailbox: 'contact',
      to: order.email,
      subject: `Your order ${number} has shipped`,
      html: this.shell(
        'Your order is on its way',
        `<p>Hi ${esc(order.customerName)},</p>
         <p>Good news — order <strong>${esc(number)}</strong> has shipped.</p>
         <p><strong>Tracking number:</strong> <span style="font-family: monospace;">${esc(order.trackingNumber)}</span>${
           order.carrier ? `<br/><strong>Carrier:</strong> ${esc(order.carrier)}` : ''
         }</p>
         <ul style="padding-left: 18px;">${shipped}</ul>
         ${
           order.shippingAddress
             ? `<p><strong>Shipping to</strong><br/>${this.address(order.shippingAddress as unknown as StoredAddress)}</p>`
             : ''
         }
         ${this.button(this.orderUrl(order.id, order.accessToken), 'View your order')}`,
      ),
    });
  }

  /** The outcome of a refund request, or a refund the studio issued itself. */
  async sendRefundDecision(orderId: string, requestId: string) {
    const [order, request] = await Promise.all([
      this.prisma.shopOrder.findUnique({ where: { id: orderId } }),
      this.prisma.shopRefundRequest.findUnique({ where: { id: requestId } }),
    ]);
    if (!order || !request || request.status === 'PENDING') return;
    const number = formatOrderNumber(order.number, order.createdAt);
    const approved = request.status === 'APPROVED';

    const body = approved
      ? `<p>Hi ${esc(order.customerName)},</p>
         <p>We've refunded <strong>${money(request.amount)}</strong> for order <strong>${esc(number)}</strong> to your original payment method. It usually appears within 5–10 business days, depending on your bank.</p>
         ${request.adminNote && request.adminNote !== 'Issued by the studio' ? `<p>${esc(request.adminNote).replace(/\n/g, '<br/>')}</p>` : ''}`
      : `<p>Hi ${esc(order.customerName)},</p>
         <p>We've reviewed your refund request for order <strong>${esc(number)}</strong> and are unable to approve it.</p>
         ${request.adminNote ? `<p><strong>Reason:</strong><br/>${esc(request.adminNote).replace(/\n/g, '<br/>')}</p>` : ''}
         <p>If you have questions, just reply to this email.</p>`;

    await this.mailer.sendMail({
      mailbox: 'contact',
      to: order.email,
      subject: approved
        ? `Refund issued – order ${number}`
        : `About your refund request – order ${number}`,
      html: this.shell(
        approved ? 'Your refund has been issued' : 'Your refund request',
        `${body}${this.button(this.orderUrl(order.id, order.accessToken), 'View your order')}`,
      ),
    });
  }

  /** Acknowledges the request to the customer and tells the studio. */
  async sendRefundRequested(orderId: string, amount: number, reason: string) {
    const order = await this.prisma.shopOrder.findUnique({ where: { id: orderId } });
    if (!order) return;
    const number = formatOrderNumber(order.number, order.createdAt);

    try {
      await this.mailer.sendMail({
        mailbox: 'contact',
        to: order.email,
        subject: `Refund request received – order ${number}`,
        html: this.shell(
          'We received your refund request',
          `<p>Hi ${esc(order.customerName)},</p>
           <p>We've received your refund request for order <strong>${esc(number)}</strong> (${money(amount)}). We'll review it and email you once it's processed.</p>
           ${this.button(this.orderUrl(order.id, order.accessToken), 'View your order')}`,
        ),
      });
    } catch (err) {
      this.logger.error(`Refund acknowledgement for ${number} failed: ${(err as Error).message}`);
    }

    try {
      await this.mailer.sendMail({
        mailbox: 'contact',
        to: this.mailer.mailboxAddress('contact'),
        replyTo: order.email,
        subject: `Refund requested – order ${number}`,
        html: this.shell(
          'Refund requested',
          `<p><strong>${esc(order.customerName)}</strong> (${esc(order.email)}) requested a refund of <strong>${money(amount)}</strong> for order <strong>${esc(number)}</strong>.</p>
           <p><strong>Reason:</strong><br/>${esc(reason).replace(/\n/g, '<br/>')}</p>
           <p>Review it in the dashboard under Media → Orders.</p>`,
        ),
      });
    } catch (err) {
      this.logger.error(`Studio refund notice for ${number} failed: ${(err as Error).message}`);
    }
  }
}
