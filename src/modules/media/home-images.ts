/**
 * Homepage featured project – image requirements.
 *
 * A project can only lead the home page hero when both of its homepage images
 * — one for wide screens, one for phones — meet the requirements below. They
 * decide homepage eligibility only; nothing here stops a project from being
 * published in the portfolio.
 *
 * The shapes come from the hero itself rather than from a style guide: on a
 * desktop it is the viewport less the 4rem navbar (1920×1080 → 1920×1016,
 * about 1.89:1; a 1440×900 laptop → about 1.72:1), so 16:9 sits in the middle
 * of the screens it meets. On a phone it is the screen less the navbar plus
 * the hero's small overshoot (390×844 → about 0.47:1), which is 9:19.
 *
 * Each image is checked as it will be shown: the region the editor chose
 * (the photo's desktop or mobile crop), or the whole image when none was
 * chosen. The hero always scales a photo uniformly and crops it to fill, so
 * nothing is ever stretched — the checks are about how much has to be cut
 * away and whether there are enough pixels to fill the frame without
 * enlarging.
 */

export type HomeDevice = 'desktop' | 'mobile';
export const HOME_DEVICES: HomeDevice[] = ['desktop', 'mobile'];

export interface HomeImageRequirement {
  label: string;
  /** The shape of the frame, width over height. */
  aspect: number;
  aspectLabel: string;
  /** How far the image's own shape may stray from `aspect`, as a fraction. */
  aspectTolerance: number;
  /** The most of the image that filling the frame may cut away. */
  maxCroppedArea: number;
  /** The image must fill a frame at least this big without being enlarged. */
  minWidth: number;
  minHeight: number;
  /** What to aim for when exporting a photo for this slot. */
  idealWidth: number;
  idealHeight: number;
}

export const HOME_IMAGE_REQUIREMENTS: Record<HomeDevice, HomeImageRequirement> =
  {
    desktop: {
      label: 'Desktop',
      aspect: 16 / 9,
      aspectLabel: '16:9',
      aspectTolerance: 0.1,
      maxCroppedArea: 0.1,
      minWidth: 1920,
      minHeight: 1080,
      idealWidth: 2560,
      idealHeight: 1440,
    },
    mobile: {
      label: 'Mobile',
      aspect: 9 / 19,
      aspectLabel: '9:19',
      aspectTolerance: 0.1,
      maxCroppedArea: 0.1,
      // A 390pt-wide phone at 3× is 1170 pixels across; 1080 is the common
      // export width and within a few percent of it.
      minWidth: 1080,
      minHeight: 2280,
      idealWidth: 1290,
      idealHeight: 2724,
    },
  };

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * What is stored per device on the project (`homeDesktopImage` /
 * `homeMobileImage`): another of the project's photos, or an image uploaded
 * only for the home page. Nothing stored means the cover photo.
 */
export type StoredHomeImage =
  | { assetId: string }
  | { url: string; publicId: string; width: number; height: number };

/** One of the project's photos, as far as these checks need it. */
export interface HomePhoto {
  id: string;
  cdnUrl: string;
  width: number | null;
  height: number | null;
  crop: unknown;
}

/** The image a device shows, resolved. */
export interface HomeImage {
  /** cover: the project's first photo; photo: another of its photos; upload: a home-page-only image. */
  source: 'cover' | 'photo' | 'upload';
  assetId: string | null;
  url: string;
  width: number | null;
  height: number | null;
  /** The region shown, as fractions of the image; null shows all of it. */
  crop: CropRect | null;
}

export interface HomeImageCheck {
  device: HomeDevice;
  image: HomeImage | null;
  /** Pixel size of what is shown (the crop region, or the whole image). */
  region: { width: number; height: number } | null;
  /** Width over height of that region. */
  aspect: number | null;
  /** Share of the region that filling the frame cuts away, 0..1. */
  croppedArea: number | null;
  /** Anything here blocks featuring: missing image, wrong shape, or too small. */
  problems: string[];
  ok: boolean;
}

export interface HomeImagesReport {
  desktop: HomeImageCheck;
  mobile: HomeImageCheck;
  eligible: boolean;
  requirements: Record<HomeDevice, HomeImageRequirement>;
}

const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);

