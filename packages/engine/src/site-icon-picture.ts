import { crc32, deflateSync } from "node:zlib";

/** An icon as it is kept: at most this wide and high (a 16 to 21 px tile on a high-density screen). */
export const SITE_ICON_SIDE = 64;
/** A kept picture is never bigger: 64×64 pixels fit well under it as WebP. */
export const SITE_ICON_MAX_BYTES = 8 * 1024;
const MAX_PIXELS = 2048 * 2048;
/** Smaller is a spacer or a tracking pixel, no icon. */
const MIN_SIDE = 12;

/** Formats read. Never an SVG: it is a document, and drawing one a stranger wrote can run for as long as they like. */
const FORMATS = new Set(["png", "jpeg", "webp", "gif", "bmp"]);

/**
 * A site's icon file drawn again as a small WebP, so only pixels of it are ever kept or served: a PNG, JPEG, WebP, GIF
 * (its first frame), BMP or ICO (its best picture). Null for anything else, an SVG included. `side` is the shorter side
 * it came with.
 */
export async function siteIconPicture(
  file: Uint8Array,
  output: { side: number; bytes: number; maxSourceSide?: number } = {
    side: SITE_ICON_SIDE,
    bytes: SITE_ICON_MAX_BYTES,
  },
): Promise<{ image: Uint8Array; side: number } | null> {
  try {
    const source = isIco(file) ? icoPicture(file) : file;
    if (!source) return null;
    const picture = new Bun.Image(source, { maxPixels: MAX_PIXELS });
    const { format, width, height } = await picture.metadata();
    const maxSide = output.maxSourceSide ?? Infinity;
    if (width > maxSide || height > maxSide) return null;
    const side = Math.min(width, height);
    if (!FORMATS.has(format) || side < MIN_SIDE) return null;
    const small = picture.resize(output.side, output.side, { fit: "inside", withoutEnlargement: true });
    const exact = await small.webp({ lossless: true }).bytes();
    const image = exact.byteLength <= output.bytes / 2 ? exact : await small.webp({ quality: 85 }).bytes();
    return image.byteLength <= output.bytes ? { image, side } : null;
  } catch {
    // Not a picture after all, a broken one, or too many pixels.
    return null;
  }
}

const viewOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** An ICO's first bytes: reserved 0, type 1, a count. */
const isIco = (b: Uint8Array) => b.byteLength > 22 && viewOf(b).getUint32(0, true) === 0x00010000;

/**
 * The ICO's picture nearest above the kept side (else its largest), the deepest of that size, as a PNG: one stored as
 * PNG as it is, one stored as a bitmap (`dibPng`) written as one. The next best one when it is broken.
 */
function icoPicture(b: Uint8Array): Uint8Array | null {
  const v = viewOf(b);
  const entries = Array.from({ length: Math.min(v.getUint16(4, true), 32) }, (_, i) => 6 + i * 16)
    .filter((at) => at + 16 <= b.byteLength)
    .map((at) => ({
      side: b[at] || 256,
      bits: v.getUint16(at + 6, true),
      size: v.getUint32(at + 8, true),
      from: v.getUint32(at + 12, true),
    }));
  const rank = (side: number) => (side >= SITE_ICON_SIDE ? 1000 - side : side);
  entries.sort((x, y) => rank(y.side) - rank(x.side) || y.bits - x.bits);
  for (const e of entries) {
    const data = b.subarray(e.from, e.from + e.size);
    if (data.byteLength < 40) continue;
    if (viewOf(data).getUint32(0) === 0x89504e47) return data;
    try {
      const png = dibPng(data);
      if (png) return png;
    } catch {
      // Cut short (a read past its end): the next one.
    }
  }
  return null;
}

/** An ICO's bitmap (a BITMAPINFOHEADER, its colors bottom up, then a 1-bit mask) as a PNG. Null for other layouts. */
function dibPng(d: Uint8Array): Uint8Array | null {
  const v = viewOf(d);
  const header = v.getUint32(0, true);
  const width = v.getInt32(4, true);
  // The header counts the mask's rows too.
  const height = v.getInt32(8, true) / 2;
  const bits = v.getUint16(14, true);
  const fits = (n: number) => Number.isInteger(n) && n > 0 && n <= 256;
  if (header < 40 || !fits(width) || !fits(height) || v.getUint32(16, true) !== 0) return null;
  if (![1, 4, 8, 24, 32].includes(bits)) return null;
  const colors = bits <= 8 ? v.getUint32(32, true) || 1 << bits : 0;
  const pixels = header + colors * 4;
  const row = Math.ceil((width * bits) / 32) * 4;
  const mask = pixels + row * height;
  const maskRow = Math.ceil(width / 32) * 4;
  const rgba = new Uint8Array(width * height * 4);
  let solid = false;
  for (let y = 0; y < height; y++) {
    const line = (height - 1 - y) * row + pixels;
    for (let x = 0; x < width; x++) {
      let at = line + (x * bits) / 8;
      if (bits <= 8) {
        const index = (v.getUint8(Math.floor(at)) >> (8 - bits - ((x * bits) % 8))) & ((1 << bits) - 1);
        at = header + index * 4;
      }
      const to = (y * width + x) * 4;
      rgba[to] = v.getUint8(at + 2);
      rgba[to + 1] = v.getUint8(at + 1);
      rgba[to + 2] = v.getUint8(at);
      rgba[to + 3] = bits === 32 ? v.getUint8(at + 3) : 255;
      solid ||= bits === 32 && rgba[to + 3] !== 0;
    }
  }
  // A 32-bit one with no alpha at all is an old one that only has its mask.
  if (!solid) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = mask + (height - 1 - y) * maskRow + (x >> 3);
        const hidden = at < d.byteLength && (v.getUint8(at) >> (7 - (x & 7))) & 1;
        rgba[(y * width + x) * 4 + 3] = hidden ? 0 : 255;
      }
    }
  }
  return rgbaPng(rgba, width, height);
}

/** Pixels as a PNG. */
export function rgbaPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const raw = new Uint8Array(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.byteLength + 8);
    out.writeUInt32BE(data.byteLength, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.byteLength + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  // 8 bits a channel, color with alpha.
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}
