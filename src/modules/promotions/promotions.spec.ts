/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- the database is faked with untyped jest mocks */
import {
  PromotionLimitType,
  PromotionPricingType,
  PromotionStatus,
  PromotionType,
} from '@prisma/client';
import { BadRequestException } from '@nestjs/common';
import { pricingSummary, promotionalPriceCents } from './promotion-pricing';
import { PromotionsService } from './promotions.service';
import { FEATURED_PROMOTION_KEY } from './promotions.constants';

describe('promotion pricing', () => {
  it('fixed price replaces the regular price', () => {
    expect(
      promotionalPriceCents(3_000_000, PromotionPricingType.FIXED_PRICE, 19995),
    ).toBe(1_999_500);
  });

  it('percentage is taken off the regular price (brief example: $30,000 − 15%)', () => {
    expect(
      promotionalPriceCents(3_000_000, PromotionPricingType.PERCENT_OFF, 15),
    ).toBe(2_550_000);
  });

  it('dollar discount never goes below zero', () => {
    expect(
      promotionalPriceCents(100_000, PromotionPricingType.AMOUNT_OFF, 2500),
    ).toBe(0);
  });

  it('a fixed price never raises the price', () => {
    expect(
      promotionalPriceCents(5_000, PromotionPricingType.FIXED_PRICE, 80),
    ).toBe(5_000);
  });

  it('summarises the offer', () => {
    expect(
      pricingSummary(
        PromotionType.ARCHITECTURAL,
        PromotionPricingType.PERCENT_OFF,
        15,
      ),
    ).toBe('15% off architectural services');
    expect(
      pricingSummary(
        PromotionType.ARCHITECTURAL,
        PromotionPricingType.FIXED_PRICE,
        19995,
      ),
    ).toBe('Architectural Services for $19,995');
    expect(
      pricingSummary(PromotionType.SHOP, PromotionPricingType.AMOUNT_OFF, 10),
    ).toBe('$10 off');
  });

  it("puts the price around the admin's own words", () => {
    const { ARCHITECTURAL } = PromotionType;
    const { FIXED_PRICE, PERCENT_OFF, AMOUNT_OFF } = PromotionPricingType;
    expect(
      pricingSummary(ARCHITECTURAL, FIXED_PRICE, 5000, ' Design Services '),
    ).toBe('Design Services for $5,000');
    expect(
      pricingSummary(ARCHITECTURAL, PERCENT_OFF, 15, 'Design Services'),
    ).toBe('15% off Design Services');
    expect(
      pricingSummary(ARCHITECTURAL, AMOUNT_OFF, 2500, 'Design Services'),
    ).toBe('$2,500 off Design Services');
    expect(pricingSummary(ARCHITECTURAL, FIXED_PRICE, 5000, '  ')).toBe(
      'Architectural Services for $5,000',
    );
  });
});

/** A complete, publishable architectural draft. */
const draft = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  code: 'FOUNDING20',
  name: 'Founding 20',
  type: PromotionType.ARCHITECTURAL,
  status: PromotionStatus.DRAFT,
  reviewComplete: false,
  closedReason: null,
  publishedAt: null,
  closedAt: null,
  archivedAt: null,
  title: 'Founding 20',
  description: 'Twenty projects at a founding rate.',
  ctaLabel: 'Start Your Project',
  imageUrl: null,
  imagePublicId: null,
  imageWidth: null,
  imageHeight: null,
  imageCrop: null,
  pricingType: PromotionPricingType.PERCENT_OFF,
  pricingValue: 15,
  allowCodeStacking: false,
  limitType: PromotionLimitType.QUANTITY,
  quantityLimit: 20,
  startsAt: null,
  endsAt: null,
  termsText: 'Terms',
  productId: null,
  product: null,
  acceptedCount: 0,
  unitsSold: 0,
  nextSequence: 1,
  createdById: 'u1',
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});

function setup(
  row: ReturnType<typeof draft>,
  settings: Record<string, string> = {},
) {
  const store = { ...settings };
  const prisma: any = {
    promotion: {
      findUnique: jest.fn().mockResolvedValue(row),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue(row),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
    promotionTermsVersion: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ version: 1 }),
    },
    product: { findUnique: jest.fn() },
  };
  prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(prisma));
  const siteSettings: any = {
    get: jest.fn((k: string) => Promise.resolve(store[k] ?? null)),
    set: jest.fn((k: string, v: string) => {
      store[k] = v;
      return Promise.resolve();
    }),
    getBusinessTimezone: jest.fn().mockResolvedValue('America/Los_Angeles'),
  };
  const notifications: any = {
    createNotificationsForAdminsAndPMs: jest.fn().mockResolvedValue([]),
  };
  const service = new PromotionsService(
    prisma,
    {} as any,
    siteSettings,
    notifications,
  );
  return { service, prisma, store, notifications };
}

