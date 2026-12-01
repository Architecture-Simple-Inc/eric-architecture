/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- the database is faked with untyped jest mocks */
import {
  PromotionLimitType,
  PromotionPricingType,
  PromotionStatus,
  PromotionType,
} from '@prisma/client';
import { ShopPromotionsService } from './shop-promotions.service';
import { ShopCheckoutService } from '../catalog/shop-checkout.service';

const promo = (over: Record<string, unknown> = {}) => ({
  id: 'sp1',
  code: 'SPRING',
  name: 'Spring',
  title: 'Spring sale',
  type: PromotionType.SHOP,
  status: PromotionStatus.ACTIVE,
  archivedAt: null,
  productId: 'prod1',
  pricingType: PromotionPricingType.PERCENT_OFF,
  pricingValue: 20,
  allowCodeStacking: false,
  limitType: PromotionLimitType.QUANTITY,
  quantityLimit: 10,
  unitsSold: 6,
  endsAt: null,
  termsText: 'Terms',
  termsVersions: [{ version: 1, text: 'Terms v1' }],
  ...over,
});

function setup(rows = [promo()], held = 2) {
  const db: any = {
    promotion: {
      findMany: jest.fn().mockResolvedValue(rows),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    shopOrderItem: {
      groupBy: jest
        .fn()
        .mockResolvedValue(
          held ? [{ promotionId: 'sp1', _sum: { quantity: held } }] : [],
        ),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const promotions: any = { afterClosed: jest.fn(), notify: jest.fn() };
  const service = new ShopPromotionsService(db, promotions);
  return { service, db, promotions };
}

describe('ShopPromotionsService', () => {
  it('prices the product and counts sold + held units against the limit', async () => {
    const { service } = setup();
    const offers = await service.offersFor([{ id: 'prod1', price: 80 }]);
    const o = offers.get('prod1')!;
    expect(o.promoCents).toBe(6400);
    expect(o.remaining).toBe(2); // 10 − 6 sold − 2 held
    expect(o.termsText).toBe('Terms v1');
  });

  it('date-range promotions have no unit count', async () => {
    const { service } = setup([
      promo({
        limitType: PromotionLimitType.DATE_RANGE,
        quantityLimit: null,
        endsAt: new Date(Date.now() + 1e6),
      }),
    ]);
    const o = (await service.offersFor([{ id: 'prod1', price: 80 }])).get(
      'prod1',
    )!;
    expect(o.remaining).toBeNull();
  });

  it('checkout refuses more units than are left, under the lock', async () => {
    const { service, db } = setup();
    await expect(
      service.lockAndVerify(db, [
        { promotionId: 'sp1', quantity: 3, title: 'Plan A' },
      ]),
    ).rejects.toThrow(/Only 2 left/);
    expect(db.$queryRaw).toHaveBeenCalled();
  });

  it('checkout refuses once the units are gone', async () => {
    const { service, db } = setup([promo({ unitsSold: 8 })]);
    await expect(
      service.lockAndVerify(db, [
        { promotionId: 'sp1', quantity: 1, title: 'Plan A' },
      ]),
    ).rejects.toThrow(/no longer available/);
  });

  it('checkout refuses an ended promotion', async () => {
    const { service, db } = setup([promo({ status: PromotionStatus.CLOSED })]);
    await expect(
      service.lockAndVerify(db, [
        { promotionId: 'sp1', quantity: 1, title: 'Plan A' },
      ]),
    ).rejects.toThrow(/no longer available/);
  });

  it('checkout accepts the last units', async () => {
    const { service, db } = setup();
    await expect(
      service.lockAndVerify(db, [
        { promotionId: 'sp1', quantity: 2, title: 'Plan A' },
      ]),
    ).resolves.toBeUndefined();
  });

  it('a sale that uses the last unit closes the promotion', async () => {
    const { service, db } = setup();
    db.promotion.update.mockResolvedValue(promo({ unitsSold: 10 }));
    const closed = await service.recordSale(db, [
      { promotionId: 'sp1', quantity: 2 },
      { promotionId: null, quantity: 5 },
    ]);
    expect(db.promotion.update).toHaveBeenCalledWith({
      where: { id: 'sp1' },
      data: { unitsSold: { increment: 2 } },
    });
    expect(closed).toEqual(['sp1']);
  });

  it('a sale below the limit leaves the promotion running', async () => {
    const { service, db } = setup();
    db.promotion.update.mockResolvedValue(promo({ unitsSold: 7 }));
    expect(
      await service.recordSale(db, [{ promotionId: 'sp1', quantity: 1 }]),
    ).toEqual([]);
  });
});

describe('ShopCheckoutService.price with promotions', () => {
  const product = (id: string, price: number) => ({
    id,
    slug: id,
    title: id,
    price,
    unitCost: 0,
    status: 'ACTIVE',
    deletedAt: null,
    fulfillment: 'DIGITAL',
    itemType: 'PLANS',
    taxCode: null,
    requiresLicense: false,
    licenseText: null,
    variants: [],
    images: [],
    _count: { files: 1 },
  });

  function checkout(
    offer: Record<string, unknown> | null,
    code?: Record<string, unknown>,
  ) {
    const prisma: any = {
      product: {
        findMany: jest
          .fn()
          .mockResolvedValue([product('promo', 100), product('plain', 50)]),
      },
      discountCode: { findUnique: jest.fn().mockResolvedValue(code ?? null) },
      siteSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const shopPromotions: any = {
      offersFor: jest.fn().mockResolvedValue(
        new Map(
          offer
            ? [
                [
                  'promo',
                  {
                    promotionId: 'sp1',
                    code: 'SPRING',
                    title: 'Spring',
                    summary: '20% off',
                    regularCents: 10000,
                    promoCents: 8000,
                    remaining: null,
                    termsText: 'T',
                    allowCodeStacking: false,
                    ...offer,
                  },
                ],
              ]
            : [],
        ),
      ),
    };
    const payments: any = { registerPaymentIntentHandler: jest.fn() };
    return new ShopCheckoutService(
      prisma,
      {} as any,
      payments,
      { get: () => undefined } as any,
      {} as any,
      shopPromotions,
    );
  }

  const tenOff = {
    id: 'dc',
    code: 'TEN',
    type: 'PERCENT',
    value: 10,
    isActive: true,
    startsAt: null,
    expiresAt: null,
    maxRedemptions: null,
    timesRedeemed: 0,
    minSubtotal: null,
  };

  it('charges the promotional price and records the saving', async () => {
    const basket = await checkout({}).price([
      { productId: 'promo', quantity: 2 },
    ] as any);
    expect(basket.lines[0].unitCents).toBe(8000);
    expect(basket.lines[0].regularUnitCents).toBe(10000);
    expect(basket.promotionDiscountCents).toBe(4000);
    expect(basket.subtotalCents).toBe(16000);
  });

  it('a discount code skips promotional lines unless stacking is allowed', async () => {
    const basket = await checkout({}, tenOff).price(
      [
        { productId: 'promo', quantity: 1 },
        { productId: 'plain', quantity: 1 },
      ] as any,
      'TEN',
    );
    // 10% of the $50 regular-priced line only.
    expect(basket.discountCents).toBe(500);
    expect(
      basket.lines.find((l) => l.productId === 'promo')!.discountCents,
    ).toBe(0);
  });

  it('with stacking allowed, the code applies to the promotional price too', async () => {
    const basket = await checkout({ allowCodeStacking: true }, tenOff).price(
      [
        { productId: 'promo', quantity: 1 },
        { productId: 'plain', quantity: 1 },
      ] as any,
      'TEN',
    );
    expect(basket.discountCents).toBe(1300); // 10% of $80 + $50
  });

  it('a code on a bag of only promotional items explains why it does not apply', async () => {
    const basket = await checkout({}, tenOff).price(
      [{ productId: 'promo', quantity: 1 }] as any,
      'TEN',
    );
    expect(basket.discount).toBeNull();
    expect(basket.discountMessage).toMatch(/can't be combined/);
  });

  it('asking for more than the units left is refused, not mixed', async () => {
    const basket = await checkout({ remaining: 1 }).price([
      { productId: 'promo', quantity: 3 },
    ] as any);
    expect(basket.lines).toHaveLength(0);
    expect(basket.problems[0].message).toMatch(
      /only 1 left at the promotional price/,
    );
  });

  it('when every unit is claimed, the regular price applies', async () => {
    const basket = await checkout({ remaining: 0 }).price([
      { productId: 'promo', quantity: 1 },
    ] as any);
    expect(basket.lines[0].unitCents).toBe(10000);
    expect(basket.lines[0].promotion).toBeNull();
    expect(basket.lines[0].promotionNote).toMatch(/claimed/);
  });
});
