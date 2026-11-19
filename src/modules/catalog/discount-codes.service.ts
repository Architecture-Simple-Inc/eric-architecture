import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DiscountType } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { CreateDiscountCodeDto, UpdateDiscountCodeDto } from './dto/checkout.dto';

const toDate = (v: string | null | undefined) => {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`Invalid date: ${v}`);
  return d;
};

@Injectable()
export class DiscountCodesService {
  constructor(private readonly prisma: PrismaService) {}

  async list() {
    const codes = await this.prisma.discountCode.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { orders: true } } },
    });
    return codes.map(({ _count, ...c }) => ({
      ...c,
      value: Number(c.value),
      minSubtotal: c.minSubtotal === null ? null : Number(c.minSubtotal),
      orderCount: _count.orders,
    }));
  }

  private check(type: DiscountType, value: number) {
    if (type === DiscountType.PERCENT && value > 100) {
      throw new BadRequestException('A percentage discount cannot exceed 100%.');
    }
  }

  async create(dto: CreateDiscountCodeDto) {
    this.check(dto.type, dto.value);
    const code = dto.code.trim().toUpperCase();
    if (await this.prisma.discountCode.findUnique({ where: { code } })) {
      throw new ConflictException(`The code ${code} already exists.`);
    }
    await this.prisma.discountCode.create({
      data: {
        code,
        type: dto.type,
        value: dto.value,
        isActive: dto.isActive ?? true,
        startsAt: toDate(dto.startsAt) ?? null,
        expiresAt: toDate(dto.expiresAt) ?? null,
        maxRedemptions: dto.maxRedemptions ?? null,
        minSubtotal: dto.minSubtotal ?? null,
      },
    });
    return this.list();
  }

  async update(id: string, dto: UpdateDiscountCodeDto) {
    const existing = await this.prisma.discountCode.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Discount code not found');
    this.check(dto.type ?? existing.type, dto.value ?? Number(existing.value));
    await this.prisma.discountCode.update({
      where: { id },
      data: {
        ...(dto.type !== undefined ? { type: dto.type } : {}),
        ...(dto.value !== undefined ? { value: dto.value } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.startsAt !== undefined ? { startsAt: toDate(dto.startsAt) } : {}),
        ...(dto.expiresAt !== undefined ? { expiresAt: toDate(dto.expiresAt) } : {}),
        ...(dto.maxRedemptions !== undefined ? { maxRedemptions: dto.maxRedemptions } : {}),
        ...(dto.minSubtotal !== undefined ? { minSubtotal: dto.minSubtotal } : {}),
      },
    });
    return this.list();
  }

  /** A code already used on an order is switched off instead, so reports keep it. */
  async remove(id: string) {
    const existing = await this.prisma.discountCode.findUnique({
      where: { id },
      include: { _count: { select: { orders: true } } },
    });
    if (!existing) throw new NotFoundException('Discount code not found');
    if (existing._count.orders > 0) {
      await this.prisma.discountCode.update({ where: { id }, data: { isActive: false } });
    } else {
      await this.prisma.discountCode.delete({ where: { id } });
    }
    return this.list();
  }
}
