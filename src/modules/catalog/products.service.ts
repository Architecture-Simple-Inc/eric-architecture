import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  ProductFulfillment,
  ProductStatus,
  ShopItemType,
} from '@prisma/client';
import {
  ShopOffer,
  ShopPromotionsService,
} from '../promotions/shop-promotions.service';
import slugify from 'slugify';
import { PrismaService } from 'src/prisma/prisma.service';
import { CloudinaryStrategy } from 'src/upload/strategies/cloudinary.strategy';
import {
  CreateProductDto,
  ProductQueryDto,
  ProductVariantDto,
  RecordProductFileDto,
  UpdateProductDto,
} from './dto/product.dto';
import {
  CATALOG_FOLDERS,
  DEFAULT_PLAN_LICENSE_TEXT,
  defaultFulfillment,
  licenseRequired,
} from './catalog.constants';

/**
 * What a shopper may see of a product. Cost, file storage IDs and inventory
 * counts stay on the admin side; the storefront only learns whether a variant
 * is in stock.
 */
const PUBLIC_PRODUCT_SELECT = {
  id: true,
  slug: true,
  title: true,
  description: true,
  itemType: true,
  fulfillment: true,
  price: true,
  requiresLicense: true,
  licenseText: true,
  isFeatured: true,
  displayOrder: true,
  createdAt: true,
  images: {
    orderBy: { order: 'asc' },
    select: { id: true, url: true, width: true, height: true },
  },
  variants: {
    where: { isActive: true },
    orderBy: { order: 'asc' },
    select: { id: true, size: true, color: true, inventory: true },
  },
  files: {
    orderBy: { order: 'asc' },
    select: { fileName: true, format: true, size: true },
  },
} satisfies Prisma.ProductSelect;