describe('PromotionsService', () => {
  it('publishes straight to ACTIVE and versions the terms', async () => {
    const { service, prisma } = setup(draft());
    await service.publish('p1');
    expect(prisma.promotion.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: PromotionStatus.ACTIVE }),
      }),
    );
    expect(prisma.promotionTermsVersion.create).toHaveBeenCalledWith({
      data: { promotionId: 'p1', version: 1, text: 'Terms' },
    });
  });

  it('publishes a future start as SCHEDULED', async () => {
    const { service, prisma } = setup(
      draft({ startsAt: new Date(Date.now() + 86_400_000) }),
    );
    await service.publish('p1');
    expect(prisma.promotion.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: PromotionStatus.SCHEDULED }),
      }),
    );
  });

  it('refuses to combine a quantity limit with an end date', async () => {
    const { service } = setup(
      draft({ endsAt: new Date(Date.now() + 86_400_000) }),
    );
    await expect(service.publish('p1')).rejects.toThrow(
      /cannot also have an end date/,
    );
  });

  it('refuses a date range that has already ended', async () => {
    const { service } = setup(
      draft({
        limitType: PromotionLimitType.DATE_RANGE,
        quantityLimit: null,
        startsAt: new Date(Date.now() - 2 * 86_400_000),
        endsAt: new Date(Date.now() - 86_400_000),
      }),
    );
    await expect(service.publish('p1')).rejects.toThrow(/already in the past/);
  });

  it('refuses a second live Shop promotion on the same product', async () => {
    const { service, prisma } = setup(
      draft({
        type: PromotionType.SHOP,
        productId: 'prod1',
        pricingType: PromotionPricingType.PERCENT_OFF,
      }),
    );
    prisma.product.findUnique.mockResolvedValue({
      price: 100,
      status: 'ACTIVE',
      deletedAt: null,
      title: 'Plan A',
    });
    prisma.promotion.findFirst.mockResolvedValue({ name: 'Spring Sale' });
    await expect(service.publish('p1')).rejects.toThrow(/Spring Sale/);
  });

  it('locks the code once published', async () => {
    const { service } = setup(
      draft({ status: PromotionStatus.ACTIVE, publishedAt: new Date() }),
    );
    await expect(service.update('p1', { code: 'OTHER' })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('locks pricing once projects have been accepted', async () => {
    const { service } = setup(
      draft({
        status: PromotionStatus.ACTIVE,
        publishedAt: new Date(),
        acceptedCount: 3,
      }),
    );
    await expect(service.update('p1', { pricingValue: 20 })).rejects.toThrow(
      /locked/,
    );
  });

  it('only features a live promotion', async () => {
    const { service } = setup(draft());
    await expect(service.setFeatured('p1')).rejects.toThrow(
      /scheduled or active/,
    );
  });

  it('switching the feature leaves counts alone', async () => {
    const { service, prisma, store } = setup(
      draft({ status: PromotionStatus.ACTIVE, acceptedCount: 5 }),
      { [FEATURED_PROMOTION_KEY]: 'other' },
    );
    await service.setFeatured('p1');
    expect(store[FEATURED_PROMOTION_KEY]).toBe('p1');
    expect(prisma.promotion.update).not.toHaveBeenCalled();
    expect(prisma.promotion.updateMany).not.toHaveBeenCalled();
  });

  it('expires a finished date range, unfeatures it and notifies', async () => {
    const { service, prisma, store, notifications } = setup(draft(), {
      [FEATURED_PROMOTION_KEY]: 'p1',
    });
    prisma.promotion.updateMany
      .mockResolvedValueOnce({ count: 0 }) // nothing scheduled to start
      .mockResolvedValueOnce({ count: 1 }); // the close
    prisma.promotion.findMany.mockResolvedValue([
      { id: 'p1', name: 'Summer', code: 'SUMMER' },
    ]);
    await service.runSchedule();
    expect(prisma.promotion.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: PromotionStatus.EXPIRED }),
      }),
    );
    expect(store[FEATURED_PROMOTION_KEY]).toBe('');
    expect(
      notifications.createNotificationsForAdminsAndPMs,
    ).toHaveBeenCalledTimes(1);
  });

  it('does not notify twice when another run already closed it', async () => {
    const { service, prisma, notifications } = setup(draft());
    prisma.promotion.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 0 });
    prisma.promotion.findMany.mockResolvedValue([
      { id: 'p1', name: 'Summer', code: 'SUMMER' },
    ]);
    await service.runSchedule();
    expect(
      notifications.createNotificationsForAdminsAndPMs,
    ).not.toHaveBeenCalled();
  });
});
