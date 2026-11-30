/* eslint-disable @typescript-eslint/no-unsafe-argument -- the database and services are faked with untyped jest mocks */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PaymentService } from './payment.service';

// A project owned by `client-1`, with no payments yet.
const prisma = {
  projectRequest: {
    findUnique: jest.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(
        where.id === 'p1'
          ? {
              userId: 'client-1',
              consultationPaymentId: null,
              consultationPaymentStatus: 'PAID',
            }
          : null,
      ),
    ),
  },
  payment: { findMany: jest.fn().mockResolvedValue([]) },
  proposal: {
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
  },
  projectStage: { findMany: jest.fn().mockResolvedValue([]) },
};

const service = new PaymentService(
  prisma as any,
  {} as any, // StripeService: never reached without payments
  {} as any,
  {} as any,
  {} as any,
);

describe('payment status access', () => {
  it("lets the project's client see it", async () => {
    await expect(
      service.getPaymentStatus('p1', { id: 'client-1', role: UserRole.USER }),
    ).resolves.toBeDefined();
  });

  it('refuses another client', async () => {
    await expect(
      service.getPaymentStatus('p1', { id: 'client-2', role: UserRole.USER }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses staff outside finance and project management', async () => {
    for (const role of [
      UserRole.EMPLOYEE,
      UserRole.DRAFTER,
      UserRole.MEDIA_MANAGER,
    ]) {
      await expect(
        service.getPaymentStatus('p1', { id: 'staff-1', role }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('lets finance and project managers see it', async () => {
    for (const role of [
      UserRole.SUPER_ADMIN,
      UserRole.ADMIN,
      UserRole.FINANCE,
      UserRole.PROJECT_MANAGER,
      UserRole.HIGHER_MANAGER,
    ]) {
      await expect(
        service.getPaymentStatus('p1', { id: 'staff-1', role }),
      ).resolves.toBeDefined();
    }
  });

  it('says so when the project does not exist', async () => {
    await expect(
      service.getPaymentStatus('nope', { id: 'client-1', role: UserRole.USER }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
