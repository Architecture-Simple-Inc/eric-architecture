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
  FeatureStudioVideoDto,
  StudioVideoQueryDto,
  UpdateStudioVideoDto,
} from './dto/studio-video.dto';

/** The YouTube id in a watch, short, embed or youtu.be link. */
function youtubeId(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\.|^m\./, '');
    if (host === 'youtu.be') return u.pathname.slice(1).split('/')[0] || null;
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      return (
        u.searchParams.get('v') ||
        u.pathname.match(/^\/(?:embed|shorts|live)\/([^/?]+)/)?.[1] ||
        null
      );
    }
  } catch {
    /* not a URL */
  }
  return null;
}

/**
 * The pictures a linked video offers for the home page: its own thumbnail,
 * and for YouTube the frames YouTube makes (the cover and three taken a
 * quarter, half and three quarters of the way through). A linked video's
 * player is another site's, so no other frame can be taken from it.
 */
export function linkFrameOptions(video: {
  videoUrl: string;
  thumbnailUrl: string | null;
}): string[] {
  const options: string[] = [];
  if (video.thumbnailUrl) options.push(video.thumbnailUrl);
  const id = youtubeId(video.videoUrl);
  if (id) {
    for (const name of ['maxresdefault', 'hqdefault', 'hq1', 'hq2', 'hq3']) {
      options.push(`https://img.youtube.com/vi/${id}/${name}.jpg`);
    }
  }
  return options;
}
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
    // A new video, or one taken off the site, leaves the home page: the
    // frame chosen belonged to the old video.
    const leavesHome =
      existing.homeFeaturedAt !== null &&
      (Object.keys(media).length > 0 || status !== StudioVideoStatus.PUBLISHED);
    const updated = await this.prisma.studioVideo.update({
      where: { id },
      data: {
        ...(leavesHome
          ? { homeFeaturedAt: null, homeFrameUrl: null, homeFrameTime: null }
          : {}),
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

  // ───────────────────────────────────────────── Home page

  /**
   * The video on the home page, if one is there and still published. The
   * hero shows its frame and links through to it on From the Studio.
   */
  async homeFeature() {
    return this.prisma.studioVideo.findFirst({
      where: {
        homeFeaturedAt: { not: null },
        status: StudioVideoStatus.PUBLISHED,
      },
      orderBy: { homeFeaturedAt: 'desc' },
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
        homeFrameUrl: true,
        homeFeaturedAt: true,
      },
    });
  }

  /**
   * Puts a video on the home page with the frame chosen for it, taking the
   * place of any video there before. The frame is worked out here — from
   * the second given, for an upload, or checked against what a linked video
   * offers — so the hero can only ever show a picture of this video.
   */
  async featureOnHome(id: string, dto: FeatureStudioVideoDto) {
    const video = await this.find(id);
    if (video.status !== StudioVideoStatus.PUBLISHED) {
      throw new BadRequestException(
        'Publish the video before putting it on the home page.',
      );
    }

    let homeFrameUrl: string;
    let homeFrameTime: number | null = null;
    if (video.source === StudioVideoSource.UPLOAD && video.videoPublicId) {
      if (dto.frameTime === undefined) {
        throw new BadRequestException('Choose the frame to show.');
      }
      const end = video.duration ?? Infinity;
      homeFrameTime = Math.min(Math.max(dto.frameTime, 0), Math.max(end - 0.1, 0));
      homeFrameUrl = this.cloudinary.videoFrameUrl(video.videoPublicId, homeFrameTime);
    } else {
      const options = linkFrameOptions(video);
      if (!options.length) {
        throw new BadRequestException(
          "This video's link offers no picture to use. Add a thumbnail to it in the Studio list first.",
        );
      }
      if (!dto.frameUrl || !options.includes(dto.frameUrl)) {
        throw new BadRequestException('Choose one of the pictures shown.');
      }
      homeFrameUrl = dto.frameUrl;
    }

    const [, updated] = await this.prisma.$transaction([
      this.prisma.studioVideo.updateMany({
        where: { homeFeaturedAt: { not: null }, id: { not: id } },
        data: { homeFeaturedAt: null, homeFrameUrl: null, homeFrameTime: null },
      }),
      this.prisma.studioVideo.update({
        where: { id },
        data: { homeFeaturedAt: new Date(), homeFrameUrl, homeFrameTime },
      }),
    ]);
    return updated;
  }

  async removeFromHome(id: string) {
    await this.find(id);
    return this.prisma.studioVideo.update({
      where: { id },
      data: { homeFeaturedAt: null, homeFrameUrl: null, homeFrameTime: null },
    });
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
