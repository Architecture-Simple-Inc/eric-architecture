/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- the mailer and database are faked with untyped jest mocks */
import { ShopItemType } from '@prisma/client';
import { licenseRequired } from './catalog.constants';
import { buildReceiptPdf, ReceiptOrder } from './shop-receipt-pdf';

describe('licenseRequired', () => {
  it('plans always carry the plan license', () => {
    expect(licenseRequired(ShopItemType.PLANS, false)).toBe(true);
  });
  it('merchandise never does, even if the flag was ticked', () => {
    expect(licenseRequired(ShopItemType.MERCHANDISE, true)).toBe(false);
  });
  it('other digital items follow the flag', () => {
    expect(licenseRequired(ShopItemType.DIGITAL, true)).toBe(true);
    expect(licenseRequired(ShopItemType.DIGITAL, false)).toBe(false);
  });
});

describe('buildReceiptPdf', () => {
  const at = new Date('2026-11-29T18:42:00Z');
  const order = {
    number: 7,
    createdAt: at,
    paidAt: at,
    customerName: 'Test Buyer',
    email: 'buyer@example.com',
    phone: null,
    billingAddress: {
      name: 'Test Buyer',
      line1: '1 Main St',
      city: 'Fremont',
      state: 'CA',
      postalCode: '94538',
      country: 'United States',
      countryCode: 'US',
    },
    shippingAddress: null,
    subtotal: 1,
    discountTotal: 0.5,
    discountCodeText: 'HALF',
    shippingTotal: 0,
    taxTotal: 0,
    grandTotal: 0.5,
    refundedTotal: 0,
    promotionDiscountTotal: 0,
    items: [
      {
        title: 'Plans 1',
        quantity: 1,
        unitPrice: 1,
        lineSubtotal: 1,
        fulfillment: 'DIGITAL',
        size: null,
        color: null,
        promotionCode: null,
        regularUnitPrice: null,
        licenseAcceptedAt: at,
      },
    ],
  } as unknown as ReceiptOrder;

  it('produces a PDF', async () => {
    const pdf = await buildReceiptPdf(order, {
      timeZone: 'America/Los_Angeles',
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(1000);
  });
});

describe('ShopEmailsService.sendReceipt', () => {
  it('attaches the PDF receipt and shows free shipping', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ShopEmailsService } = require('./shop-emails.service');
    const at = new Date('2026-11-29T18:42:00Z');
    const order = {
      id: 'o1',
      number: 9,
      createdAt: at,
      paidAt: at,
      accessToken: 'tok',
      customerName: 'Test Buyer',
      email: 'buyer@example.com',
      phone: null,
      billingAddress: null,
      shippingAddress: {
        name: 'Test Buyer',
        line1: '1 Main St',
        city: 'Fremont',
        state: 'CA',
        postalCode: '94538',
        country: 'United States',
        countryCode: 'US',
      },
      subtotal: 20,
      discountTotal: 0,
      discountCodeText: null,
      shippingTotal: 0,
      taxTotal: 0,
      grandTotal: 20,
      refundedTotal: 0,
      promotionDiscountTotal: 0,
      items: [
        {
          title: 'T-Shirt',
          quantity: 1,
          unitPrice: 20,
          lineSubtotal: 20,
          fulfillment: 'PHYSICAL',
          size: 'M',
          color: null,
          promotionCode: null,
          regularUnitPrice: null,
          licenseAcceptedAt: null,
        },
      ],
    };
    const prisma = {
      shopOrder: { findUnique: jest.fn().mockResolvedValue(order) },
      siteSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const sendMail = jest.fn().mockResolvedValue(undefined);
    const service = new ShopEmailsService(
      prisma,
      { sendMail },
      {
        get: (_k: string, d: string) => d,
      },
    );
    await service.sendReceipt('o1');
    const sent = sendMail.mock.calls[0][0];
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0].filename).toBe(
      'Architecture-Simple-Receipt-AS-2026-00009.pdf',
    );
    expect(sent.attachments[0].contentType).toBe('application/pdf');
    expect(sent.attachments[0].content.subarray(0, 5).toString()).toBe('%PDF-');
    expect(sent.html).toContain('>Free<');
  });
});