const ADMIN_PRODUCT_INCLUDE = {
  images: { orderBy: { order: 'asc' } },
  variants: { orderBy: { order: 'asc' } },
  files: { orderBy: { order: 'asc' } },
  _count: { select: { orderItems: true } },
} satisfies Prisma.ProductInclude;

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryStrategy,
    private readonly shopPromotions: ShopPromotionsService,
  ) {}

  // ───────────────────────────────────────────── Storefront

  async listPublic(query: ProductQueryDto) {
    const products = await this.prisma.product.findMany({
      where: {
        deletedAt: null,
        status: ProductStatus.ACTIVE,
        ...(query.itemType ? { itemType: query.itemType } : {}),
        ...(query.featured ? { isFeatured: true } : {}),
        ...(query.search
          ? { title: { contains: query.search.trim(), mode: 'insensitive' } }
          : {}),
      },
      orderBy: this.orderBy(query.sort, query.featured),
      select: PUBLIC_PRODUCT_SELECT,
    });
    const offers = await this.shopPromotions.offersFor(products);
    return products.map((p) => this.toPublic(p, offers.get(p.id)));
  }

  async getPublic(slugOrId: string) {
    const product = await this.prisma.product.findFirst({
      where: {
        deletedAt: null,
        status: ProductStatus.ACTIVE,
        OR: [{ slug: slugOrId }, { id: slugOrId }],
      },
      select: PUBLIC_PRODUCT_SELECT,
    });
    if (!product) throw new NotFoundException('Product not found');
    const offers = await this.shopPromotions.offersFor([product]);
    return this.toPublic(product, offers.get(product.id));
  }

  private toPublic(
    product: Prisma.ProductGetPayload<{ select: typeof PUBLIC_PRODUCT_SELECT }>,
    offer?: ShopOffer,
  ) {
    const isPhysical = product.fulfillment === ProductFulfillment.PHYSICAL;
    const variants = product.variants.map(({ inventory, ...v }) => ({
      ...v,
      inStock: !isPhysical || inventory > 0,
    }));
    const needsLicense = licenseRequired(
      product.itemType,
      product.requiresLicense,
    );
    return {
      ...product,
      price: Number(product.price),
      requiresLicense: needsLicense,
      licenseText: needsLicense
        ? product.licenseText || DEFAULT_PLAN_LICENSE_TEXT
        : null,
      variants,
      inStock: !isPhysical || variants.some((v) => v.inStock),
      sizes: uniq(variants.map((v) => v.size)),
      colors: uniq(variants.map((v) => v.color)),
      // The live Shop promotion, while it has units at the offer price. The
      // price charged is still decided at checkout, never from this.
      promotion:
        offer && (offer.remaining === null || offer.remaining > 0)
          ? {
              code: offer.code,
              title: offer.title,
              summary: offer.summary,
              regularPrice: offer.regularCents / 100,
              promotionalPrice: offer.promoCents / 100,
              endsAt: offer.endsAt,
              limitedQuantity: offer.remaining !== null,
              allowCodeStacking: offer.allowCodeStacking,
              termsText: offer.termsText,
              termsVersion: offer.termsVersion,
              detailsUrl: `/offers/${encodeURIComponent(offer.code)}`,
            }
          : null,
    };
  }

  // ───────────────────────────────────────────── Admin

  async listAdmin(query: ProductQueryDto) {
    const products = await this.prisma.product.findMany({
      where: {
        deletedAt: null,
        ...(query.status ? { status: query.status } : {}),
        ...(query.itemType ? { itemType: query.itemType } : {}),
        ...(query.search
          ? { title: { contains: query.search.trim(), mode: 'insensitive' } }
          : {}),
      },
      orderBy: this.orderBy(query.sort ?? 'newest'),
      include: ADMIN_PRODUCT_INCLUDE,
    });
    return products.map((p) => this.toAdmin(p));
  }

  async getAdmin(id: string) {
    const product = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
      include: ADMIN_PRODUCT_INCLUDE,
    });
    if (!product) throw new NotFoundException('Product not found');
    return this.toAdmin(product);
  }

  private toAdmin(
    product: Prisma.ProductGetPayload<{ include: typeof ADMIN_PRODUCT_INCLUDE }>,
  ) {
    const { _count, ...rest } = product;
    return {
      ...rest,
      price: Number(product.price),
      unitCost: Number(product.unitCost),
      orderCount: _count.orderItems,
      totalInventory: product.variants
        .filter((v) => v.isActive)
        .reduce((sum, v) => sum + v.inventory, 0),
    };
  }

  async create(dto: CreateProductDto, userId: string) {
    const fulfillment = dto.fulfillment ?? defaultFulfillment(dto.itemType);
    const requiresLicense = licenseRequired(
      dto.itemType,
      dto.requiresLicense ?? false,
    );

    const product = await this.prisma.product.create({
      data: {
        slug: await this.uniqueSlug(dto.title),
        title: dto.title.trim(),
        description: dto.description,
        itemType: dto.itemType,
        fulfillment,
        price: dto.price,
        unitCost: dto.unitCost ?? 0,
        status: ProductStatus.DRAFT,
        requiresLicense,
        licenseText: requiresLicense ? dto.licenseText || null : null,
        taxCode: dto.taxCode || null,
        displayOrder: dto.displayOrder ?? 0,
        isFeatured: dto.isFeatured ?? false,
        createdById: userId,
        variants:
          fulfillment === ProductFulfillment.PHYSICAL
            ? { create: this.variantRows(dto.variants) }
            : undefined,
      },
    });
    return this.getAdmin(product.id);
  }

  async update(id: string, dto: UpdateProductDto) {
    const existing = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
      include: {
        variants: { include: { _count: { select: { orderItems: true } } } },
        _count: { select: { files: true, images: true } },
      },
    });
    if (!existing) throw new NotFoundException('Product not found');

    const itemType = dto.itemType ?? existing.itemType;
    const fulfillment =
      dto.fulfillment ??
      (dto.itemType ? defaultFulfillment(dto.itemType) : existing.fulfillment);
    const requiresLicense = licenseRequired(
      itemType,
      dto.requiresLicense ?? existing.requiresLicense,
    );
    const status = dto.status ?? existing.status;

    if (status === ProductStatus.ACTIVE) {
      this.assertPublishable({
        fulfillment,
        imageCount: existing._count.images,
        fileCount: existing._count.files,
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.product.update({
        where: { id },
        data: {
          ...(dto.title !== undefined
            ? { title: dto.title.trim() }
            : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
          itemType,
          fulfillment,
          ...(dto.price !== undefined ? { price: dto.price } : {}),
          ...(dto.unitCost !== undefined ? { unitCost: dto.unitCost } : {}),
          status,
          requiresLicense,
          ...(dto.licenseText !== undefined || !requiresLicense
            ? { licenseText: requiresLicense ? dto.licenseText || null : null }
            : {}),
          ...(dto.taxCode !== undefined ? { taxCode: dto.taxCode || null } : {}),
          ...(dto.displayOrder !== undefined
            ? { displayOrder: dto.displayOrder }
            : {}),
          ...(dto.isFeatured !== undefined
            ? { isFeatured: dto.isFeatured }
            : {}),
        },
      });

      if (fulfillment === ProductFulfillment.PHYSICAL) {
        // A product turned physical with no variants yet still needs its one
        // default variant, even when the form sent no list.
        if (dto.variants !== undefined || existing.variants.length === 0) {
          await this.syncVariants(tx, id, existing.variants, dto.variants);
        }
      } else {
        // Digital items carry no inventory. Variants already sold stay for
        // the receipts; the rest go.
        for (const v of existing.variants) {
          if (v._count.orderItems > 0) {
            await tx.productVariant.update({
              where: { id: v.id },
              data: { isActive: false },
            });
          } else {
            await tx.productVariant.delete({ where: { id: v.id } });
          }
        }
      }
    });

    return this.getAdmin(id);
  }

  /**
   * "Remove" in the Catalog. The row stays so every past order, receipt and
   * report still resolves it; it just disappears from the shop and the admin
   * list. Images and files stay in Cloudinary for the same reason — a buyer's
   * download link must keep working.
   */
  async remove(id: string) {
    const existing = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Product not found');
    await this.prisma.product.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        status: ProductStatus.INACTIVE,
        isFeatured: false,
      },
    });
    return { id };
  }

  // ───────────────────────────────────────────── Images

  async addImages(id: string, files: Express.Multer.File[]) {
    const product = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
      include: { _count: { select: { images: true } } },
    });
    if (!product) throw new NotFoundException('Product not found');
    if (product._count.images + files.length > 10) {
      throw new BadRequestException('A product can have at most 10 images.');
    }

    const uploaded = await this.cloudinary.uploadMultiple(
      files,
      CATALOG_FOLDERS.productImages,
    );
    await this.prisma.productImage.createMany({
      data: uploaded.map((u, i) => ({
        productId: id,
        url: u.url,
        publicId: u.publicId,
        width: u.width ?? null,
        height: u.height ?? null,
        order: product._count.images + i,
      })),
    });
    return this.getAdmin(id);
  }

  async removeImage(id: string, imageId: string) {
    const image = await this.prisma.productImage.findFirst({
      where: { id: imageId, productId: id },
    });
    if (!image) throw new NotFoundException('Image not found');

    const product = await this.prisma.product.findUnique({
      where: { id },
      include: { _count: { select: { images: true } } },
    });
    if (
      product?.status === ProductStatus.ACTIVE &&
      product._count.images <= 1
    ) {
      throw new BadRequestException(
        'An active product needs at least one image. Add another image or deactivate the product first.',
      );
    }

    await this.prisma.productImage.delete({ where: { id: imageId } });
    // Order lines copy text, not pictures, so no receipt depends on the image.
    await this.cloudinary.delete(image.publicId);
    return this.getAdmin(id);
  }

  async reorderImages(id: string, ids: string[]) {
    const images = await this.prisma.productImage.findMany({
      where: { productId: id },
      select: { id: true },
    });
    const known = new Set(images.map((i) => i.id));
    if (ids.length !== known.size || !ids.every((i) => known.has(i))) {
      throw new BadRequestException(
        'The new order must list every image of this product exactly once.',
      );
    }
    await this.prisma.$transaction(
      ids.map((imageId, order) =>
        this.prisma.productImage.update({
          where: { id: imageId },
          data: { order },
        }),
      ),
    );
    return this.getAdmin(id);
  }

  // ───────────────────────────────────────────── Downloadable files

  /**
   * Record a file the browser has already uploaded to Cloudinary with a
   * signature from `CatalogUploadsController`. Its size and format are read
   * back from Cloudinary, and it must sit in the private product-files folder,
   * so a client cannot attach somebody else's asset or a public one.
   */
  async recordFile(id: string, dto: RecordProductFileDto) {
    const product = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
      include: { _count: { select: { files: true } } },
    });
    if (!product) throw new NotFoundException('Product not found');
    if (product.fulfillment !== ProductFulfillment.DIGITAL) {
      throw new BadRequestException(
        'Downloadable files can only be attached to digital products.',
      );
    }
    if (!dto.publicId.startsWith(`${CATALOG_FOLDERS.productFiles}/`)) {
      throw new BadRequestException('File was not uploaded to the shop folder.');
    }

    const resource = await this.cloudinary.getResource(dto.publicId, {
      resourceType: dto.resourceType,
      type: 'authenticated',
    });
    if (!resource) {
      throw new BadRequestException(
        'The uploaded file could not be found. Please upload it again.',
      );
    }

    await this.prisma.productFile.create({
      data: {
        productId: id,
        fileName: dto.fileName.trim(),
        publicId: dto.publicId,
        resourceType: dto.resourceType,
        format: resource.format ?? null,
        size: resource.bytes ?? 0,
        order: product._count.files,
      },
    });
    return this.getAdmin(id);
  }

  async removeFile(id: string, fileId: string) {
    const file = await this.prisma.productFile.findFirst({
      where: { id: fileId, productId: id },
    });
    if (!file) throw new NotFoundException('File not found');

    const product = await this.prisma.product.findUnique({
      where: { id },
      include: {
        _count: { select: { files: true, orderItems: true } },
      },
    });
    if (
      product?.status === ProductStatus.ACTIVE &&
      product._count.files <= 1
    ) {
      throw new BadRequestException(
        'An active digital product needs at least one file. Upload the replacement first or deactivate the product.',
      );
    }

    await this.prisma.productFile.delete({ where: { id: fileId } });

    // Past buyers download through the product's current files, so a file is
    // only destroyed when nobody has bought the product yet. Otherwise it is
    // detached here and stays in storage.
    if (!product?._count.orderItems) {
      await this.cloudinary.destroy(file.publicId, {
        resourceType: file.resourceType,
        type: 'authenticated',
      });
    }
    return this.getAdmin(id);
  }

  // ───────────────────────────────────────────── Helpers

  /**
   * An active product is on sale, so it must be sellable: a picture to show,
   * and for digital goods something to deliver after payment.
   */
  private assertPublishable(p: {
    fulfillment: ProductFulfillment;
    imageCount: number;
    fileCount: number;
  }) {
    if (p.imageCount === 0) {
      throw new BadRequestException(
        'Add at least one image before making the product active.',
      );
    }
    if (p.fulfillment === ProductFulfillment.DIGITAL && p.fileCount === 0) {
      throw new BadRequestException(
        'Upload the downloadable file before making a digital product active.',
      );
    }
  }

  private variantRows(variants?: ProductVariantDto[]) {
    const list = variants?.length
      ? variants
      : [{ size: null, color: null, sku: null, inventory: 0 }];
    return list.map((v, order) => ({
      size: v.size?.trim() || null,
      color: v.color?.trim() || null,
      sku: v.sku?.trim() || null,
      inventory: v.inventory,
      isActive: (v as ProductVariantDto).isActive ?? true,
      order,
    }));
  }

  private async syncVariants(
    tx: Prisma.TransactionClient,
    productId: string,
    existing: { id: string; _count: { orderItems: number } }[],
    incoming: ProductVariantDto[] | undefined,
  ) {
    const list = incoming?.length
      ? incoming
      : [{ size: null, color: null, sku: null, inventory: 0 } as ProductVariantDto];
    const keepIds = new Set(list.filter((v) => v.id).map((v) => v.id));

    for (const v of existing) {
      if (keepIds.has(v.id)) continue;
      if (v._count.orderItems > 0) {
        await tx.productVariant.update({
          where: { id: v.id },
          data: { isActive: false },
        });
      } else {
        await tx.productVariant.delete({ where: { id: v.id } });
      }
    }

    const existingIds = new Set(existing.map((v) => v.id));
    for (const [order, v] of list.entries()) {
      const data = {
        size: v.size?.trim() || null,
        color: v.color?.trim() || null,
        sku: v.sku?.trim() || null,
        inventory: v.inventory,
        isActive: v.isActive ?? true,
        order,
      };
      if (v.id && existingIds.has(v.id)) {
        await tx.productVariant.update({ where: { id: v.id }, data });
      } else {
        await tx.productVariant.create({ data: { ...data, productId } });
      }
    }
  }

  private orderBy(
    sort?: ProductQueryDto['sort'],
    featured?: boolean,
  ): Prisma.ProductOrderByWithRelationInput[] {
    if (featured) {
      return [{ featuredOrder: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }];
    }
    switch (sort) {
      case 'oldest':
        return [{ createdAt: 'asc' }];
      case 'name-asc':
        return [{ title: 'asc' }];
      case 'name-desc':
        return [{ title: 'desc' }];
      case 'newest':
        return [{ createdAt: 'desc' }];
      case 'order':
      default:
        return [{ displayOrder: 'asc' }, { createdAt: 'desc' }];
    }
  }

  private async uniqueSlug(title: string) {
    const base =
      slugify(title, { lower: true, strict: true }).slice(0, 80) || 'item';
    let slug = base;
    for (let n = 2; await this.prisma.product.findUnique({ where: { slug } }); n++) {
      slug = `${base}-${n}`;
    }
    return slug;
  }
}

function uniq(values: (string | null)[]) {
  return Array.from(new Set(values.filter((v): v is string => Boolean(v))));
}
