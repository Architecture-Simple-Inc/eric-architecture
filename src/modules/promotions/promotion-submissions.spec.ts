/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- the database is faked with untyped jest mocks */
import { BadRequestException } from '@nestjs/common';
import {
  PromotionLimitType,
  PromotionStatus,
  PromotionType,
} from '@prisma/client';
import { PromotionSubmissionsService } from './promotion-submissions.service';
import { PaymentService } from '../payment/payment.service';

const promo = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  code: 'FOUNDING20',
  name: 'Founding 20',
  type: PromotionType.ARCHITECTURAL,
  status: PromotionStatus.ACTIVE,
  archivedAt: null,
  limitType: PromotionLimitType.QUANTITY,
  quantityLimit: 20,
  endsAt: null,
  acceptedCount: 0,
  nextSequence: 1,
  ...over,
});

function setup() {
  const tx: any = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'p1' }]),
    promotion: {
      findUniqueOrThrow: jest.fn().mockResolvedValue(promo()),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    promotionTermsVersion: {
      findFirst: jest.fn().mockResolvedValue({ id: 'tv2', version: 2 }),
    },
    projectRequest: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ promotionId: 'p1' }),
      update: jest.fn(),
    },
  };
  const prisma: any = {
    $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
  };
  const promotions: any = {
    afterClosed: jest.fn(),
    notify: jest.fn(),
  };
  const service = new PromotionSubmissionsService(prisma, promotions);
  return { service, tx, promotions };
}

describe('PromotionSubmissionsService.resolveClaim', () => {
  it('ignores submissions without a promotion', async () => {
    const { service, tx } = setup();
    await expect(service.resolveClaim(tx, {})).resolves.toBeNull();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('records the current terms version for an open promotion', async () => {
    const { service, tx } = setup();
    const claim = await service.resolveClaim(tx, {
      promotionCode: 'founding20',
      promotionTermsVersion: 2,
      promotionTermsAccepted: true,
    });
    expect(claim).toMatchObject({
      promotionId: 'p1',
      promotionTermsVersionId: 'tv2',
      promotionStatus: 'PENDING_REVIEW',
    });
  });

  it('refuses a closed promotion (old link)', async () => {
    const { service, tx } = setup();
    tx.promotion.findUniqueOrThrow.mockResolvedValue(
      promo({ status: PromotionStatus.CLOSED }),
    );
    await expect(
      service.resolveClaim(tx, {
        promotionCode: 'FOUNDING20',
        promotionTermsAccepted: true,
      }),
    ).rejects.toThrow(/no longer accepting/);
  });

  it('refuses after the deadline even before the scheduler has run', async () => {
    const { service, tx } = setup();
    tx.promotion.findUniqueOrThrow.mockResolvedValue(
      promo({
        limitType: PromotionLimitType.DATE_RANGE,
        endsAt: new Date(Date.now() - 1000),
      }),
    );
    await expect(
      service.resolveClaim(tx, {
        promotionCode: 'FOUNDING20',
        promotionTermsAccepted: true,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('requires the terms to be acknowledged', async () => {
    const { service, tx } = setup();
    await expect(
      service.resolveClaim(tx, { promotionCode: 'FOUNDING20' }),
    ).rejects.toThrow(/accept the promotion terms/);
  });

  it('refuses terms that changed while the form was open', async () => {
    const { service, tx } = setup();
    await expect(
      service.resolveClaim(tx, {
        promotionCode: 'FOUNDING20',
        promotionTermsVersion: 1,
        promotionTermsAccepted: true,
      }),
    ).rejects.toThrow(/terms were updated/);
  });
});

describe('PromotionSubmissionsService.decide', () => {
  it('numbers an acceptance from the promotion counter', async () => {
    const { service, tx } = setup();
    tx.promotion.update.mockResolvedValue(
      promo({ acceptedCount: 3, nextSequence: 4 }),
    );
    const result = await service.decide('r1', 'ACCEPT', 'staff');
    expect(result).toMatchObject({
      decision: 'ACCEPTED',
      identifier: 'FOUNDING20-003',
      limitReached: false,
    });
    expect(tx.projectRequest.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { promotionSequence: 3, promotionIdentifier: 'FOUNDING20-003' },
    });
  });

  it('closes the promotion on the acceptance that reaches the target', async () => {
    const { service, tx, promotions } = setup();
    tx.promotion.update.mockResolvedValue(
      promo({ acceptedCount: 20, nextSequence: 21 }),
    );
    const result = await service.decide('r1', 'ACCEPT', 'staff');
    expect(result?.identifier).toBe('FOUNDING20-020');
    expect(result?.limitReached).toBe(true);
    expect(tx.promotion.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: PromotionStatus.CLOSED,
          closedReason: 'LIMIT_REACHED',
        }),
      }),
    );
    expect(promotions.afterClosed).toHaveBeenCalledWith('p1');
    expect(promotions.notify).toHaveBeenCalled();
  });

  it('still accepts (and numbers) past the target once closed', async () => {
    const { service, tx, promotions } = setup();
    tx.promotion.update.mockResolvedValue(
      promo({
        status: PromotionStatus.CLOSED,
        acceptedCount: 21,
        nextSequence: 22,
      }),
    );
    tx.promotion.updateMany.mockResolvedValue({ count: 0 }); // already closed
    const result = await service.decide('r1', 'ACCEPT', 'staff');
    expect(result?.identifier).toBe('FOUNDING20-021');
    expect(result?.limitReached).toBe(false);
    expect(promotions.notify).not.toHaveBeenCalled();
  });

  it('declines without a number or a count', async () => {
    const { service, tx } = setup();
    tx.promotion.findUniqueOrThrow.mockResolvedValue({ name: 'Founding 20' });
    const result = await service.decide('r1', 'DECLINE', 'staff');
    expect(result).toMatchObject({ decision: 'DECLINED', identifier: null });
    expect(tx.promotion.update).not.toHaveBeenCalled();
  });

  it('is a no-op for a request that is not pending (double click, ordinary request)', async () => {
    const { service, tx } = setup();
    tx.projectRequest.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.decide('r1', 'ACCEPT', 'staff')).resolves.toBeNull();
    expect(tx.promotion.update).not.toHaveBeenCalled();
  });
});

describe('PaymentService.discountedServiceAmounts', () => {
  const payments = Object.create(PaymentService.prototype) as PaymentService;
  const lines = (...a: number[]) => a.map((amount) => ({ amount }));

  it('leaves the phases alone with no discount', () => {
    expect(
      payments.discountedServiceAmounts(lines(10000, 20000), null),
    ).toEqual([10000, 20000]);
  });

  it('spreads the brief example ($30,000 − 15%) across phases', () => {
    const out = payments.discountedServiceAmounts(
      lines(6000, 12000, 12000),
      4500,
    );
    expect(out).toEqual([5100, 10200, 10200]);
    expect(out.reduce((a, b) => a + b, 0)).toBe(25500);
  });

  it('absorbs rounding so the phases add up exactly', () => {
    const out = payments.discountedServiceAmounts(lines(100, 100, 100), 100);
    expect(Math.round(out.reduce((a, b) => a + b, 0) * 100)).toBe(20000);
    out.forEach((a) => expect(a).toBeGreaterThanOrEqual(0));
  });

  it('never takes a phase below zero', () => {
    expect(payments.discountedServiceAmounts(lines(50, 50), 500)).toEqual([
      0, 0,
    ]);
  });
});
