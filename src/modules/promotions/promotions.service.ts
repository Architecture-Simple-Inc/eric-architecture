import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  ProductStatus,
  Promotion,
  PromotionLimitType,
  PromotionPricingType,
  PromotionStatus,
  PromotionType,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { CloudinaryStrategy } from 'src/upload/strategies/cloudinary.strategy';
import { SiteSettingsService } from 'src/modules/site-settings/site-settings.service';
import { NotificationService } from 'src/modules/notification/notification.service';
import { CreatePromotionDto, UpdatePromotionDto } from './dto/promotion.dto';
import {
  DEFAULT_ARCHITECTURAL_TERMS,
  DEFAULT_CTA_LABEL,
  DEFAULT_SHOP_TERMS,
  FEATURED_PROMOTION_KEY,
  LIVE_STATUSES,
  PROMOTION_IMAGE_FOLDER,
} from './promotions.constants';
import { pricingSummary, promotionalPriceCents } from './promotion-pricing';

const productSelect = {
  id: true,
  slug: true,
  title: true,
  price: true,
  status: true,
  deletedAt: true,
  images: { select: { url: true }, orderBy: { order: 'asc' }, take: 1 },
} satisfies Prisma.ProductSelect;

type PromotionWithProduct = Promotion & {
  product: Prisma.ProductGetPayload<{ select: typeof productSelect }> | null;
};

const isLive = (status: PromotionStatus) => LIVE_STATUSES.includes(status);

@Injectable()
export class PromotionsService {
  private readonly logger = new Logger(PromotionsService.name);

  constructor(
    private prisma: PrismaService,
    private cloudinary: CloudinaryStrategy,
    private settings: SiteSettingsService,
    private notifications: NotificationService,
  ) {}

  // ───────────────────────────────────────────── Reading

  async list(archived: boolean) {
    const [rows, featuredId] = await Promise.all([
      this.prisma.promotion.findMany({
        where: { archivedAt: archived ? { not: null } : null, deletedAt: null },
        include: { product: { select: productSelect } },
        orderBy: [{ updatedAt: 'desc' }],
      }),
      this.getFeaturedId(),
    ]);
    return rows.map((row) => this.toAdmin(row, featuredId));
  }

  async get(id: string) {
    const [row, featuredId] = await Promise.all([
      this.findOrThrow(id),
      this.getFeaturedId(),
    ]);
    const termsVersions = await this.prisma.promotionTermsVersion.findMany({
      where: { promotionId: id },
      orderBy: { version: 'desc' },
      select: { version: true, createdAt: true },
    });
    return { ...this.toAdmin(row, featuredId), termsVersions };
  }

  /** Starting values for the editor, so a new promotion opens with the standard terms. */
  defaults() {
    return {
      ctaLabel: DEFAULT_CTA_LABEL,
      terms: {
        ARCHITECTURAL: DEFAULT_ARCHITECTURAL_TERMS,
        SHOP: DEFAULT_SHOP_TERMS,
      },
    };
  }

  // ───────────────────────────────────────────── Writing

  async create(dto: CreatePromotionDto, userId: string) {
    await this.assertCodeFree(dto.code);
    const isShop = dto.type === PromotionType.SHOP;

    const row = await this.prisma.promotion.create({
      data: {
        code: dto.code,
        name: dto.name.trim(),
        type: dto.type,
        title: dto.title?.trim() ?? '',
        description: dto.description?.trim() ?? '',
        detailsText: dto.detailsText?.trim() || null,
        ctaLabel: dto.ctaLabel?.trim() || DEFAULT_CTA_LABEL[dto.type],
        pricingType: dto.pricingType ?? PromotionPricingType.PERCENT_OFF,
        pricingValue: dto.pricingValue ?? 0,
        summaryText: dto.summaryText?.trim() || null,
        allowCodeStacking: isShop ? (dto.allowCodeStacking ?? false) : false,
        limitType: dto.limitType ?? PromotionLimitType.DATE_RANGE,
        quantityLimit: dto.quantityLimit ?? null,
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        termsText:
          dto.termsText ??
          (isShop ? DEFAULT_SHOP_TERMS : DEFAULT_ARCHITECTURAL_TERMS),
        productId: isShop ? (dto.productId ?? null) : null,
        createdById: userId,
      },
    });
    return this.get(row.id);
  }

