import {
  buildHomeImagesReport,
  checkHomeImage,
  resolveHomeImage,
  type HomeImage,
} from './home-images';

const img = (
  width: number,
  height: number,
  crop: HomeImage['crop'] = null,
): HomeImage => ({
  source: 'upload',
  assetId: null,
  url: 'https://x/y.jpg',
  width,
  height,
  crop,
});

describe('homepage image requirements', () => {
  it('accepts the ideal sizes', () => {
    expect(checkHomeImage(img(2560, 1440), 'desktop').ok).toBe(true);
    expect(checkHomeImage(img(1290, 2724), 'mobile').ok).toBe(true);
  });

  it('accepts shapes within 10% of the frame', () => {
    // 1.89:1 desktop hero shape, 6% wider than 16:9
    expect(checkHomeImage(img(3780, 2000), 'desktop').ok).toBe(true);
  });

  it('rejects a 3:2 photo for desktop (too much cropping)', () => {
    const c = checkHomeImage(img(6000, 4000), 'desktop');
    expect(c.ok).toBe(false);
    expect(c.problems[0]).toMatch(/16:9/);
    expect(c.problems.at(-1)).toMatch(/2560 × 1440/);
  });

  it('rejects an image too small to fill the frame without enlarging', () => {
    const c = checkHomeImage(img(1600, 900), 'desktop');
    expect(c.ok).toBe(false);
    expect(c.problems[0]).toMatch(/at least 1920 × 1080/);
  });

  it('rejects a 3:4 image for mobile', () => {
    expect(checkHomeImage(img(1080, 1440), 'mobile').ok).toBe(false);
  });

  it('checks the chosen crop region, not the whole photo', () => {
    // 6000x4000 photo, tall crop 0.36 x 1 -> 2160 x 4000 (0.54, 14% off 9:19)
    expect(
      checkHomeImage(
        img(6000, 4000, { x: 0, y: 0, width: 0.36, height: 1 }),
        'mobile',
      ).ok,
    ).toBe(false);
    // 0.3158 wide -> 1895 x 4000 = 0.474 -> fits
    expect(
      checkHomeImage(
        img(6000, 4000, { x: 0, y: 0, width: 0.3158, height: 1 }),
        'mobile',
      ).ok,
    ).toBe(true);
  });

  it('reports unknown sizes as a problem', () => {
    const c = checkHomeImage(
      { ...img(1, 1), width: null, height: null },
      'desktop',
    );
    expect(c.ok).toBe(false);
  });

  it('falls back to the cover photo, with the right crop per device', () => {
    const photos = [
      {
        id: 'a',
        cdnUrl: 'a.jpg',
        width: 4000,
        height: 3000,
        crop: { wide: { x: 0, y: 0, width: 1, height: 0.5 }, tall: null },
      },
      { id: 'b', cdnUrl: 'b.jpg', width: 1290, height: 2724, crop: null },
    ];
    const d = resolveHomeImage(null, photos, 'desktop');
    expect(d?.source).toBe('cover');
    expect(d?.crop?.height).toBe(0.5);
    expect(resolveHomeImage(null, photos, 'mobile')?.crop).toBeNull();
    expect(resolveHomeImage({ assetId: 'b' }, photos, 'mobile')?.source).toBe(
      'photo',
    );
    // a deleted photo falls back to the cover
    expect(
      resolveHomeImage({ assetId: 'gone' }, photos, 'mobile')?.assetId,
    ).toBe('a');
    const report = buildHomeImagesReport(
      { desktop: null, mobile: { assetId: 'b' } },
      photos,
    );
    expect(report.mobile.ok).toBe(true);
  });

  it('is not eligible with no photos at all', () => {
    expect(
      buildHomeImagesReport({ desktop: null, mobile: null }, []).eligible,
    ).toBe(false);
  });
});

describe('a photo too small for any crop', () => {
  it('stays blocked even when cropped to the right shape, and names the photo', () => {
    // A 9:19 crop (274 x 578) of a 474 x 582 photo: right shape, too few pixels.
    const c = checkHomeImage(
      img(474, 582, { x: 0.2, y: 0, width: 0.578, height: 0.993 }),
      'mobile',
    );
    expect(c.ok).toBe(false);
    expect(c.problems[0]).toMatch(/photo itself is only 474 × 582 px/);
    expect(c.problems.at(-1)).toMatch(/1290 × 2724/);
  });

  it('blames the crop box when a bigger box would pass', () => {
    const c = checkHomeImage(
      img(6000, 4000, { x: 0, y: 0, width: 0.1, height: 0.2 }),
      'desktop',
    );
    expect(c.ok).toBe(false);
    expect(c.problems.join(' ')).toMatch(/draw a larger box/);
  });
});

describe('Adjust crop', () => {
  // 474 x 251-style boxes, scaled to each photo: desktop 1.89:1, mobile 9:19.
  const crop = {
    wide: { x: 0, y: 0.2, width: 1, height: 0.4313 },
    tall: { x: 0.2, y: 0, width: 0.578, height: 0.993 },
  };

  it('makes a large, wrong-shaped photo eligible', () => {
    const photos = [
      { id: 'p', cdnUrl: 'p.jpg', width: 4740, height: 5820, crop: null },
    ];
    const before = buildHomeImagesReport(
      { desktop: null, mobile: null },
      photos,
    );
    expect(before.eligible).toBe(false);
    expect(before.desktop.problems[0]).toMatch(/Adjust crop/);
    const after = buildHomeImagesReport({ desktop: null, mobile: null }, [
      { ...photos[0], crop },
    ]);
    expect(after.eligible).toBe(true);
  });

  it('cannot make a small photo eligible', () => {
    const after = buildHomeImagesReport({ desktop: null, mobile: null }, [
      { id: 'p', cdnUrl: 'p.jpg', width: 474, height: 582, crop },
    ]);
    expect(after.eligible).toBe(false);
  });
});
