/** Types for `effect-art-pixels.mjs`, for the TypeScript that imports it. */

/** Straight (non-premultiplied) RGBA bytes; a Node `Buffer` is a `Uint8Array`. */
export type RgbaData = Uint8Array | Uint8ClampedArray;

export type RgbaImage = { data: RgbaData; width: number; height: number };

/** The parts of an `effects:assets` budget the pixel rules read. */
export type ArtBudget = {
  /** Margins position the art, so see-through insides and padding pass. */
  keepsLayout?: boolean;
  /** The art may cover its whole canvas. */
  opaqueAllowed?: boolean;
};

export type ArtIssue = {
  level: "FAIL" | "WARN";
  code: string;
  message: string;
};

export type ArtBackground = {
  kind: "none" | "solid" | "checkerboard" | "opaque";
  colors: number[][];
};

export const DEFAULT_OPAQUE_FROM: number;
export const DEFAULT_CLEAR_BELOW: number;
export const BACKGROUND_TOLERANCE: number;
export const EDGE_RADIUS: number;
export const BLEED_PASSES: number;

export class EffectAssetError extends Error {}

export function borderOffsets(width: number, height: number): number[];
export function detectBackground(image: RgbaImage): ArtBackground;
export function edgeMask(
  image: RgbaImage,
  options?: { radius?: number; clearBelow?: number },
): Uint8Array;
export function measure(
  image: RgbaImage,
  options?: { opaqueFrom?: number; clearBelow?: number },
): {
  visible: number;
  faint: number;
  nearOpaque: number;
  belowOpaque: number;
  interiorTranslucent: number;
  bounds: { x: number; y: number; width: number; height: number } | null;
};
export function pixelIssues(
  image: RgbaImage & { hadAlpha: boolean; format: string },
  budget?: ArtBudget | null,
): ArtIssue[];
export function removeBackground(image: RgbaImage): "solid" | "checkerboard";
export function applyAlphaThresholds(
  image: { data: RgbaData },
  clearBelow: number,
  opaqueFrom: number,
): void;
export function bleedEdges(image: RgbaImage): void;