function toCropRect(value: unknown): CropRect | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y, width, height } = value as Partial<CropRect>;
  if (!isNum(x) || !isNum(y) || !isNum(width) || !isNum(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/** The photo's own crop for this device: `wide` for desktop, `tall` for phones. */
export function photoCropFor(
  crop: unknown,
  device: HomeDevice,
): CropRect | null {
  let raw = crop;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object') return null;
  const side = (raw as Record<string, unknown>)[
    device === 'desktop' ? 'wide' : 'tall'
  ];
  return toCropRect(side);
}

export function parseStoredHomeImage(value: unknown): StoredHomeImage | null {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.assetId === 'string') return { assetId: v.assetId };
  if (
    typeof v.url === 'string' &&
    typeof v.publicId === 'string' &&
    isNum(v.width) &&
    isNum(v.height)
  ) {
    return {
      url: v.url,
      publicId: v.publicId,
      width: v.width,
      height: v.height,
    };
  }
  return null;
}

/**
 * The image a device shows. `photos` are the project's still images in
 * gallery order. A stored choice whose photo has since been deleted falls
 * back to the cover rather than to nothing.
 */
export function resolveHomeImage(
  stored: unknown,
  photos: HomePhoto[],
  device: HomeDevice,
): HomeImage | null {
  const choice = parseStoredHomeImage(stored);
  if (choice && 'url' in choice) {
    return {
      source: 'upload',
      assetId: null,
      url: choice.url,
      width: choice.width,
      height: choice.height,
      crop: null,
    };
  }
  const chosen = choice
    ? photos.find((p) => p.id === choice.assetId)
    : undefined;
  const photo = chosen ?? photos[0];
  if (!photo) return null;
  return {
    source: chosen && chosen !== photos[0] ? 'photo' : 'cover',
    assetId: photo.id,
    url: photo.cdnUrl,
    width: photo.width,
    height: photo.height,
    crop: photoCropFor(photo.crop, device),
  };
}

const ratio = (aspect: number) => {
  // "1.50:1" for wide shapes, "1:2.11" for tall ones — easier to read than 0.47.
  return aspect >= 1
    ? `${aspect.toFixed(2)}:1`
    : `1:${(1 / aspect).toFixed(2)}`;
};

export function checkHomeImage(
  image: HomeImage | null,
  device: HomeDevice,
): HomeImageCheck {
  const req = HOME_IMAGE_REQUIREMENTS[device];
  const recommended = `${req.idealWidth} × ${req.idealHeight} px (${req.aspectLabel})`;
  const base = { device, image, region: null, aspect: null, croppedArea: null };

  if (!image) {
    return {
      ...base,
      problems: [`No image. Add one at ${recommended}.`],
      ok: false,
    };
  }
  if (!image.width || !image.height) {
    return {
      ...base,
      problems: [
        `This image's size wasn't recorded when it was uploaded, so it can't be checked. Upload it again, or upload a ${req.label.toLowerCase()} image at ${recommended}.`,
      ],
      ok: false,
    };
  }

  const crop = image.crop;
  const width = Math.round(image.width * (crop ? crop.width : 1));
  const height = Math.round(image.height * (crop ? crop.height : 1));
  const aspect = width / height;
  // Share kept when scaled uniformly to fill a frame of the required shape.
  const kept = Math.min(aspect, req.aspect) / Math.max(aspect, req.aspect);
  const croppedArea = 1 - kept;
  // The part of the image that ends up in the frame, in pixels.
  const filledWidth = aspect > req.aspect ? height * req.aspect : width;

  const problems: string[] = [];
  const shown = crop ? 'The chosen crop' : 'The image';

  const lo = req.aspect * (1 - req.aspectTolerance);
  const hi = req.aspect * (1 + req.aspectTolerance);
  if (
    aspect < lo - 1e-9 ||
    aspect > hi + 1e-9 ||
    croppedArea > req.maxCroppedArea + 1e-9
  ) {
    problems.push(
      `${shown} is ${ratio(aspect)}; the ${req.label.toLowerCase()} frame is ${req.aspectLabel} (${ratio(req.aspect)}), and only ${Math.round(req.aspectTolerance * 100)}% either way is accepted. Filling the frame would cut away ${Math.round(croppedArea * 100)}% of it (at most ${Math.round(req.maxCroppedArea * 100)}%).${
        image.assetId
          ? ` Use Adjust crop to choose a ${req.aspectLabel} part of the photo.`
          : ''
      }`,
    );
  }
  // Size: enough pixels to fill the frame without enlarging. The best any
  // crop could do is the largest region of the frame's shape that fits inside
  // the whole image; if even that is too small, the photo is the problem and
  // Adjust crop can't help, so say so rather than blame the crop.
  const fullAspect = image.width / image.height;
  const bestFilledWidth =
    fullAspect > req.aspect ? image.height * req.aspect : image.width;
  if (bestFilledWidth + 0.5 < req.minWidth) {
    problems.push(
      `The photo itself is only ${image.width} × ${image.height} px. The ${req.label.toLowerCase()} frame needs at least ${req.minWidth} × ${req.minHeight} px so the image is never enlarged, and no crop can add pixels. Upload a higher-resolution version of this photo, or upload a separate ${req.label.toLowerCase()} image.`,
    );
  } else if (filledWidth + 0.5 < req.minWidth) {
    const filledHeight = filledWidth / req.aspect;
    problems.push(
      `${shown} is ${width} × ${height} px, which fills the frame with only ${Math.round(filledWidth)} × ${Math.round(filledHeight)} px; it needs at least ${req.minWidth} × ${req.minHeight} px so it isn't enlarged. Use Adjust crop to draw a larger box.`,
    );
  }
  if (problems.length > 0) {
    problems.push(`Recommended: ${recommended}.`);
  }

  return {
    device,
    image,
    region: { width, height },
    aspect,
    croppedArea,
    problems,
    ok: problems.length === 0,
  };
}

export function buildHomeImagesReport(
  stored: { desktop: unknown; mobile: unknown },
  photos: HomePhoto[],
): HomeImagesReport {
  const desktop = checkHomeImage(
    resolveHomeImage(stored.desktop, photos, 'desktop'),
    'desktop',
  );
  const mobile = checkHomeImage(
    resolveHomeImage(stored.mobile, photos, 'mobile'),
    'mobile',
  );
  return {
    desktop,
    mobile,
    eligible: desktop.ok && mobile.ok,
    requirements: HOME_IMAGE_REQUIREMENTS,
  };
}

/** One line per failing device, for an error message. */
export function describeHomeImageProblems(report: HomeImagesReport): string {
  return HOME_DEVICES.filter((d) => !report[d].ok)
    .map(
      (d) =>
        `${HOME_IMAGE_REQUIREMENTS[d].label}: ${report[d].problems.join(' ')}`,
    )
    .join(' ');
}
