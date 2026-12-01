/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment -- the database and Cloudinary are faked with untyped jest mocks */
import { BadRequestException } from '@nestjs/common';
import { StudioVideoSource, StudioVideoStatus } from '@prisma/client';
import { StudioVideosService, linkFrameOptions } from './studio-videos.service';

const upload = {
  id: 'v-up',
  status: StudioVideoStatus.PUBLISHED,
  source: StudioVideoSource.UPLOAD,
  videoPublicId: 'catalog/studio-videos/abc',
  videoUrl:
    'https://res.cloudinary.com/demo/video/upload/v1/catalog/studio-videos/abc.mp4',
  thumbnailUrl: null,
  duration: 60,
};
const youtube = {
  id: 'v-yt',
  status: StudioVideoStatus.PUBLISHED,
  source: StudioVideoSource.LINK,
  videoPublicId: null,
  videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  thumbnailUrl: null,
  duration: null,
};
const draft = { ...upload, id: 'v-draft', status: StudioVideoStatus.DRAFT };
const videos: Record<string, object> = {
  [upload.id]: upload,
  [youtube.id]: youtube,
  [draft.id]: draft,
};

const update = jest.fn(({ data }: { data: object }) => Promise.resolve(data));
const prisma = {
  studioVideo: {
    findUnique: jest.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(videos[where.id] ?? null),
    ),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    update,
  },
  $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
};
const cloudinary = {
  videoFrameUrl: (id: string, s: number) => `frame:${id}@${s.toFixed(2)}`,
};
const service = new StudioVideosService(prisma as any, cloudinary as any);

describe('studio video on the home page', () => {
  it('takes an upload frame from the second chosen, kept inside the video', async () => {
    await service.featureOnHome(upload.id, { frameTime: 12.5 });
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          homeFrameUrl: 'frame:catalog/studio-videos/abc@12.50',
          homeFrameTime: 12.5,
        }),
      }),
    );
    await service.featureOnHome(upload.id, { frameTime: 500 });
    expect(update.mock.lastCall?.[0].data).toMatchObject({
      homeFrameTime: 59.9,
    });
  });

  it('needs a frame for an upload', async () => {
    await expect(service.featureOnHome(upload.id, {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('accepts only a picture a linked video offers', async () => {
    const options = linkFrameOptions(youtube);
    expect(options).toContain('https://img.youtube.com/vi/dQw4w9WgXcQ/hq2.jpg');
    await service.featureOnHome(youtube.id, { frameUrl: options[1] });
    expect(update.mock.lastCall?.[0].data).toMatchObject({
      homeFrameUrl: options[1],
    });
    await expect(
      service.featureOnHome(youtube.id, {
        frameUrl: 'https://evil.example/x.jpg',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a video that is not published', async () => {
    await expect(
      service.featureOnHome(draft.id, { frameTime: 1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
