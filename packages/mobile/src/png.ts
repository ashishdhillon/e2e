/** Screenshot masking policy: a PNG decoded with @swc/anyfiles-image, its secure regions painted black, encoded again. */
import { decode, encode } from '@swc/anyfiles-image';
import type { ViewportSize } from '@e2e-dev/core/engine';
import type { Rect } from './support.ts';

/** An 8-bit RGBA image, rows top to bottom. */
interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/**
 * How rectangles in logical points map to image pixels: by the image's width
 * over `pointWidth`, by `density` on an image of `screen` at that density, or
 * as they are on an image at least the size of the `physical` screen.
 */
export type PointScale =
  | { readonly pointWidth?: number | undefined }
  | { readonly density: number; readonly screen: ViewportSize | undefined }
  | { readonly physical: ViewportSize | undefined };

/**
 * Paints each rectangle opaque black, rounding outward and clipping to the
 * image. The rectangles are in logical points; the image may be at device
 * scale, so they are scaled by its width over `pointWidth`, and without a
 * positive one they are in image pixels. At a `density` the image must be
 * `screen`'s width in whole pixels and at least its height, else it is
 * `size-mismatch`: the width proves the image is at that density, with the
 * screen at its top left, which the placement takes for granted. Rows below
 * the screen are a system bar the window leaves out. Rectangles in the
 * `physical` screen's pixels are already the image's, wherever a system bar
 * puts the screen in it, and an image smaller than that screen is
 * `size-mismatch`.
 */
export async function maskPng(bytes: Uint8Array, rects: readonly Rect[], scale: PointScale = {}): Promise<Uint8Array | 'size-mismatch'> {
  if (rects.length === 0) return bytes;
  const image = await decodeRgba(bytes);
  let factor = 1;
  if ('density' in scale) {
    const { density, screen } = scale;
    if (screen === undefined || Math.round(screen.width * density) !== image.width || image.height < Math.round(screen.height * density)) return 'size-mismatch';
    factor = density;
  } else if ('physical' in scale) {
    const { physical } = scale;
    if (physical === undefined || image.width < physical.width || image.height < physical.height) return 'size-mismatch';
  } else if (scale.pointWidth !== undefined && Number.isFinite(scale.pointWidth) && scale.pointWidth > 0) {
    factor = image.width / scale.pointWidth;
  }
  for (const points of rects) {
    const rect = { x: points.x * factor, y: points.y * factor, width: points.width * factor, height: points.height * factor };
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(image.width, Math.ceil(rect.x + rect.width));
    const y1 = Math.min(image.height, Math.ceil(rect.y + rect.height));
    if (x1 <= x0 || y1 <= y0) continue;
    const row = new Uint8Array((x1 - x0) * 4);
    for (let at = 3; at < row.length; at += 4) row[at] = 255;
    for (let y = y0; y < y1; y += 1) image.data.set(row, (y * image.width + x0) * 4);
  }
  return await encodeRgba(image);
}

/**
 * Decodes PNG bytes to 8-bit RGBA, whatever the color type, bit depth, or
 * palette; throws on bytes that are not a PNG. The pixels are the ones the
 * file stores, an EXIF orientation ignored.
 */
async function decodeRgba(bytes: Uint8Array): Promise<Rgba> {
  const { width, height, data } = await decode(bytes, { formats: ['png'], orientation: 'ignore' });
  return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

/** Encodes an image as PNG bytes, each row adaptively filtered. */
async function encodeRgba(image: Rgba): Promise<Uint8Array> {
  const png = await encode(image, { format: 'png', filter: 'adaptive' });
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
}
