/** Types for `effect-art-png.mjs`, for the TypeScript that imports it. */

/** A file that is not a PNG this codec reads, or pixels it cannot write. */
export class PngError extends Error {}

export type DecodedPng = {
  /** Straight (non-premultiplied) RGBA, `width × height × 4` bytes. */
  data: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
  /** The file carries an alpha channel or a `tRNS` chunk. */
  hadAlpha: boolean;
};

export function decodePng(
  bytes: Uint8Array,
  options?: { maxPixels?: number },
): Promise<DecodedPng>;

export function encodePng(image: {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}): Promise<Uint8Array<ArrayBuffer>>;
