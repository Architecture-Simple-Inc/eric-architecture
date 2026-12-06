import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';

import {
  MediaContentType,
  MediaStatus,
  Prisma,
  UserRole,
  AssetType,
  ProjectCategory,
} from '@prisma/client';
import slugify from 'slugify';
import { PrismaService } from 'src/prisma/prisma.service';
import { CloudinaryStrategy } from 'src/upload/strategies/cloudinary.strategy';
import {
  HOME_IMAGE_FOLDER_PREFIX,
} from './home-images.constants';
import {
  buildHomeImagesReport,
  describeHomeImageProblems,
  parseStoredHomeImage,
  type HomeDevice,
  type HomePhoto,
} from './home-images';
import { SetHomeImageDto } from './dto/home-image.dto';
import {
  CreateMediaCommentDto,
  CreateMediaContentDto,
} from './dto/create-media-content.dto';
import { UpdateMediaContentDto } from './dto/update-media-content.dto';
import {
  AssetCropDto,
  CropRectDto,
  UpdateMediaAssetDto,
} from './dto/update-media-asset.dto';

@Injectable()
export class MediaService {
  private readonly allowedMediaRoles = new Set<UserRole>([
    UserRole.SUPER_ADMIN,
    UserRole.ADMIN,
    UserRole.MEDIA_MANAGER,
  ]);

  constructor(
    private prisma: PrismaService,
    private cloudinary: CloudinaryStrategy,
  ) { }

  async create(dto: CreateMediaContentDto, userId: string, userRole: UserRole) {
    if (!this.allowedMediaRoles.has(userRole)) {
      throw new ForbiddenException('Not authorized to create media content');
    }

    let slug = dto.slug || slugify(dto.title, { lower: true, strict: true });

    // Ensure unique slug
    let counter = 1;
    let baseSlug = slug;
    while (await this.prisma.mediaContent.findUnique({ where: { slug } })) {
      slug = `${baseSlug}-${counter++}`;
    }

    return this.prisma.mediaContent.create({
      data: {
        ...dto,
        slug,
        createdById: userId,
        status: dto.status || MediaStatus.DRAFT,
        coordinates: dto.coordinates
          ? JSON.stringify(dto.coordinates)
          : undefined,
      },
    });
  }

  async addAssets(
    mediaId: string,
    files: Express.Multer.File[],
    uploadedById: string,
    userRole: UserRole,
  ) {
    const media = await this.prisma.mediaContent.findUnique({
      where: { id: mediaId },
      include: { assets: true },
    });

    if (!media) throw new NotFoundException('Media not found');

    if (
      !this.allowedMediaRoles.has(userRole) &&
      media.createdById !== uploadedById
    ) {
      throw new ForbiddenException(
        'Not authorized to add assets to this content',
      );
    }

    const folder = `architecture-simple/media/${media.contentType.toLowerCase()}/${media.slug || media.id}`;

    // Where this batch starts in the gallery. Every asset used to be created
    // with the default order of 0, which made the `orderBy: { order: 'asc' }`
    // on every read a no-op — the galleries were really showing whatever order
    // the database happened to return, and nothing could change it. New uploads
    // append after what is already there rather than claiming a position ahead
    // of it.
    const highest = await this.prisma.mediaAsset.aggregate({
      where: { mediaContentId: mediaId },
      _max: { order: true },
    });
    const firstOrder = (highest._max.order ?? -1) + 1;

    const uploadedAssets = await Promise.all(
      files.map(async (file, index) => {
        const result = await this.cloudinary.upload(file, folder);

        const assetType = this.determineAssetType(file.mimetype);

        return this.prisma.mediaAsset.create({
          data: {
            mediaContentId: mediaId,
            uploadedById,
            type: assetType,
            order: firstOrder + index,
            title: file.originalname,
            originalUrl: result.url,
            cdnUrl: result.url,
            fileSize: result.size,
            mimeType: file.mimetype,
            width: result.width,
            height: result.height,
            format: result.format,
            // You can add blurHash generation later
          },
        });
      }),
    );

    // Auto set cover image if none exists and we have images
    if (!media.coverImage) {
      const firstImage = uploadedAssets.find(
        (a) => a.type === AssetType.IMAGE_2D,
      );
      if (firstImage) {
        await this.prisma.mediaContent.update({
          where: { id: mediaId },
          data: { coverImage: firstImage.cdnUrl },
        });
      }
    }

    return {
      message: 'Assets uploaded successfully',
      count: uploadedAssets.length,
      assets: uploadedAssets,
    };
  }

