import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { Picture } from "./pixel-art";

const artwork = new URL("../../../branding/desktop/", import.meta.url);
const vilin = gunzipSync(readFileSync(new URL("vilin.rgba.gz", artwork)));
const wordmark = gunzipSync(readFileSync(new URL("wordmark.rgba.gz", artwork)));

/** Draw a generated RGBA sprite over the installer's existing background. */
function draw(picture: Picture, sprite: Buffer, x: number, y: number, width: number, height: number) {
  const sourceWidth = sprite.length / (128 * 4);
  const w = Math.round(width * picture.k);
  const h = Math.round(height * picture.k);
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const at = 4 * (Math.floor((row * 128) / h) * sourceWidth + Math.floor((col * sourceWidth) / w));
      picture.blend(
        Math.round(x * picture.k) + col,
        Math.round(y * picture.k) + row,
        [sprite[at] ?? 0, sprite[at + 1] ?? 0, sprite[at + 2] ?? 0],
        (sprite[at + 3] ?? 0) / 255,
      );
    }
  }
}

export function installerVilin(picture: Picture, x: number, y: number, size: number) {
  draw(picture, vilin, x, y, size, size);
}

export function installerWordmark(picture: Picture, center: number, y: number, width: number) {
  draw(picture, wordmark, center - width / 2, y, width, (width * 128) / 544);
}
