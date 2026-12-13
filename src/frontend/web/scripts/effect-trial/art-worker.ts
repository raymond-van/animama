/// <reference lib="webworker" />

/**
 * The art checks and fixes of `effect-art-pixels.mjs` and the PNG codec of
 * `effect-art-png.mjs` as the effect art trial (`scripts/effect-art-trial.mjs`)
 * runs them on both threads. The page imports `checkPixels`, `fixPixels` and
 * `platformStreams` and calls them on its main thread; loaded as a worker,
 * this module answers the same requests on bytes transferred to it and
 * transfers its results back.
 */

import {
  DEFAULT_CLEAR_BELOW,
  DEFAULT_OPAQUE_FROM,
  EffectAssetError,
  applyAlphaThresholds,
  bleedEdges,
  pixelIssues,
  removeBackground,
  type ArtBudget,
  type ArtIssue,
} from "../effect-art-pixels.mjs";
import { decodePng, encodePng } from "../effect-art-png.mjs";

/** Straight RGBA pixels that own their buffer, so they can be transferred. */
export type ArtPixels = {
  data: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
};

/** Pixels with what the file's header says, as `pixelIssues` takes them. */
export type DescribedPixels = ArtPixels & { hadAlpha: boolean; format: string };

export type ArtRequest =
  | { kind: "issues"; image: DescribedPixels; budget: ArtBudget | null }
  | { kind: "fix"; image: ArtPixels }
  | { kind: "decodePng"; file: Uint8Array<ArrayBuffer> }
  | { kind: "encodePng"; image: ArtPixels }
  | { kind: "streams" };

export type IssuesReply = { kind: "issues"; issues: ArtIssue[]; ms: number };

export type FixReply = {
  kind: "fix";
  /** The request's pixels, fixed in place. */
  image: ArtPixels;
  /** The backdrop removed, or null for art with none on its border. */
  background: "solid" | "checkerboard" | null;
  removeBackgroundMs: number;
  alphaThresholdsMs: number;
  bleedEdgesMs: number;
  ms: number;
};

/** Which of the streams the PNG codec needs this thread has. */
export type StreamsReply = {
  kind: "streams";
  compressionStream: boolean;
  decompressionStream: boolean;
};

export type ArtReply =
  | IssuesReply
  | FixReply
  | { kind: "decodePng"; image: ArtPixels; hadAlpha: boolean; ms: number }
  | { kind: "encodePng"; png: Uint8Array<ArrayBuffer>; ms: number }
  | StreamsReply;

/** What the worker posts back for the request with the same `id`. */
export type ArtWorkerMessage =
  | { id: number; reply: ArtReply }
  | { id: number; error: string };

/** Run the pixel checks and time them. */
export function checkPixels(
  image: DescribedPixels,
  budget: ArtBudget | null,
): IssuesReply {
  const started = performance.now();
  const issues = pixelIssues(image, budget);
  return { kind: "issues", issues, ms: performance.now() - started };
}

/**
 * The pixel steps of `effects:assets fix`, in its order and with its default
 * thresholds: remove a painted backdrop, clear faint alpha and raise
 * near-opaque alpha, then bleed edge colour. Changes `image` in place.
 */
export function fixPixels(image: ArtPixels): FixReply {
  const started = performance.now();
  let background: FixReply["background"] = null;
  try {
    background = removeBackground(image);
  } catch (error) {
    // Art already on a transparent background has no backdrop to remove.
    if (!(error instanceof EffectAssetError)) throw error;
  }
  const removed = performance.now();
  applyAlphaThresholds(image, DEFAULT_CLEAR_BELOW, DEFAULT_OPAQUE_FROM);
  const thresholded = performance.now();
  bleedEdges(image);
  const finished = performance.now();
  return {
    kind: "fix",
    image,
    background,
    removeBackgroundMs: removed - started,
    alphaThresholdsMs: thresholded - removed,
    bleedEdgesMs: finished - thresholded,
    ms: finished - started,
  };
}

/** Whether this thread has the streams the PNG codec inflates and deflates with. */
export function platformStreams(): StreamsReply {
  return {
    kind: "streams",
    compressionStream: typeof CompressionStream !== "undefined",
    decompressionStream: typeof DecompressionStream !== "undefined",
  };
}

/** Answer one request, with the buffers of the reply to transfer back. */
async function answer(
  request: ArtRequest,
): Promise<{ reply: ArtReply; transfer: Transferable[] }> {
  if (request.kind === "issues")
    return {
      reply: checkPixels(request.image, request.budget),
      transfer: [],
    };
  if (request.kind === "fix") {
    const reply = fixPixels(request.image);
    return { reply, transfer: [reply.image.data.buffer] };
  }
  if (request.kind === "streams")
    return { reply: platformStreams(), transfer: [] };
  const started = performance.now();
  if (request.kind === "decodePng") {
    const { hadAlpha, ...image } = await decodePng(request.file);
    return {
      reply: {
        kind: "decodePng",
        image,
        hadAlpha,
        ms: performance.now() - started,
      },
      transfer: [image.data.buffer],
    };
  }
  const png = await encodePng(request.image);
  return {
    reply: { kind: "encodePng", png, ms: performance.now() - started },
    transfer: [png.buffer],
  };
}

// Only a worker answers messages; a page imports the functions above.
if (typeof document === "undefined") {
  const scope = self as unknown as DedicatedWorkerGlobalScope;
  const post = (message: ArtWorkerMessage, transfer: Transferable[] = []) =>
    scope.postMessage(message, transfer);
  scope.addEventListener(
    "message",
    (event: MessageEvent<{ id: number; request: ArtRequest }>) => {
      const { id, request } = event.data;
      answer(request).then(
        ({ reply, transfer }) => post({ id, reply }, transfer),
        (error: unknown) =>
          post({
            id,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    },
  );
}