  /**
   * Set the gallery order for a piece of media.
   *
   * `assetIds` is the whole gallery in the order it should read, first to last.
   * Position in that array becomes `order`, which is what every read of this
   * media already sorts by — so the first id here is the image that leads the
   * card in a listing and opens the detail page.
   *
   * Written in one transaction: a half-applied reorder would leave two assets
   * claiming the same position, and the gallery would settle it arbitrarily.
   */
  async reorderAssets(
    mediaId: string,
    assetIds: string[],
    userId: string,
    userRole: UserRole,
  ) {
    const media = await this.prisma.mediaContent.findUnique({
      where: { id: mediaId },
      select: {
        id: true,
        createdById: true,
        coverImage: true,
        assets: { select: { id: true } },
      },
    });

    if (!media) throw new NotFoundException('Media not found');

    if (!this.allowedMediaRoles.has(userRole) && media.createdById !== userId) {
      throw new ForbiddenException('Not authorized to reorder this content');
    }

    // Every id must belong to this media, and the list must name all of them.
    // A partial list would silently renumber some assets against stale
    // positions, which is how duplicates and gaps creep in.
    const known = new Set(media.assets.map((a) => a.id));
    const unique = new Set(assetIds);
    if (
      unique.size !== assetIds.length ||
      assetIds.length !== known.size ||
      assetIds.some((id) => !known.has(id))
    ) {
      throw new BadRequestException(
        'The order must list every asset on this media exactly once',
      );
    }

    await this.prisma.$transaction(
      assetIds.map((id, index) =>
        this.prisma.mediaAsset.update({
          where: { id },
          data: { order: index },
        }),
      ),
    );

    const assets = await this.prisma.mediaAsset.findMany({
      where: { mediaContentId: mediaId },
      orderBy: { order: 'asc' },
    });

    // The cover follows the gallery. It is the same picture the listing leads
    // with, so leaving it pinned to whatever used to be first would have the
    // card and the page it opens disagree.
    const lead = assets.find((a) => a.type === AssetType.IMAGE_2D);
    if (lead && media.coverImage !== lead.cdnUrl) {
      await this.prisma.mediaContent.update({
        where: { id: mediaId },
        data: { coverImage: lead.cdnUrl },
      });
    }

    return { message: 'Order updated', assets };
  }

  async update(
    id: string,
    dto: UpdateMediaContentDto,
    userId: string,
    userRole: UserRole,
  ) {
    const media = await this.prisma.mediaContent.findUnique({ where: { id } });

    if (!media) throw new NotFoundException('Media not found');

    if (!this.allowedMediaRoles.has(userRole) && media.createdById !== userId) {
      throw new ForbiddenException('Not authorized to update this content');
    }

    // A project can only go on the home page once both of its homepage
    // images meet the requirements. One already there stays until removed.
    if (
      dto.isFeatured === true &&
      !media.isFeatured &&
      media.contentType !== MediaContentType.HOME_HERO
    ) {
      const report = await this.homeImagesReport(id);
      if (!report.eligible) {
        throw new BadRequestException(
          `This project can't be featured on the home page yet. ${describeHomeImageProblems(report)}`,
        );
      }
    }

    // Special handling for HOME_HERO isFeatured
    if (media.contentType === MediaContentType.HOME_HERO && dto.isFeatured === true) {
      await this.prisma.mediaContent.updateMany({
        where: {
          contentType: MediaContentType.HOME_HERO,
          id: { not: id },
        },
        data: { isFeatured: false },
      });
    }

    return this.prisma.mediaContent.update({
      where: { id },
      data: {
        ...dto,
        coordinates:
          dto.coordinates !== undefined
            ? JSON.stringify(dto.coordinates)
            : undefined,
      },
    });
  }

  /**
   * Pins a crop rectangle inside the picture and trims it to a sane precision.
   *
   * The editor sends what a pointer produced, so a corner can land a hair
   * outside the frame or carry fifteen decimal places of float noise. Both end
   * up in a delivery URL, where a stray digit is a cache miss and an
   * out-of-range value is an error from the CDN — so they are dealt with here,
   * once, rather than trusted from the client.
   */
  private normalizeCropRect(rect: CropRectDto) {
    const round = (value: number) => Math.round(value * 10000) / 10000;

    // Never the full extent: Cloudinary reads 1.0 as one pixel, not 100%.
    const width = Math.min(Math.max(rect.width, 0.01), 0.9999);
    const height = Math.min(Math.max(rect.height, 0.01), 0.9999);
    const x = Math.min(Math.max(rect.x, 0), 1 - width);
    const y = Math.min(Math.max(rect.y, 0), 1 - height);

    return {
      x: round(x),
      y: round(y),
      width: round(width),
      height: round(height),
    };
  }

  /** Drops a side that was sent empty, so `{}` is stored as no crop at all. */
  private normalizeCrop(crop: AssetCropDto): Prisma.InputJsonValue | null {
    const normalized: Record<string, ReturnType<typeof this.normalizeCropRect>> =
      {};

    if (crop.wide) normalized.wide = this.normalizeCropRect(crop.wide);
    if (crop.tall) normalized.tall = this.normalizeCropRect(crop.tall);

    return Object.keys(normalized).length > 0 ? normalized : null;
  }

