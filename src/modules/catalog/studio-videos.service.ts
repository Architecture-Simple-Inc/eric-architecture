import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  StudioVideo,
  StudioVideoSource,
  StudioVideoStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { CloudinaryStrategy } from 'src/upload/strategies/cloudinary.strategy';
import {
  CreateStudioVideoDto,
  StudioVideoQueryDto,
  UpdateStudioVideoDto,
} from './dto/studio-video.dto';
import { CATALOG_FOLDERS } from './catalog.constants';

@Injectable()
export class StudioVideosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryStrategy,
  ) {}

  async listPublic(query: StudioVideoQueryDto) {
    const videos = await this.prisma.studioVideo.findMany({
      where: { ...this.filters(query), status: StudioVideoStatus.PUBLISHED },
      orderBy: this.orderBy(query.sort),
      select: {
        id: true,
        title: true,
        description: true,
        category: true,
        source: true,
        videoUrl: true,
        duration: true,
        thumbnailUrl: true,
        uploadDate: true,
        displayOrder: true,
      },
    });
    return videos;
  }

  async listAdmin(query: StudioVideoQueryDto) {
    return this.prisma.studioVideo.findMany({
      where: {
        ...this.filters(query),
        ...(query.status ? { status: query.status } : {}),
      },
      orderBy: this.orderBy(query.sort),
    });
  }

  async create(dto: CreateStudioVideoDto, userId: string) {
    const media = await this.resolveSource(dto.source, dto);
    const status = dto.status ?? StudioVideoStatus.DRAFT;

    // New videos go to the end of the running order unless told otherwise.
    const last = await this.prisma.studioVideo.aggregate({
      _max: { displayOrder: true },
    });

    return this.prisma.studioVideo.create({
      data: {
        title: dto.title.trim(),
        description: dto.description?.trim() || null,
        category: dto.category,
        status,
        ...media,
        displayOrder: dto.displayOrder ?? (last._max.displayOrder ?? -1) + 1,
        uploadDate: dto.uploadDate ? new Date(dto.uploadDate) : new Date(),
        publishedAt: status === StudioVideoStatus.PUBLISHED ? new Date() : null,
        createdById: userId,
      },
    });
  }

  async update(id: string, dto: UpdateStudioVideoDto) {
    const existing = await this.find(id);

    let media: Partial<StudioVideo> = {};
    // A custom thumbnail outlives a change of video; only the automatic one
    // follows the new source.
    const keepThumbnail = Boolean(existing.thumbnailPublicId);
    const sourceChanged =
      dto.source !== undefined && dto.source !== existing.source;
    const newUpload =
      dto.videoPublicId !== undefined &&
      dto.videoPublicId !== existing.videoPublicId;
    const newLink =
      dto.externalUrl !== undefined && dto.externalUrl !== existing.videoUrl;

    if (sourceChanged || newUpload || newLink) {
      const source = dto.source ?? existing.source;
      const { thumbnailUrl, ...resolved } = await this.resolveSource(
        source,
        dto,
      );
      media = keepThumbnail ? resolved : { ...resolved, thumbnailUrl };
    }

    const status = dto.status ?? existing.status;
    const updated = await this.prisma.studioVideo.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() || null }
          : {}),
        ...(dto.category !== undefined ? { category: dto.category } : {}),
        ...(dto.displayOrder !== undefined
          ? { displayOrder: dto.displayOrder }
          : {}),
        ...(dto.uploadDate !== undefined
          ? { uploadDate: new Date(dto.uploadDate) }
          : {}),
        ...media,
        status,
        publishedAt:
          status === StudioVideoStatus.PUBLISHED
            ? (existing.publishedAt ?? new Date())
            : null,
      },
    });

    // The replaced upload is no longer referenced by anything.
    if (
      existing.videoPublicId &&
      existing.videoPublicId !== updated.videoPublicId
    ) {
      await this.cloudinary.destroy(existing.videoPublicId, {
        resourceType: 'video',
        type: 'upload',
      });
    }
    return updated;
  }

  async remove(id: string) {
    const existing = await this.find(id);
    await this.prisma.studioVideo.delete({ where: { id } });
    if (existing.videoPublicId) {
      await this.cloudinary.destroy(existing.videoPublicId, {
        resourceType: 'video',
        type: 'upload',
      });
    }
    if (existing.thumbnailPublicId) {
      await this.cloudinary.delete(existing.thumbnailPublicId);
    }
    return { id };
  }

  async setThumbnail(id: string, file: Express.Multer.File) {
    const existing = await this.find(id);
    const uploaded = await this.cloudinary.upload(
      file,
      CATALOG_FOLDERS.studioThumbnails,
    );
    const updated = await this.prisma.studioVideo.update({
      where: { id },
      data: { thumbnailUrl: uploaded.url, thumbnailPublicId: uploaded.publicId },
    });
    if (existing.thumbnailPublicId) {
      await this.cloudinary.delete(existing.thumbnailPublicId);
    }
    return updated;
  }

  /** Drop the custom thumbnail and fall back to the automatic one. */
  async clearThumbnail(id: string) {
    const existing = await this.find(id);
    const updated = await this.prisma.studioVideo.update({
      where: { id },
      data: {
        thumbnailPublicId: null,
        thumbnailUrl: existing.videoPublicId
          ? this.cloudinary.videoPosterUrl(existing.videoPublicId)
          : null,
      },
    });
    if (existing.thumbnailPublicId) {
      await this.cloudinary.delete(existing.thumbnailPublicId);
    }
    return updated;
  }

  /** Set the running order to exactly the order of `ids`. */
  async reorder(ids: string[]) {
    const count = await this.prisma.studioVideo.count({
      where: { id: { in: ids } },
    });
    if (count !== ids.length || new Set(ids).size !== ids.length) {
      throw new BadRequestException('Unknown or repeated video in the new order.');
    }
    await this.prisma.$transaction(
      ids.map((id, displayOrder) =>
        this.prisma.studioVideo.update({ where: { id }, data: { displayOrder } }),
      ),
    );
    return this.listAdmin({ sort: 'order' });
  }

  // ───────────────────────────────────────────── Helpers

  private async find(id: string) {
    const video = await this.prisma.studioVideo.findUnique({ where: { id } });
    if (!video) throw new NotFoundException('Video not found');
    return video;
  }

  /**
   * Turn the form's source fields into what is stored. An upload is looked up
   * in Cloudinary first: it must exist, be a video and sit in the studio
   * folder, and its duration comes from there rather than from the browser.
   */
  private async resolveSource(
    source: StudioVideoSource,
    dto: { videoPublicId?: string; externalUrl?: string },
  ): Promise<
    Pick<
      Prisma.StudioVideoUncheckedCreateInput,
      'source' | 'videoUrl' | 'videoPublicId' | 'duration'
    > & { thumbnailUrl: string | null }
  > {
    if (source === StudioVideoSource.LINK) {
      if (!dto.externalUrl) {
        throw new BadRequestException('A video link is required.');
      }
      return {
        source,
        videoUrl: dto.externalUrl.trim(),
        videoPublicId: null,
        duration: null,
        // Link thumbnails (e.g. YouTube's) are worked out by the site.
        thumbnailUrl: null,
      };
    }

    if (!dto.videoPublicId) {
      throw new BadRequestException('Upload a video file first.');
    }
    if (!dto.videoPublicId.startsWith(`${CATALOG_FOLDERS.studioVideos}/`)) {
      throw new BadRequestException('Video was not uploaded to the studio folder.');
    }
    const resource = await this.cloudinary.getResource(dto.videoPublicId, {
      resourceType: 'video',
      type: 'upload',
    });
    if (!resource) {
      throw new BadRequestException(
        'The uploaded video could not be found. Please upload it again.',
      );
    }
    return {
      source,
      videoUrl: resource.secure_url,
      videoPublicId: dto.videoPublicId,
      duration:
        typeof resource.duration === 'number'
          ? Math.round(resource.duration)
          : null,
      thumbnailUrl: this.cloudinary.videoPosterUrl(dto.videoPublicId),
    };
  }

  private filters(query: StudioVideoQueryDto): Prisma.StudioVideoWhereInput {
    return {
      ...(query.category ? { category: query.category } : {}),
      ...(query.search
        ? { title: { contains: query.search.trim(), mode: 'insensitive' } }
        : {}),
    };
  }

  private orderBy(
    sort?: StudioVideoQueryDto['sort'],
  ): Prisma.StudioVideoOrderByWithRelationInput[] {
    switch (sort) {
      case 'newest':
        return [{ uploadDate: 'desc' }];
      case 'oldest':
        return [{ uploadDate: 'asc' }];
      case 'name-asc':
        return [{ title: 'asc' }];
      case 'name-desc':
        return [{ title: 'desc' }];
      case 'order':
      default:
        return [{ displayOrder: 'asc' }, { uploadDate: 'desc' }];
    }
  }
}
