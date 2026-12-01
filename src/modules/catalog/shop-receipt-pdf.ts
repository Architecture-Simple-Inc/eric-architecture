import PDFDocument from 'pdfkit';
import { ProductFulfillment, ShopOrder, ShopOrderItem } from '@prisma/client';
import { formatOrderNumber, StoredAddress } from './shop.util';

/** The order as the receipt needs it. */
export type ReceiptOrder = ShopOrder & { items: ShopOrderItem[] };

const INK = '#111111';
const MUTED = '#6b7280';
const RULE = '#e5e7eb';
const PROMO = '#6b21a8';

const money = (v: unknown) =>
  `$${Number(v).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

/**
 * The PDF receipt attached to the order confirmation email (and downloadable
 * from the order page).
 *
 * Helvetica throughout: it is built into every PDF reader, so nothing is
 * embedded, and it is the closest standard face to the website's system
 * sans-serif. The wording follows the order page.
 */
export function buildReceiptPdf(
  order: ReceiptOrder,
  options: { timeZone: string },
): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'LETTER',
    margins: { top: 54, bottom: 54, left: 60, right: 60 },
    info: {
      Title: `Receipt ${formatOrderNumber(order.number, order.createdAt)}`,
      Author: 'Architecture Simple Inc.',
    },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const when = (d: Date | null) =>
    d
      ? d.toLocaleString('en-US', {
          timeZone: options.timeZone,
          month: 'long',
          day: 'numeric',
          year: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          timeZoneName: 'short',
        })
      : '—';
  const rule = (y = doc.y) => {
    doc
      .moveTo(left, y)
      .lineTo(right, y)
      .lineWidth(0.5)
      .strokeColor(RULE)
      .stroke();
  };
  const ensureRoom = (needed: number) => {
    if (doc.y + needed > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
    }
  };

  // ── Header: the mark (a tall Λ) and the wordmark ──────────────
  const top = doc.y;
  doc
    .moveTo(left, top + 34)
    .lineTo(left + 9, top)
    .lineTo(left + 18, top + 34)
    .lineWidth(1.1)
    .strokeColor(INK)
    .stroke();
  doc
    .font('Helvetica')
    .fontSize(17)
    .fillColor(INK)
    .text('Architecture Simple', left + 30, top + 9, { lineBreak: false });
  doc
    .font('Helvetica-Bold')
    .fontSize(20)
    .text('Receipt', left, top + 6, { width, align: 'right' });
  doc.y = top + 52;
  rule();
  doc.moveDown(1);

  // ── Order facts and parties ────────────────────────────────────
  const number = formatOrderNumber(order.number, order.createdAt);
  const factsY = doc.y;
  const label = (t: string, x: number, y: number) =>
    doc
      .font('Helvetica')
      .fontSize(8.5)
      .fillColor(MUTED)
      .text(t.toUpperCase(), x, y, {
        characterSpacing: 0.4,
      });
  const value = (t: string, x: number, w: number) =>
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor(INK)
      .text(t, x, doc.y + 2, { width: w });

  const col = width / 2;
  label('Order', left, factsY);
  value(number, left, col - 10);
  doc.moveDown(0.6);
  label('Order placed', left, doc.y);
  value(when(order.createdAt), left, col - 10);
  doc.moveDown(0.6);
  label('Payment received', left, doc.y);
  value(when(order.paidAt), left, col - 10);
  const leftEnd = doc.y;

  const address = (a: StoredAddress | null | undefined) =>
    a
      ? [
          a.line1,
          a.line2,
          [a.city, [a.state, a.postalCode].filter(Boolean).join(' ')]
            .filter(Boolean)
            .join(', '),
          a.country,
        ]
          .filter(Boolean)
          .join('\n')
      : '';
  const billing = order.billingAddress as unknown as StoredAddress | null;
  const shipping = order.shippingAddress as unknown as StoredAddress | null;
  const hasPhysical = order.items.some(
    (i) => i.fulfillment === ProductFulfillment.PHYSICAL,
  );

  doc.y = factsY;
  label('Billed to', left + col, factsY);
  value(
    [order.customerName, order.email, order.phone, address(billing)]
      .filter(Boolean)
      .join('\n'),
    left + col,
    col,
  );
  if (hasPhysical && shipping) {
    doc.moveDown(0.6);
    label('Ship to', left + col, doc.y);
    value(
      [shipping.name, address(shipping)].filter(Boolean).join('\n'),
      left + col,
      col,
    );
  }
  doc.y = Math.max(leftEnd, doc.y) + 18;
  doc.x = left;

  // ── Items ──────────────────────────────────────────────────────
  const qtyX = left + width * 0.62;
  const unitX = left + width * 0.72;
  const amountX = left + width * 0.86;
  const amountW = right - amountX;
  const headerY = doc.y;
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(MUTED);
  doc.text('ITEM', left, headerY, { characterSpacing: 0.4 });
  doc.text('QTY', qtyX, headerY, { width: unitX - qtyX - 8, align: 'right' });
  doc.text('PRICE', unitX, headerY, {
    width: amountX - unitX - 8,
    align: 'right',
  });
  doc.text('AMOUNT', amountX, headerY, { width: amountW, align: 'right' });
  doc.y = headerY + 14;
  rule();
  doc.moveDown(0.6);

  for (const item of order.items) {
    ensureRoom(70);
    const rowY = doc.y;
    const descW = qtyX - left - 12;
    doc.font('Helvetica').fontSize(10).fillColor(INK);
    doc.text(String(item.quantity), qtyX, rowY, {
      width: unitX - qtyX - 8,
      align: 'right',
    });
    doc.text(money(item.unitPrice), unitX, rowY, {
      width: amountX - unitX - 8,
      align: 'right',
    });
    doc.text(money(item.lineSubtotal), amountX, rowY, {
      width: amountW,
      align: 'right',
    });
    doc.text(item.title, left, rowY, { width: descW });

    const details = [
      item.size && `Size ${item.size}`,
      item.color,
      item.fulfillment === ProductFulfillment.DIGITAL
        ? 'Digital download'
        : null,
    ]
      .filter(Boolean)
      .join(' · ');
    if (details) {
      doc
        .font('Helvetica')
        .fontSize(8.5)
        .fillColor(MUTED)
        .text(details, left, doc.y + 1, { width: descW });
    }
    if (item.promotionCode && item.regularUnitPrice !== null) {
      doc
        .font('Helvetica')
        .fontSize(8.5)
        .fillColor(PROMO)
        .text(
          `Promotional price (${item.promotionCode}) — regular ${money(item.regularUnitPrice)} each`,
          left,
          doc.y + 1,
          { width: descW },
        );
    }
    if (item.licenseAcceptedAt) {
      doc
        .font('Helvetica')
        .fontSize(8.5)
        .fillColor(MUTED)
        .text(
          `Single-construction-use license accepted electronically by ${order.customerName} (${order.email}) on ${when(item.licenseAcceptedAt)}. Acceptance of this agreement constitutes a digital signature from the purchaser.`,
          left,
          doc.y + 2,
          { width: descW },
        );
    }
    doc.moveDown(0.7);
    rule();
    doc.moveDown(0.6);
  }

  // ── Totals ─────────────────────────────────────────────────────
  ensureRoom(140);
  const totalsX = left + width * 0.55;
  const totalsW = right - totalsX;
  const total = (
    name: string,
    amount: string,
    opts: { bold?: boolean; color?: string } = {},
  ) => {
    const y = doc.y;
    doc
      .font(opts.bold ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(opts.bold ? 11 : 10)
      .fillColor(opts.color ?? INK);
    doc.text(name, totalsX, y, { width: totalsW * 0.6 });
    doc.text(amount, totalsX, y, { width: totalsW, align: 'right' });
    doc.moveDown(0.35);
  };
  total('Subtotal', money(order.subtotal));
  if (Number(order.discountTotal) > 0) {
    total(
      `Discount${order.discountCodeText ? ` (${order.discountCodeText})` : ''}`,
      `-${money(order.discountTotal)}`,
    );
  }
  if (hasPhysical) {
    total(
      'Shipping',
      Number(order.shippingTotal) > 0 ? money(order.shippingTotal) : 'Free',
    );
  }
  total('Taxes', money(order.taxTotal));
  doc
    .moveTo(totalsX, doc.y + 2)
    .lineTo(right, doc.y + 2)
    .lineWidth(0.5)
    .strokeColor(RULE)
    .stroke();
  doc.moveDown(0.5);
  total('Total paid', money(order.grandTotal), { bold: true });
  if (Number(order.refundedTotal) > 0) {
    total('Refunded', `-${money(order.refundedTotal)}`, { color: MUTED });
  }
  if (Number(order.promotionDiscountTotal) > 0) {
    doc
      .font('Helvetica')
      .fontSize(8.5)
      .fillColor(PROMO)
      .text(
        `You saved ${money(order.promotionDiscountTotal)} with promotional pricing (included above).`,
        totalsX,
        doc.y + 2,
        { width: totalsW, align: 'right' },
      );
  }

  // ── Footer ─────────────────────────────────────────────────────
  doc.moveDown(2.5);
  ensureRoom(70);
  doc.x = left;
  rule();
  doc.moveDown(0.8);
  doc
    .font('Helvetica')
    .fontSize(10)
    .fillColor(INK)
    .text('Thank you for your order.', left, doc.y, { width });
  doc
    .fontSize(8.5)
    .fillColor(MUTED)
    .text(
      'Questions about your order? Email contactus@architecturesimple.com with your order number. ' +
        'Returns, refunds and plan licensing are governed by our Shop Policy.',
      left,
      doc.y + 3,
      { width },
    );
  doc.moveDown(0.6);
  doc
    .fontSize(8.5)
    .fillColor(MUTED)
    .text('Architecture Simple Inc. · Keep It Simple.', left, doc.y, { width });

  doc.end();
  return done;
}