  /**
   * Edit one image's presentation without re-uploading it. Only the crop and
   * the alt text: the file itself is immutable once Cloudinary has it.
   */
  async updateAsset(
    mediaId: string,
    assetId: string,
    dto: UpdateMediaAssetDto,
    userId: string,
    userRole: UserRole,
  ) {
    const media = await this.prisma.mediaContent.findUnique({
      where: { id: mediaId },
      select: { id: true, createdById: true },
    });

    if (!media) throw new NotFoundException('Media content not found');

    if (!this.allowedMediaRoles.has(userRole) && media.createdById !== userId) {
      throw new ForbiddenException('Not authorized to edit this media');
    }

    const asset = await this.prisma.mediaAsset.findUnique({
      where: { id: assetId },
      select: { id: true, mediaContentId: true },
    });

    if (!asset || asset.mediaContentId !== mediaId) {
      throw new NotFoundException('Asset not found on this media item');
    }

    const data: Prisma.MediaAssetUpdateInput = {};

    // Absent means "leave it alone"; null means "clear it". A JSON column needs
    // DbNull to reach SQL NULL — a bare null would be the JSON literal.
    if (dto.crop !== undefined) {
      const crop = dto.crop === null ? null : this.normalizeCrop(dto.crop);
      data.crop = crop ?? Prisma.DbNull;
    }

    if (dto.altText !== undefined) data.altText = dto.altText;

    if (Object.keys(data).length === 0) {
      throw new BadRequestException('Nothing to update');
    }

    return this.prisma.mediaAsset.update({
      where: { id: assetId },
      data,
    });
  }

  /**
   * Remove one image from a media item, used by the edit modal's per-photo X.
   * Deleting the whole media row was the only delete that existed, so the
   * modal's request had no route to hit at all.
   */
  async deleteAsset(
    mediaId: string,
    assetId: string,
    userId: string,
    userRole: UserRole,
  ) {
    const media = await this.prisma.mediaContent.findUnique({
      where: { id: mediaId },
      select: { id: true, createdById: true },
    });

    if (!media) throw new NotFoundException('Media content not found');

    if (!this.allowedMediaRoles.has(userRole) && media.createdById !== userId) {
      throw new ForbiddenException('Not authorized to edit this media');
    }

    const asset = await this.prisma.mediaAsset.findUnique({
      where: { id: assetId },
      select: { id: true, cdnUrl: true, mediaContentId: true },
    });

    if (!asset || asset.mediaContentId !== mediaId) {
      throw new NotFoundException('Asset not found on this media item');
    }

    // Losing the remote file must not leave the row behind, so the database
    // write is what the caller's success depends on.
    try {
      const filename = asset.cdnUrl.split('/').pop();
      const publicId = filename ? filename.split('.')[0] : null;
      if (publicId) await this.cloudinary.deleteMultiple([publicId]);
    } catch (error) {
      console.error(
        `Failed to remove Cloudinary file for asset ${assetId}`,
        error,
      );
    }

    await this.prisma.mediaAsset.delete({ where: { id: assetId } });

    return { message: 'Image removed successfully' };
  }

  // ───────────────────── Homepage images ─────────────────────

  /** The project's still photos, in gallery order: what a homepage image can come from. */
  private async homePhotos(mediaId: string): Promise<HomePhoto[]> {
    return this.prisma.mediaAsset.findMany({
      where: { mediaContentId: mediaId, type: AssetType.IMAGE_2D },
      orderBy: { order: 'asc' },
      select: { id: true, cdnUrl: true, width: true, height: true, crop: true },
    });
  }

  /** Both homepage images, resolved and checked against the requirements. */
  async homeImagesReport(mediaId: string) {
    const media = await this.prisma.mediaContent.findUnique({
      where: { id: mediaId },
      select: { id: true, homeDesktopImage: true, homeMobileImage: true },
    });
    if (!media) throw new NotFoundException('Media not found');
    const photos = await this.homePhotos(mediaId);
    return {
      ...buildHomeImagesReport(
        { desktop: media.homeDesktopImage, mobile: media.homeMobileImage },
        photos,
      ),
      // For the picker: every photo the project has.
      photos: photos.map((p) => ({
        id: p.id,
        url: p.cdnUrl,
        width: p.width,
        height: p.height,
        crop: p.crop,
      })),
    };
  }

  /**
   * The resolved homepage images of the featured items in a list, for the
   * hero. Only featured items: nothing else is shown there.
   */
  private async homeImagesFor(
    items: { id: string; isFeatured: boolean; homeDesktopImage: unknown; homeMobileImage: unknown }[],
  ) {
    const result = new Map<string, Omit<ReturnType<typeof buildHomeImagesReport>, 'requirements'>>();
    const featured = items.filter((i) => i.isFeatured);
    if (featured.length === 0) return result;
    const photos = await this.prisma.mediaAsset.findMany({
      where: {
        mediaContentId: { in: featured.map((i) => i.id) },
        type: AssetType.IMAGE_2D,
      },
      orderBy: { order: 'asc' },
      select: { id: true, mediaContentId: true, cdnUrl: true, width: true, height: true, crop: true },
    });
    for (const item of featured) {
      const own = photos.filter((p) => p.mediaContentId === item.id);
      // The hero reads `desktop.image` / `mobile.image`; the dashboard reads
      // `eligible` to flag a featured project whose images fall short.
      const { desktop, mobile, eligible } = buildHomeImagesReport(
        { desktop: item.homeDesktopImage, mobile: item.homeMobileImage },
        own,
      );
      result.set(item.id, { desktop, mobile, eligible });
    }
    return result;
  }

  /** A signature for uploading a homepage image straight to Cloudinary. */
  signHomeImageUpload() {
    return this.cloudinary.signDirectUpload({
      folder: HOME_IMAGE_FOLDER_PREFIX,
      resourceType: 'image',
      type: 'upload',
    });
  }