  async update(id: string, dto: UpdatePromotionDto) {
    const current = await this.findOrThrow(id);
    const everPublished = current.publishedAt !== null;
    const finished =
      current.status === PromotionStatus.CLOSED ||
      current.status === PromotionStatus.EXPIRED;
    const hasActivity = current.acceptedCount > 0 || current.unitsSold > 0;
    const changed = <K extends keyof UpdatePromotionDto>(key: K) =>
      dto[key] !== undefined;

    // Identity is fixed once anyone could have seen the promotion: links,
    // identifiers and orders carry the code, and the type and product decide
    // what was being offered.
    if (everPublished) {
      if (changed('code') && dto.code !== current.code) {
        throw new BadRequestException(
          'The code cannot change after publishing.',
        );
      }
      if (changed('productId') && dto.productId !== current.productId) {
        throw new BadRequestException(
          'The product cannot change after publishing. Duplicate the promotion instead.',
        );
      }
    }

    // A finished promotion is a record. Its wording can be corrected, but not
    // what was offered or for how long.
    const offerFields: (keyof UpdatePromotionDto)[] = [
      'pricingType',
      'pricingValue',
      'limitType',
      'quantityLimit',
      'startsAt',
      'endsAt',
      'allowCodeStacking',
    ];
    if (finished && offerFields.some(changed)) {
      throw new BadRequestException(
        'This promotion has ended. Duplicate it to run the offer again.',
      );
    }

    if (hasActivity) {
      if (
        (changed('pricingType') && dto.pricingType !== current.pricingType) ||
        (changed('pricingValue') &&
          Number(dto.pricingValue) !== Number(current.pricingValue)) ||
        (changed('limitType') && dto.limitType !== current.limitType)
      ) {
        throw new BadRequestException(
          'Pricing and limit type are locked once projects have been accepted or units sold.',
        );
      }
    }

    if (current.status === PromotionStatus.ACTIVE && changed('startsAt')) {
      const same =
        (dto.startsAt ? new Date(dto.startsAt).getTime() : null) ===
        (current.startsAt?.getTime() ?? null);
      if (!same) {
        throw new BadRequestException(
          'This promotion has already started; its start time cannot change.',
        );
      }
    }

    if (changed('code') && dto.code !== current.code) {
      await this.assertCodeFree(dto.code!);
    }

    const data: Prisma.PromotionUncheckedUpdateInput = {};
    if (changed('code')) data.code = dto.code;
    if (changed('name')) data.name = dto.name!.trim();
    if (changed('title')) data.title = dto.title!.trim();
    if (changed('description')) data.description = dto.description!.trim();
    if (changed('detailsText'))
      data.detailsText = dto.detailsText?.trim() || null;
    if (changed('ctaLabel'))
      data.ctaLabel = dto.ctaLabel!.trim() || DEFAULT_CTA_LABEL[current.type];
    if (changed('pricingType')) data.pricingType = dto.pricingType;
    if (changed('pricingValue')) data.pricingValue = dto.pricingValue;
    if (changed('summaryText'))
      data.summaryText = dto.summaryText?.trim() || null;
    if (changed('allowCodeStacking'))
      data.allowCodeStacking =
        current.type === PromotionType.SHOP ? dto.allowCodeStacking : false;
    if (changed('limitType')) data.limitType = dto.limitType;
    if (changed('quantityLimit'))
      data.quantityLimit = dto.quantityLimit ?? null;
    if (changed('startsAt'))
      data.startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    if (changed('endsAt'))
      data.endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    if (changed('termsText')) data.termsText = dto.termsText;
    if (changed('productId') && current.type === PromotionType.SHOP)
      data.productId = dto.productId ?? null;

    // A live promotion must stay valid after the edit, so the same checks as
    // publishing run against the result before anything is saved.
    if (isLive(current.status)) {
      const merged = { ...current, ...data } as Promotion;
      await this.assertPublishable(merged);
    }

    let status = current.status;
    if (current.status === PromotionStatus.SCHEDULED && changed('startsAt')) {
      const startsAt = data.startsAt as Date | null;
      if (!startsAt || startsAt <= new Date()) status = PromotionStatus.ACTIVE;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.promotion.update({ where: { id }, data: { ...data, status } });
      if (isLive(current.status) && changed('termsText')) {
        await this.snapshotTerms(tx, id, dto.termsText!);
      }
    });