  /** Choose, upload or reset one device's homepage image. Returns the new report. */
  async setHomeImage(
    mediaId: string,
    device: HomeDevice,
    dto: SetHomeImageDto,
    userId: string,
    userRole: UserRole,
  ) {
    const media = await this.prisma.mediaContent.findUnique({
      where: { id: mediaId },
      select: { id: true, createdById: true, homeDesktopImage: true, homeMobileImage: true },
    });
    if (!media) throw new NotFoundException('Media not found');
    if (!this.allowedMediaRoles.has(userRole) && media.createdById !== userId) {
      throw new ForbiddenException('Not authorized to edit this media');
    }

    const given = [dto.assetId, dto.publicId, dto.reset ? true : undefined].filter(
      (v) => v !== undefined,
    );
    if (given.length !== 1) {
      throw new BadRequestException('Send one of assetId, publicId or reset');
    }

    let next: Prisma.InputJsonValue | typeof Prisma.DbNull = Prisma.DbNull;
    if (dto.assetId) {
      const asset = await this.prisma.mediaAsset.findUnique({
        where: { id: dto.assetId },
        select: { mediaContentId: true, type: true },
      });
      if (!asset || asset.mediaContentId !== mediaId || asset.type !== AssetType.IMAGE_2D) {
        throw new BadRequestException('That photo is not one of this project\'s images');
      }
      next = { assetId: dto.assetId };
    } else if (dto.publicId) {
      // Sizes come from Cloudinary, not from the browser: they decide eligibility.
      const resource = await this.cloudinary.getResource(dto.publicId, {
        resourceType: 'image',
        type: 'upload',
      });
      if (!resource?.secure_url || !resource.width || !resource.height) {
        throw new BadRequestException('The uploaded image could not be found. Please upload it again.');
      }
      next = {
        url: resource.secure_url,
        publicId: dto.publicId,
        width: resource.width,
        height: resource.height,
      };
    }

    const column = device === 'desktop' ? 'homeDesktopImage' : 'homeMobileImage';
    const previous = parseStoredHomeImage(media[column]);
    await this.prisma.mediaContent.update({
      where: { id: mediaId },
      data: { [column]: next },
    });

    // A home-page-only upload that has just been replaced is no longer used.
    if (previous && 'publicId' in previous && previous.publicId !== dto.publicId) {
      try {
        await this.cloudinary.deleteMultiple([previous.publicId]);
      } catch (error) {
        console.error(`Failed to remove replaced home image ${previous.publicId}`, error);
      }
    }

    return this.homeImagesReport(mediaId);
  }

  async delete(id: string, userId: string, userRole: UserRole) {
    const media = await this.prisma.mediaContent.findUnique({
      where: { id },
      include: { assets: { select: { cdnUrl: true } } },
    });

    if (!media) throw new NotFoundException();

    if (
      !this.allowedMediaRoles.has(userRole) &&
      media.createdById !== userId
    ) {
      throw new ForbiddenException('Not authorized to delete');
    }

    // Delete Cloudinary files
    const publicIds = media.assets
      .map((asset) => {
        const parts = asset.cdnUrl.split('/');
        const filename = parts[parts.length - 1];
        return filename.split('.')[0];
      })
      .filter(Boolean);

    // Images uploaded only for the home page are not assets; they go too.
    for (const stored of [media.homeDesktopImage, media.homeMobileImage]) {
      const home = parseStoredHomeImage(stored);
      if (home && 'publicId' in home) publicIds.push(home.publicId);
    }

    if (publicIds.length > 0) {
      await this.cloudinary.deleteMultiple(publicIds);
    }

    await this.prisma.mediaContent.delete({ where: { id } });

    return {
      message: 'Media content and associated assets deleted successfully',
    };
  }

  // async findAll(
  //   query: {
  //     type?: MediaContentType;
  //     status?: MediaStatus;
  //     featured?: boolean;
  //     country?: string;
  //     category?: ProjectCategory;
  //     page?: number;
  //     limit?: number;
  //   },
  //   currentUser?: { id: string } // optional authenticated user
  // ) {
  //   const page = query.page ?? 1;
  //   const limit = Math.min(query.limit ?? 12, 50); // prevent abuse
  //   const skip = (page - 1) * limit;

  //   const where: any = {};

  //   // Default: only published content
  //   where.status = query.status ?? MediaStatus.PUBLISHED;

  //   if (query.type) where.contentType = query.type;
  //   if (query.featured) where.isFeatured = true;
  //   if (query.country) {
  //     where.country = { contains: query.country, mode: 'insensitive' };
  //   }
  //   if (query.category) where.category = query.category;

  //   // Fetch items + total count in parallel
  //   const [items, total] = await Promise.all([
  //     this.prisma.mediaContent.findMany({
  //       where,
  //       include: {
  //         assets: {
  //           orderBy: { order: 'asc' },
  //           take: 6,
  //           select: {
  //             id: true,
  //             type: true,
  //             cdnUrl: true,
  //             width: true,
  //             height: true,
  //           },
  //         },
  //         tags: {
  //           include: {
  //             tag: {
  //               select: { name: true, slug: true },
  //             },
  //           },
  //         },
  //       },
  //       skip,
  //       take: limit,
  //       orderBy: [
  //         query.featured ? { featuredOrder: 'asc' } : {},
  //         { publishedAt: 'desc' },
  //         { createdAt: 'desc' },
  //       ],
  //     }),

  //     this.prisma.mediaContent.count({ where }),
  //   ]);

  //   // Get user's liked media ids (if authenticated)
  //   let userLikesSet: Set<string> = new Set();
  //   if (currentUser?.id) {
  //     const liked = await this.prisma.mediaLike.findMany({
  //       where: { userId: currentUser.id },
  //       select: { mediaContentId: true },
  //     });
  //     userLikesSet = new Set(liked.map((l) => l.mediaContentId));
  //   }

  //   // Map response with safe defaults
  //   const responseData = items.map((item) => ({
  //     ...item,
  //     likeCount: item.likeCount ?? 0,
  //     commentCount: item.commentCount ?? 0,
  //     userHasLiked: currentUser ? userLikesSet.has(item.id) : false,
  //   }));

  //   return {
  //     status: 'success',
  //     data: responseData,
  //     pagination: {
  //       total,
  //       page,
  //       limit,
  //       pages: Math.ceil(total / limit),
  //     },
  //   };
  // }

  // async findAll(
  //   query: {
  //     type?: MediaContentType;
  //     status?: MediaStatus;
  //     featured?: boolean;
  //     country?: string;
  //     category?: ProjectCategory;
  //     page?: number;
  //     limit?: number;
  //   },
  //   currentUser?: { id: string } // you can later add role if needed
  // ) {
  //   const page = Math.max(1, query.page ?? 1);
  //   const limit = Math.min(Math.max(1, query.limit ?? 12), 50);
  //   const skip = (page - 1) * limit;

  //   const where: any = {};

  //   // ────────────────────────────────
  //   // STATUS FILTERING – YOUR NEW REQUIREMENT
  //   // ────────────────────────────────
  //   if (query.status !== undefined) {
  //     // If user explicitly sends ?status=XXX → use exactly that value
  //     where.status = query.status;
  //   }

  //   // Other filters (unchanged)
  //   if (query.type) where.contentType = query.type;
  //   if (query.featured !== undefined) where.isFeatured = query.featured;
  //   if (query.country) {
  //     where.country = { contains: query.country, mode: 'insensitive' };
  //   }
  //   if (query.category) where.category = query.category;

  //   // ────────────────────────────────
  //   // Queries in parallel
  //   // ────────────────────────────────
  //   const [items, total] = await Promise.all([
  //     this.prisma.mediaContent.findMany({
  //       where,
  //       include: {
  //         assets: {
  //           orderBy: { order: 'asc' },
  //           take: 6,
  //           select: { id: true, type: true, cdnUrl: true, width: true, height: true },
  //         },
  //         tags: {
  //           include: { tag: { select: { name: true, slug: true } } },
  //         },
  //       },
  //       skip,
  //       take: limit,
  //       orderBy: [
  //         query.featured ? { featuredOrder: 'asc' } : {},
  //         { publishedAt: 'desc' },
  //         { createdAt: 'desc' },
  //       ],
  //     }),
  //     this.prisma.mediaContent.count({ where }),
  //   ]);

  //   // Likes logic (unchanged)
  //   const userLikesSet = new Set<string>();
  //   if (currentUser?.id) {
  //     const likes = await this.prisma.mediaLike.findMany({
  //       where: { userId: currentUser.id },
  //       select: { mediaContentId: true },
  //     });
  //     likes.forEach(l => userLikesSet.add(l.mediaContentId));
  //   }

  //   const data = items.map(item => ({
  //     ...item,
  //     likeCount: item.likeCount ?? 0,
  //     commentCount: item.commentCount ?? 0,
  //     userHasLiked: currentUser?.id ? userLikesSet.has(item.id) : false,
  //   }));

  //   return {
  //     status: 'success',
  //     data,
  //     pagination: {
  //       total,
  //       page,
  //       limit,
  //       pages: total > 0 ? Math.ceil(total / limit) : 0,
  //     },
  //   };
  // }
  async findAll(
    query: {
      type?: MediaContentType;
      status?: MediaStatus;
      featured?: boolean;
      country?: string;
      category?: ProjectCategory;
      page?: number;
      limit?: number;
    },
    currentUser?: { id: string },
  ) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(Math.max(1, query.limit ?? 12), 50);
    const skip = (page - 1) * limit;

    const where: any = {};

    if (query.status !== undefined) {
      where.status = query.status;
    } else {
      where.status = MediaStatus.PUBLISHED;
    }

    if (query.type) where.contentType = query.type;
    if (query.featured !== undefined) where.isFeatured = query.featured;
    if (query.country) {
      where.country = { contains: query.country, mode: 'insensitive' };
    }
    if (query.category) where.category = query.category;

    const [items, total] = await Promise.all([
      this.prisma.mediaContent.findMany({
        where,
        include: {
          assets: {
            orderBy: { order: 'asc' },
            take: 6,
            select: {
              id: true,
              type: true,
              cdnUrl: true,
              width: true,
              height: true,
              crop: true,
            },
          },
        },
        skip,
        take: limit,
        orderBy: [
          query.featured ? { featuredOrder: 'asc' } : {},
          { publishedAt: 'desc' },
          { createdAt: 'desc' },
        ],
      }),
      this.prisma.mediaContent.count({ where }),
    ]);