    return this.get(id);
  }

  /** Only a draft nobody has ever seen may be deleted; everything else is kept. */
  /**
   * Delete from the dashboard. A draft that was never published is removed
   * outright. A published one is ended if it is still running, taken off the
   * homepage, archived and hidden: its row stays, because projects, proposals,
   * orders and the terms versions people agreed to still refer to it.
   */
  async remove(id: string) {
    const current = await this.findOrThrow(id);
    if (!current.publishedAt) {
      await this.prisma.promotion.delete({ where: { id } });
      await this.releaseImage(current.imagePublicId, id);
      return { id };
    }

    if (isLive(current.status)) {
      await this.close(id, PromotionStatus.CLOSED, 'DELETED');
    }
    const now = new Date();
    await this.prisma.promotion.update({
      where: { id },
      data: { archivedAt: current.archivedAt ?? now, deletedAt: now },
    });
    await this.unfeatureIf(id);
    return { id };
  }

  // ───────────────────────────────────────────── Lifecycle

  async publish(id: string) {
    const current = await this.findOrThrow(id);
    if (current.status !== PromotionStatus.DRAFT) {
      throw new BadRequestException('Only a draft can be published.');
    }
    if (current.archivedAt) {
      throw new BadRequestException('Unarchive the promotion first.');
    }
    await this.assertPublishable(current);

    const now = new Date();
    const status =
      current.startsAt && current.startsAt > now
        ? PromotionStatus.SCHEDULED
        : PromotionStatus.ACTIVE;

    await this.prisma.$transaction(async (tx) => {
      await tx.promotion.update({
        where: { id },
        data: { status, publishedAt: current.publishedAt ?? now },
      });
      await this.snapshotTerms(tx, id, current.termsText);
    });
    return this.get(id);
  }

  /** Back to draft. Counts and history stay; it can be published again. */
  async unpublish(id: string) {
    const current = await this.findOrThrow(id);
    if (!isLive(current.status)) {
      throw new BadRequestException(
        'Only a scheduled or active promotion can be unpublished.',
      );
    }
    await this.prisma.promotion.update({
      where: { id },
      data: { status: PromotionStatus.DRAFT },
    });
    await this.unfeatureIf(id);
    return this.get(id);
  }

  /** Stop the offer now. For architectural promotions, pending submissions stay reviewable. */
  async end(id: string) {
    const current = await this.findOrThrow(id);
    if (!isLive(current.status)) {
      throw new BadRequestException(
        'Only a scheduled or active promotion can be ended.',
      );
    }
    await this.close(id, PromotionStatus.CLOSED, 'ENDED_MANUALLY');
    return this.get(id);
  }

  async archive(id: string) {
    const current = await this.findOrThrow(id);
    if (isLive(current.status)) {
      throw new BadRequestException(
        'End or unpublish the promotion before archiving it.',
      );
    }
    await this.prisma.promotion.update({
      where: { id },
      data: { archivedAt: new Date() },
    });
    await this.unfeatureIf(id);
    return this.get(id);
  }

  async unarchive(id: string) {
    await this.findOrThrow(id);
    await this.prisma.promotion.update({
      where: { id },
      data: { archivedAt: null },
    });
    return this.get(id);
  }

  /** Reuse an offer: a fresh draft with the same content, terms and pricing. */
  async duplicate(id: string, userId: string) {
    const src = await this.findOrThrow(id);
    const code = await this.nextFreeCode(`${src.code}-COPY`);
    const copy = await this.prisma.promotion.create({
      data: {
        code,
        name: `${src.name} (copy)`,
        type: src.type,
        title: src.title,
        description: src.description,
        detailsText: src.detailsText,
        ctaLabel: src.ctaLabel,
        imageUrl: src.imageUrl,
        imagePublicId: src.imagePublicId,
        imageWidth: src.imageWidth,
        imageHeight: src.imageHeight,
        imageCrop: src.imageCrop ?? undefined,
        pricingType: src.pricingType,
        pricingValue: src.pricingValue,
        summaryText: src.summaryText,
        allowCodeStacking: src.allowCodeStacking,
        limitType: src.limitType,
        quantityLimit: src.quantityLimit,
        termsText: src.termsText,
        productId: src.productId,
        createdById: userId,
      },
    });
    return this.get(copy.id);
  }

  async setReviewComplete(id: string, reviewComplete: boolean) {
    const current = await this.findOrThrow(id);
    if (current.type !== PromotionType.ARCHITECTURAL) {
      throw new BadRequestException(
        'Only architectural promotions have a review stage.',
      );
    }
    if (isLive(current.status) || current.status === PromotionStatus.DRAFT) {
      throw new BadRequestException(
        'Review can be marked complete once the promotion is closed or expired.',
      );
    }
    await this.prisma.promotion.update({
      where: { id },
      data: { reviewComplete },
    });
    return this.get(id);
  }

  /**
   * End a live promotion and take it off the homepage. Shared by the manual
   * End action, the date-range expiry and (later) the quantity limit. The
   * status guard in the update makes it safe to call twice.
   */
  async close(
    id: string,
    status: typeof PromotionStatus.CLOSED | typeof PromotionStatus.EXPIRED,
    reason: string,
  ): Promise<boolean> {
    const { count } = await this.prisma.promotion.updateMany({
      where: { id, status: { in: LIVE_STATUSES } },
      data: { status, closedAt: new Date(), closedReason: reason },
    });
    if (count) await this.unfeatureIf(id);
    return count > 0;
  }

  // ───────────────────────────────────────────── Homepage feature

  async getFeaturedId(): Promise<string | null> {
    return (await this.settings.get(FEATURED_PROMOTION_KEY)) || null;
  }

  /**
   * Put one promotion in the homepage space, or clear it. Switching only
   * changes which id is stored — the promotion that was there keeps running,
   * and nobody's counts are touched.
   */
  async setFeatured(promotionId: string | null) {
    if (promotionId) {
      const row = await this.findOrThrow(promotionId);
      if (row.archivedAt || !isLive(row.status)) {
        throw new BadRequestException(
          'Only a scheduled or active promotion can be featured.',
        );
      }
    }
    await this.settings.set(
      FEATURED_PROMOTION_KEY,
      promotionId ?? '',
      'The promotion shown in the homepage promotional space',
    );
    return { featuredPromotionId: promotionId };
  }

  /** Housekeeping after something else closed a promotion (e.g. its target). */
  async afterClosed(id: string) {
    await this.unfeatureIf(id);
  }

  private async unfeatureIf(id: string) {
    if ((await this.getFeaturedId()) === id) {
      await this.settings.set(FEATURED_PROMOTION_KEY, '');
    }
  }

  // ───────────────────────────────────────────── Image

  async uploadImage(id: string, file: Express.Multer.File) {
    const current = await this.findOrThrow(id);
    const uploaded = await this.cloudinary.upload(file, PROMOTION_IMAGE_FOLDER);
    await this.prisma.promotion.update({
      where: { id },
      data: {
        imageUrl: uploaded.url,
        imagePublicId: uploaded.publicId,
        imageWidth: uploaded.width ?? null,
        imageHeight: uploaded.height ?? null,
        // Crops are fractions of a particular photo; a new photo starts fresh.
        imageCrop: Prisma.DbNull,
      },
    });
    await this.releaseImage(current.imagePublicId, id);
    return this.get(id);
  }

  async setImageCrop(id: string, crop: unknown) {
    const current = await this.findOrThrow(id);
    if (!current.imageUrl)
      throw new BadRequestException('Upload an image first.');
    await this.prisma.promotion.update({
      where: { id },
      data: {
        imageCrop: crop ? (crop as Prisma.InputJsonValue) : Prisma.DbNull,
      },
    });
    return this.get(id);
  }

  async removeImage(id: string) {
    const current = await this.findOrThrow(id);
    await this.prisma.promotion.update({
      where: { id },
      data: {
        imageUrl: null,
        imagePublicId: null,
        imageWidth: null,
        imageHeight: null,
        imageCrop: Prisma.DbNull,
      },
    });
    await this.releaseImage(current.imagePublicId, id);
    return this.get(id);
  }

  /** Delete an image from Cloudinary unless a duplicate still uses it. */
  private async releaseImage(publicId: string | null, exceptId: string) {
    if (!publicId) return;
    const stillUsed = await this.prisma.promotion.count({
      where: { imagePublicId: publicId, id: { not: exceptId } },
    });
    if (stillUsed) return;
    try {
      await this.cloudinary.delete(publicId);
    } catch (err) {
      this.logger.warn(
        `Could not delete promotion image ${publicId}: ${String(err)}`,
      );
    }
  }

  // ───────────────────────────────────────────── Public

  /** What the homepage space shows, or null when nothing active is featured. */
  async getFeaturedPublic() {
    const id = await this.getFeaturedId();
    if (!id) return null;
    const row = await this.prisma.promotion.findUnique({
      where: { id },
      include: { product: { select: productSelect } },
    });
    if (!row || row.archivedAt || row.status !== PromotionStatus.ACTIVE) {
      return null;
    }
    if (row.type === PromotionType.SHOP && !this.productSellable(row)) {
      return null;
    }
    return this.toPublic(row);
  }

  /**
   * The "View Offer Details" page. Ended promotions still resolve, so an old
   * link explains the offer is over instead of failing — but `isOpen` is what
   * the New Project form and checkout will check before honouring it.
   */
  async getPublicByCode(code: string) {
    const row = await this.prisma.promotion.findUnique({
      where: { code: code.toUpperCase() },
      include: { product: { select: productSelect } },
    });
    if (!row || row.status === PromotionStatus.DRAFT) {
      throw new NotFoundException('This offer could not be found.');
    }
    const version = await this.prisma.promotionTermsVersion.findFirst({
      where: { promotionId: row.id },
      orderBy: { version: 'desc' },
    });
    const availability = row.archivedAt
      ? 'ENDED'
      : row.status === PromotionStatus.ACTIVE
        ? 'OPEN'
        : row.status === PromotionStatus.SCHEDULED
          ? 'UPCOMING'
          : 'ENDED';
    return {
      ...this.toPublic(row),
      availability,
      isOpen: availability === 'OPEN',
      startsAt: row.startsAt,
      endsAt:
        row.limitType === PromotionLimitType.DATE_RANGE ? row.endsAt : null,
      detailsText: row.detailsText,
      termsText: version?.text ?? row.termsText,
      termsVersion: version?.version ?? null,
      timeZone: await this.settings.getBusinessTimezone(),
    };
  }

  // ───────────────────────────────────────────── Scheduling

  /**
   * Start scheduled promotions whose time has come and expire date-range
   * promotions whose time is up. Run every minute by the scheduler; each step
   * is a guarded update, so overlapping runs cannot double-apply.
   */
  async runSchedule(now = new Date()) {
    const { count: started } = await this.prisma.promotion.updateMany({
      where: { status: PromotionStatus.SCHEDULED, startsAt: { lte: now } },
      data: { status: PromotionStatus.ACTIVE },
    });
    if (started) this.logger.log(`Started ${started} scheduled promotion(s)`);

    const due = await this.prisma.promotion.findMany({
      where: {
        status: { in: LIVE_STATUSES },
        limitType: PromotionLimitType.DATE_RANGE,
        endsAt: { lte: now },
      },
      select: { id: true, name: true, code: true },
    });
    for (const p of due) {
      if (await this.close(p.id, PromotionStatus.EXPIRED, 'DATE_RANGE_ENDED')) {
        this.logger.log(`Promotion ${p.code} expired`);
        await this.notify(
          p.id,
          'Promotion expired',
          `"${p.name}" (${p.code}) reached its end date and has been removed from the homepage.`,
        );
      }
    }
  }

  async notify(id: string, title: string, message: string) {
    try {
      await this.notifications.createNotificationsForAdminsAndPMs({
        type: 'PROMOTION',
        title,
        message,
        link: `/dashboard/media/promotions/${id}`,
      });
    } catch (err) {
      this.logger.warn(`Promotion notification failed: ${String(err)}`);
    }
  }

  // ───────────────────────────────────────────── Checks

  /** Everything a promotion needs before the public may see it. */
  private async assertPublishable(p: Promotion) {
    const problems: string[] = [];
    if (!p.title?.trim()) problems.push('Add a title.');
    if (!p.description?.trim()) problems.push('Add a short description.');
    if (!p.ctaLabel?.trim()) problems.push('Add a button label.');
    if (!p.termsText?.trim()) problems.push('Add the offer terms.');

    const value = Number(p.pricingValue);
    if (!(value > 0))
      problems.push('Enter a promotional price or discount above zero.');
    if (p.pricingType === PromotionPricingType.PERCENT_OFF && value > 100) {
      problems.push('A percentage discount cannot exceed 100%.');
    }

    const now = new Date();
    const startsAt = p.startsAt ? new Date(p.startsAt) : null;
    const endsAt = p.endsAt ? new Date(p.endsAt) : null;
    if (p.limitType === PromotionLimitType.QUANTITY) {
      const used =
        p.type === PromotionType.ARCHITECTURAL ? p.acceptedCount : p.unitsSold;
      if (!p.quantityLimit || p.quantityLimit < 1) {
        problems.push('Enter the quantity limit.');
      } else if (p.quantityLimit <= used) {
        problems.push(
          `The quantity limit must be above the ${used} already counted.`,
        );
      }
      if (endsAt)
        problems.push(
          'A quantity-limited promotion cannot also have an end date.',
        );
    } else {
      if (!startsAt || !endsAt)
        problems.push('Enter both a start and an end date.');
      else if (endsAt <= startsAt)
        problems.push('The end date must be after the start date.');
      else if (endsAt <= now)
        problems.push('The end date is already in the past.');
      if (p.quantityLimit)
        problems.push(
          'A date-range promotion cannot also have a quantity limit.',
        );
    }

    if (p.type === PromotionType.SHOP) {
      if (!p.productId) {
        problems.push('Choose the Shop product.');
      } else {
        const product = await this.prisma.product.findUnique({
          where: { id: p.productId },
          select: { price: true, status: true, deletedAt: true, title: true },
        });
        if (!product || product.deletedAt) {
          problems.push('The selected product no longer exists.');
        } else {
          if (product.status !== ProductStatus.ACTIVE) {
            problems.push(`"${product.title}" is not active in the Shop.`);
          }
          if (
            p.pricingType === PromotionPricingType.FIXED_PRICE &&
            value >= Number(product.price)
          ) {
            problems.push(
              `The promotional price must be below the regular $${Number(product.price).toFixed(2)}.`,
            );
          }
          const conflict = await this.prisma.promotion.findFirst({
            where: {
              id: { not: p.id },
              productId: p.productId,
              type: PromotionType.SHOP,
              status: { in: LIVE_STATUSES },
              archivedAt: null,
            },
            select: { name: true },
          });
          if (conflict) {
            problems.push(
              `"${conflict.name}" is already running on this product. End it first.`,
            );
          }
        }
      }
    }

    if (problems.length) {
      throw new BadRequestException(problems.join(' '));
    }
  }

  private async assertCodeFree(code: string) {
    const taken = await this.prisma.promotion.findUnique({ where: { code } });
    if (taken) throw new ConflictException(`The code ${code} is already used.`);
  }

  private async nextFreeCode(base: string) {
    const trimmed = base.slice(0, 20);
    for (let n = 1; n < 100; n++) {
      const candidate = n === 1 ? trimmed : `${trimmed}${n}`;
      if (
        !(await this.prisma.promotion.findUnique({
          where: { code: candidate },
        }))
      ) {
        return candidate;
      }
    }
    throw new ConflictException('Could not find a free code for the copy.');
  }

  /** New terms version when the text differs from the latest one. */
  private async snapshotTerms(
    tx: Prisma.TransactionClient,
    promotionId: string,
    text: string,
  ) {
    const latest = await tx.promotionTermsVersion.findFirst({
      where: { promotionId },
      orderBy: { version: 'desc' },
    });
    if (latest?.text === text) return latest;
    return tx.promotionTermsVersion.create({
      data: { promotionId, version: (latest?.version ?? 0) + 1, text },
    });
  }

  private async findOrThrow(id: string): Promise<PromotionWithProduct> {
    const row = await this.prisma.promotion.findUnique({
      where: { id },
      include: { product: { select: productSelect } },
    });
    if (!row || row.deletedAt)
      throw new NotFoundException('Promotion not found');
    return row;
  }

  private productSellable(row: PromotionWithProduct) {
    return (
      !!row.product &&
      !row.product.deletedAt &&
      row.product.status === ProductStatus.ACTIVE
    );
  }

  // ───────────────────────────────────────────── Shapes

  private pricing(row: PromotionWithProduct) {
    const value = Number(row.pricingValue);
    const regular = row.product ? Number(row.product.price) : null;
    return {
      pricingType: row.pricingType,
      pricingValue: value,
      summary: pricingSummary(
        row.type,
        row.pricingType,
        value,
        row.summaryText,
      ),
      summaryText: row.summaryText,
      regularPrice: regular,
      promotionalPrice:
        regular === null
          ? null
          : promotionalPriceCents(
              Math.round(regular * 100),
              row.pricingType,
              value,
            ) / 100,
    };
  }

  private toAdmin(row: PromotionWithProduct, featuredId: string | null) {
    const progressCount =
      row.type === PromotionType.ARCHITECTURAL
        ? row.acceptedCount
        : row.unitsSold;
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      type: row.type,
      status: row.status,
      reviewComplete: row.reviewComplete,
      closedReason: row.closedReason,
      publishedAt: row.publishedAt,
      closedAt: row.closedAt,
      archivedAt: row.archivedAt,
      featured: featuredId === row.id,
      title: row.title,
      description: row.description,
      ctaLabel: row.ctaLabel,
      image: row.imageUrl
        ? {
            url: row.imageUrl,
            width: row.imageWidth,
            height: row.imageHeight,
            crop: row.imageCrop,
          }
        : null,
      ...this.pricing(row),
      allowCodeStacking: row.allowCodeStacking,
      limitType: row.limitType,
      quantityLimit: row.quantityLimit,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      termsText: row.termsText,
      detailsText: row.detailsText,
      product: row.product
        ? {
            id: row.product.id,
            slug: row.product.slug,
            title: row.product.title,
            price: Number(row.product.price),
            status: row.product.status,
            removed: !!row.product.deletedAt,
            imageUrl: row.product.images[0]?.url ?? null,
          }
        : null,
      acceptedCount: row.acceptedCount,
      unitsSold: row.unitsSold,
      progressCount,
      // Filled in by the controller from PromotionSubmissionsService (and,
      // for Shop promotions, from orders).
      pendingCount: null as number | null,
      resultsCount: null as number | null,
      hasActivity: row.acceptedCount > 0 || row.unitsSold > 0,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private toPublic(row: PromotionWithProduct) {
    const isShop = row.type === PromotionType.SHOP;
    return {
      code: row.code,
      type: row.type,
      title: row.title,
      description: row.description,
      ctaLabel: row.ctaLabel,
      ctaUrl: isShop
        ? row.product
          ? `/shop/${row.product.slug}`
          : '/shop'
        : `/new-project?promo=${encodeURIComponent(row.code)}`,
      detailsUrl: `/offers/${encodeURIComponent(row.code)}`,
      image: row.imageUrl
        ? {
            url: row.imageUrl,
            width: row.imageWidth,
            height: row.imageHeight,
            crop: row.imageCrop,
          }
        : null,
      offer: this.pricing(row),
      product:
        isShop && row.product
          ? {
              slug: row.product.slug,
              title: row.product.title,
              imageUrl: row.product.images[0]?.url ?? null,
            }
          : null,
    };
  }
}