    const userLikesSet = new Set<string>();
    if (currentUser?.id) {
      const likes = await this.prisma.mediaLike.findMany({
        where: { userId: currentUser.id },
        select: { mediaContentId: true },
      });
      likes.forEach((l) => userLikesSet.add(l.mediaContentId));
    }

    const homeImages = await this.homeImagesFor(items);
    const data = items.map((item) => ({
      ...item,
      homeImages: homeImages.get(item.id) ?? null,
      likeCount: item.likeCount ?? 0,
      commentCount: item.commentCount ?? 0,
      userHasLiked: currentUser?.id ? userLikesSet.has(item.id) : false,
    }));

    return {
      status: 'success',
      data,
      pagination: {
        total,
        page,
        limit,
        pages: total > 0 ? Math.ceil(total / limit) : 0,
      },
    };
  }

  // In MediaService - findBySlug
  async findBySlug(slugOrId: string, incrementView = true, currentUserId?: string, userRole?: UserRole) {
    // Try to find by slug or ID
    const item = await this.prisma.mediaContent.findFirst({
      where: {
        OR: [
          { slug: slugOrId },
          { id: slugOrId }
        ]
      },
      include: {
        assets: { orderBy: { order: 'asc' } },
        createdBy: { select: { id: true, name: true, avatar: true } },
      },
    });

    if (!item) throw new NotFoundException('Content not found');

    // Check if user is allowed to see the draft
    const isPrivilegedRole = userRole && this.allowedMediaRoles.has(userRole);
    const isOwner = currentUserId && item.createdById === currentUserId;

    if (item.status !== MediaStatus.PUBLISHED && !isPrivilegedRole && !isOwner) {
      throw new BadRequestException('Content is not published');
    }

    if (incrementView) {
      await this.prisma.mediaContent.update({
        where: { id: item.id },
        data: { viewCount: { increment: 1 } },
      });
    }

    // Enrich with user interaction data
    const [likeCount, commentCount, userHasLiked] = await Promise.all([
      Promise.resolve(item.likeCount ?? 0),
      Promise.resolve(item.commentCount ?? 0),
      currentUserId
        ? this.prisma.mediaLike.count({
          where: { userId: currentUserId, mediaContentId: item.id },
        })
        : Promise.resolve(0),
    ]);

    return {
      ...item,
      likeCount,
      commentCount,
      userHasLiked: !!userHasLiked,
    };
  }

  async getFeatured(limit = 6) {
    return this.prisma.mediaContent.findMany({
      where: {
        isFeatured: true,
        status: MediaStatus.PUBLISHED,
      },
      orderBy: { featuredOrder: 'asc' },
      take: limit,
      include: {
        assets: { take: 3 },
      },
    });
  }

  private determineAssetType(mimeType: string): AssetType {
    if (mimeType.startsWith('image/')) return AssetType.IMAGE_2D;
    if (mimeType.startsWith('video/')) return AssetType.VIDEO;
    if (mimeType.includes('pdf')) return AssetType.DOCUMENT_1D;
    return AssetType.IMAGE_2D; // fallback
  }

  //================comment and like =================

  async toggleMediaLike(mediaId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const media = await tx.mediaContent.findUnique({
        where: { id: mediaId },
        select: { id: true, status: true },
      });

      if (!media) throw new NotFoundException('Media not found');
      if (media.status !== MediaStatus.PUBLISHED) {
        throw new BadRequestException(
          'Cannot interact with unpublished content',
        );
      }

      const existingLike = await tx.mediaLike.findUnique({
        where: {
          userId_mediaContentId: { userId, mediaContentId: mediaId },
        },
      });

      if (existingLike) {
        // Unlike
        await tx.mediaLike.delete({ where: { id: existingLike.id } });

        await tx.mediaContent.update({
          where: { id: mediaId },
          data: { likeCount: { decrement: 1 } },
        });

        return { liked: false };
      }

      // Like
      await tx.mediaLike.create({
        data: { userId, mediaContentId: mediaId },
      });

      await tx.mediaContent.update({
        where: { id: mediaId },
        data: { likeCount: { increment: 1 } },
      });

      return { liked: true };
    });
  }

  async getMediaLikesInfo(mediaId: string, userId?: string) {
    const [likeCount, userLiked] = await Promise.all([
      this.prisma.mediaContent
        .findUnique({ where: { id: mediaId }, select: { likeCount: true } })
        .then((r) => r?.likeCount ?? 0),

      userId
        ? this.prisma.mediaLike.count({
          where: { userId, mediaContentId: mediaId },
        })
        : 0,
    ]);

    return {
      likeCount,
      userHasLiked: !!userLiked,
    };
  }

  //=========================extras

  async findAllPublic(
    query: {
      type?: MediaContentType;
      featured?: boolean;
      country?: string;
      category?: ProjectCategory;
      page?: number;
      limit?: number;
    },
    userId?: string,
  ) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(Math.max(1, query.limit ?? 12), 50);
    const skip = (page - 1) * limit;

    const where: any = {
      status: MediaStatus.PUBLISHED,
    };

    if (query.type) where.contentType = query.type;
    if (query.featured !== undefined) where.isFeatured = query.featured;
    if (query.country)
      where.country = { contains: query.country, mode: 'insensitive' };
    if (query.category) where.category = query.category;

    return this.executeFindMany(where, skip, limit, userId);
  }

  // Admin/moderator version - any status
  async findAllAnyStatus(
    query: {
      type?: MediaContentType;
      status?: MediaStatus;
      featured?: boolean;
      country?: string;
      category?: ProjectCategory;
      page?: number;
      limit?: number;
    },
    userId: string, // required for like info
  ) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(Math.max(1, query.limit ?? 20), 100);
    const skip = (page - 1) * limit;

    const where: any = {};

    // Status is now fully respected - can be any value or multiple
    if (query.status) {
      where.status = query.status;
    }
    // You can also support multiple statuses if you want:
    // if (query.status) where.status = { in: Array.isArray(query.status) ? query.status : [query.status] };

    if (query.type) where.contentType = query.type;
    if (query.featured !== undefined) where.isFeatured = query.featured;
    if (query.country)
      where.country = { contains: query.country, mode: 'insensitive' };
    if (query.category) where.category = query.category;

    return this.executeFindMany(where, skip, limit, userId);
  }

  // Common logic extraction
  private async executeFindMany(
    where: any,
    skip: number,
    limit: number,
    userId?: string,
  ) {
    const [items, total] = await Promise.all([
      this.prisma.mediaContent.findMany({
        where,
        include: {
          assets: {
            orderBy: { order: 'asc' },
            take: 6,
            select: {
              id: true,
              type: true,
              cdnUrl: true,
              width: true,
              height: true,
              crop: true,
            },
          },
        },
        skip,
        take: limit,
        orderBy: [{ publishedAt: 'desc' }, { createdAt: 'desc' }],
      }),
      this.prisma.mediaContent.count({ where }),
    ]);

    let userLikes = new Set<string>();
    if (userId) {
      const likes = await this.prisma.mediaLike.findMany({
        where: { userId },
        select: { mediaContentId: true },
      });
      userLikes = new Set(likes.map((l) => l.mediaContentId));
    }

    const homeImages = await this.homeImagesFor(items);
    const data = items.map((item) => ({
      ...item,
      homeImages: homeImages.get(item.id) ?? null,
      likeCount: item.likeCount ?? 0,
      commentCount: item.commentCount ?? 0,
      userHasLiked: userId ? userLikes.has(item.id) : false,
    }));

    return {
      data,
      pagination: {
        total,
        page: Math.floor(skip / limit) + 1,
        limit,
        pages: Math.ceil(total / limit),
      },
    };
  }
  //====================extra

  // ───────────────────── Comments ─────────────────────

  async createMediaComment(
    mediaId: string,
    userId: string,
    dto: CreateMediaCommentDto,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const media = await tx.mediaContent.findUnique({
        where: { id: mediaId },
        select: { id: true, status: true, createdById: true },
      });

      if (!media) throw new NotFoundException('Media not found');

      // Allow owner or admins to comment on drafts
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { role: true },
      });
      const isPrivileged = user ? this.allowedMediaRoles.has(user.role) : false;

      if (media.status !== MediaStatus.PUBLISHED && !isPrivileged && media.createdById !== userId) {
        throw new BadRequestException('Cannot comment on unpublished content');
      }

      // Validate parent if exists
      if (dto.parentId) {
        const parent = await tx.mediaComment.findUnique({
          where: { id: dto.parentId },
          select: { mediaContentId: true },
        });

        if (!parent || parent.mediaContentId !== mediaId) {
          throw new BadRequestException('Invalid parent comment');
        }
      }

      const comment = await tx.mediaComment.create({
        data: {
          content: dto.content.trim(),
          userId,
          mediaContentId: mediaId,
          parentId: dto.parentId || null,
        },
        include: {
          user: {
            select: { id: true, name: true, avatar: true },
          },
        },
      });

      await tx.mediaContent.update({
        where: { id: mediaId },
        data: { commentCount: { increment: 1 } },
      });

      return comment;
    });
  }

  // async getMediaComments(
  //   mediaId: string,
  //   params: { page: number; limit: number; sort: 'newest' | 'oldest' },
  // ) {
  //   const { page = 1, limit = 20, sort = 'newest' } = params;

  //   const orderBy: { createdAt: 'asc' | 'desc' } = {
  //     createdAt: sort === 'oldest' ? 'asc' : 'desc',
  //   };

  //   const [comments, total] = await Promise.all([
  //     this.prisma.mediaComment.findMany({
  //       where: {
  //         mediaContentId: mediaId,
  //         parentId: null, // top level only
  //       },
  //       include: {
  //         user: {
  //           select: { id: true, name: true, avatar: true },
  //         },
  //         replies: {
  //           include: {
  //             user: { select: { id: true, name: true, avatar: true } },
  //           },
  //           orderBy: { createdAt: 'asc' },
  //         },
  //       },
  //       orderBy,
  //       skip: (page - 1) * limit,
  //       take: limit,
  //     }),

  //     this.prisma.mediaComment.count({
  //       where: { mediaContentId: mediaId, parentId: null },
  //     }),
  //   ]);

  //   return {
  //     data: comments,
  //     pagination: {
  //       total,
  //       page,
  //       limit,
  //       pages: Math.ceil(total / limit),
  //     },
  //   };
  // }

  async getMediaComments(
    mediaId: string,
    params: { page: number; limit: number; sort: 'newest' | 'oldest' },
    currentUserId?: string,
  ) {
    const { page = 1, limit = 20, sort = 'newest' } = params;
    const orderBy: { createdAt: 'asc' | 'desc' } = {
      createdAt: sort === 'oldest' ? 'asc' : 'desc',
    };

    const [comments, total] = await Promise.all([
      this.prisma.mediaComment.findMany({
        where: {
          mediaContentId: mediaId,
          parentId: null,
        },
        include: {
          user: { select: { id: true, name: true, avatar: true } },
          replies: {
            include: {
              user: { select: { id: true, name: true, avatar: true } },
            },
            orderBy: { createdAt: 'asc' },
          },
          _count: {
            select: { likes: true },
          },
        },
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }) as Promise<
        Array<
          Awaited<ReturnType<typeof this.prisma.mediaComment.findFirst>> & {
            _count: { likes: number };
            replies: Array<
              Awaited<ReturnType<typeof this.prisma.mediaComment.findFirst>> & {
                _count?: { likes: number };
              }
            >;
          }
        >
      >,

      this.prisma.mediaComment.count({
        where: { mediaContentId: mediaId, parentId: null },
      }),
    ]);

    // Now TypeScript knows _count exists
    let userLikedCommentIds = new Set<string>();
    if (currentUserId) {
      const liked = await this.prisma.mediaCommentLike.findMany({
        where: {
          userId: currentUserId,
          commentId: {
            in: comments.flatMap((c) => [c.id, ...c.replies.map((r) => r.id)]),
          },
        },
        select: { commentId: true },
      });
      userLikedCommentIds = new Set(liked.map((l) => l.commentId));
    }

    const enrichedComments = comments.map((comment) => ({
      ...comment,
      likeCount: comment._count.likes,
      userHasLiked: userLikedCommentIds.has(comment.id),
      replies: comment.replies.map((reply) => ({
        ...reply,
        likeCount: reply._count?.likes ?? 0,
        userHasLiked: userLikedCommentIds.has(reply.id),
      })),
    }));

    return {
      data: enrichedComments,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      },
    };
  }

  async toggleCommentLike(commentId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.mediaCommentLike.findUnique({
        where: {
          userId_commentId: { userId, commentId },
        },
      });

      if (existing) {
        await tx.mediaCommentLike.delete({ where: { id: existing.id } });
        await tx.mediaComment.update({
          where: { id: commentId },
          data: { likeCount: { decrement: 1 } },
        });
        return { liked: false };
      }

      await tx.mediaCommentLike.create({
        data: { userId, commentId },
      });

      await tx.mediaComment.update({
        where: { id: commentId },
        data: { likeCount: { increment: 1 } },
      });

      return { liked: true };
    });
  }

  // async deleteMediaComment(
  //   mediaId: string,
  //   commentId: string,
  //   userId: string,
  //   userRole: UserRole,
  //   isAdminForce: boolean = false
  // ) {
  //   return this.prisma.$transaction(async (tx) => {
  //     // 1. Find comment
  //     const comment = await tx.mediaComment.findUnique({
  //       where: { id: commentId },
  //       select: {
  //         id: true,
  //         userId: true,
  //         mediaContentId: true,
  //         parentId: true,
  //       },
  //     });

  //     if (!comment) {
  //       throw new NotFoundException('Comment not found');
  //     }

  //     if (comment.mediaContentId !== mediaId) {
  //       throw new BadRequestException('Comment does not belong to this media content');
  //     }

  //     // 2. Authorization
  //     const isOwner = comment.userId === userId;
  //     const isPrivileged = new Set([
  //       UserRole.SUPER_ADMIN,
  //       UserRole.ADMIN,
  //       UserRole.MEDIA_MANAGER,
  //     ]).has(userRole);

  //     if (!isAdminForce && !isOwner && !isPrivileged) {
  //       throw new ForbiddenException('You are not authorized to delete this comment');
  //     }

  //     // 3. Find comments to delete (original + direct replies)
  //     const commentsToDelete = await tx.mediaComment.findMany({
  //       where: {
  //         OR: [{ id: commentId }, { parentId: commentId }],
  //       },
  //       select: { id: true },
  //     });

  //     const deleteCount = commentsToDelete.length;

  //     // 4. Delete associated likes first
  //     await tx.mediaCommentLike.deleteMany({
  //       where: {
  //         commentId: { in: commentsToDelete.map((c) => c.id) },
  //       },
  //     });

  //     // 5. Delete comments
  //     await tx.mediaComment.deleteMany({
  //       where: {
  //         OR: [{ id: commentId }, { parentId: commentId }],
  //       },
  //     });

  //     // 6. Update counter (safe decrement)
  //     await tx.mediaContent.update({
  //       where: { id: mediaId },
  //       data: {
  //         commentCount: {
  //           decrement: deleteCount,
  //         },
  //       },
  //     });

  //     // Note: No need for extra gte check — deleteCount is always >= 1 here

  //     return {
  //       success: true,
  //       message: `Comment${deleteCount > 1 ? ' and its replies' : ''} deleted successfully`,
  //       deletedCount: deleteCount,
  //     };
  //   });
  // }
}
