import type { ArtBudget, ArtIssue } from "../effect-art-pixels.mjs";
import { decodePng, encodePng } from "../effect-art-png.mjs";

import {
  checkPixels,
  fixPixels,
  platformStreams,
  type ArtPixels,
  type ArtReply,
  type ArtRequest,
  type ArtWorkerMessage,
  type DescribedPixels,
  type StreamsReply,
} from "./art-worker";

/**
 * The page side of the effect art trial (driven by
 * `scripts/effect-art-trial.mjs`): whether a page and a Web Worker can run
 * `effects:assets`' art checks and fixes. For each image it
 *
 * - decodes the PNG through a 2D canvas, through WebCodecs' `ImageDecoder`
 *   and with the JavaScript codec of `effect-art-png.mjs` (on both threads);
 * - runs the pixel checks on the main thread and in a worker;
 * - runs the pixel fixes on both threads from the RGBA sharp decoded, and
 *   times them;
 * - encodes RGBA as a PNG through a 2D canvas, through a WebGL canvas and
 *   with the JavaScript codec (on both threads), and decodes that one back;
 * - halves the image with a canvas `drawImage`.
 *
 * It uploads every pixel result to the driver, which compares them with
 * sharp's in Node, where the exact reference pixels are.
 */

export type ArtTrialImage = {
  /** Names this image's inputs and uploads. */
  key: string;
  pngUrl: string;
  /** The file as sharp decodes it: straight RGBA, `width × height × 4`. */
  rgbaUrl: string;
  width: number;
  height: number;
  budget: ArtBudget | null;
  /** Run the pixel fixes on sharp's RGBA, on both threads. */
  fix: boolean;
  /** Encode sharp's RGBA as a PNG. */
  encode: boolean;
  /** Halve sharp's RGBA with a canvas. */
  resample: boolean;
};

export type ArtTrialRequest = {
  images: ArtTrialImage[];
  /** Results are PUT to `<uploadUrl>/<key>.<name>`. */
  uploadUrl: string;
};

type DecodeTrial = { width: number; height: number; ms: number };

type FixTrial = {
  background: "solid" | "checkerboard" | null;
  mainMs: number;
  removeBackgroundMs: number;
  alphaThresholdsMs: number;
  bleedEdgesMs: number;
  /** The same steps inside the worker. */
  workerMs: number;
  /** From posting the pixels to having the fixed pixels back. */
  workerRoundTripMs: number;
  /** Longest gap between main-thread timer ticks while the worker fixed. */
  mainThreadMaxGapMs: number;
  /** Bytes that differ between the worker's and the main thread's result. */
  workerDifferingBytes: number;
  /** The fixed pixels as PNGs, uploaded as `<key>.fixed.<encoder>.png`. */
  encodes: EncodeTrial;
};

/** How a page can write a PNG with the browser's own encoder. */
type CanvasEncoder = "canvas2d" | "webgl";

/** The JavaScript codec's PNG of some pixels, encoded on both threads. */
type JsEncodeTrial = {
  /** Encoding inside the worker. */
  ms: number;
  pngBytes: number;
  /** From posting the pixels to having the PNG back. */
  workerRoundTripMs: number;
  /** Longest gap between main-thread timer ticks while the worker encoded. */
  mainThreadMaxGapMs: number;
  /** Encoding on the main thread. */
  mainMs: number;
  /** Whether both threads wrote the same file. */
  mainMatchesWorker: boolean;
  /** Decoding the worker's PNG back, on the main thread. */
  decodeMs: number;
  /** Bytes of the decoded PNG that differ from the pixels encoded. */
  roundTripDifferingBytes: number;
};

/** Each encoder's time and file size; null where the browser lacks it. */
type EncodeTrial = Record<
  CanvasEncoder,
  { ms: number; pngBytes: number } | null
> & { js: JsEncodeTrial | null };

type ImageTrial = {
  key: string;
  /** What the file's header says. */
  format: string;
  hadAlpha: boolean;
  /**
   * Uploaded as `<key>.canvas.rgba`, `<key>.imageDecoder.rgba` and
   * `<key>.js.rgba`.
   */
  decodes: {
    canvas: DecodeTrial;
    /** Null where the browser has no `ImageDecoder` for the format. */
    imageDecoder: (DecodeTrial & { frameFormat: string | null }) | null;
    /** The JavaScript codec on the main thread; null without its streams. */
    js:
      | (DecodeTrial & {
          hadAlpha: boolean;
          /** The same decode inside the worker. */
          workerMs: number;
          /** From posting the file to having the pixels back. */
          workerRoundTripMs: number;
          /** Bytes that differ between the two threads' pixels. */
          workerDifferingBytes: number;
        })
      | null;
  };
  /** Checks on the canvas-decoded pixels, and on `ImageDecoder`'s. */
  issues: {
    main: ArtIssue[];
    worker: ArtIssue[];
    imageDecoder: ArtIssue[] | null;
  };
  checkMainMs: number;
  checkWorkerRoundTripMs: number;
  /** Uploaded as `<key>.fixed.rgba`. */
  fix: FixTrial | null;
  /** Uploaded as `<key>.encoded.<encoder>.png`. */
  encode: EncodeTrial | null;
  /** Uploaded as `<key>.half.rgba`. */
  resample: { width: number; height: number; ms: number } | null;
};

export type ArtTrialResult = {
  userAgent: string;
  hasImageDecoder: boolean;
  /** `CompressionStream` and `DecompressionStream` on each thread. */
  streams: { page: StreamsReply; worker: StreamsReply };
  /** Starting the worker and loading its module. */
  workerStartMs: number;
  images: ImageTrial[];
};

// --- Transport ---------------------------------------------------------------

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} answered ${response.status}.`);
  return response.arrayBuffer();
}

async function upload(url: string, body: BufferSource | Blob): Promise<void> {
  const response = await fetch(url, { method: "PUT", body });
  if (!response.ok) throw new Error(`PUT ${url} answered ${response.status}.`);
}

const copyPixels = (pixels: ArtPixels): ArtPixels => ({
  ...pixels,
  data: pixels.data.slice(),
});

/** The reply a request of each kind gets. */
type ReplyTo<Request extends ArtRequest> = Extract<
  ArtReply,
  { kind: Request["kind"] }
>;

/** The buffers a request hands over to the worker. */
function requestTransfer(request: ArtRequest): Transferable[] {
  if (request.kind === "streams") return [];
  if (request.kind === "decodePng") return [request.file.buffer];
  return [request.image.data.buffer];
}

/** Bytes that differ between two byte arrays, a length difference included. */
function differingBytes(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let differing = Math.abs(a.length - b.length);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1)
    if (a[index] !== b[index]) differing += 1;
  return differing;
}

/** The worker, as a function from a request to its reply. */
function createWorkerClient() {
  const worker = new Worker(new URL("./art-worker.ts", import.meta.url), {
    type: "module",
    name: "effect-art-worker",
  });
  const pending = new Map<
    number,
    { resolve: (reply: ArtReply) => void; reject: (error: Error) => void }
  >();
  let nextId = 0;
  worker.addEventListener(
    "message",
    (event: MessageEvent<ArtWorkerMessage>) => {
      const message = event.data;
      const request = pending.get(message.id);
      pending.delete(message.id);
      if ("error" in message) request?.reject(new Error(message.error));
      else request?.resolve(message.reply);
    },
  );
  worker.addEventListener("error", (event) => {
    for (const request of pending.values())
      request.reject(new Error(event.message || "The art worker failed."));
    pending.clear();
  });
  return {
    /** Post a request, transferring its bytes to the worker. */
    run<Request extends ArtRequest>(
      request: Request,
    ): Promise<ReplyTo<Request>> {
      const id = nextId;
      nextId += 1;
      return new Promise<ArtReply>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, request }, requestTransfer(request));
        // The worker answers a request with the reply of its kind.
      }) as Promise<ReplyTo<Request>>;
    },
    dispose() {
      worker.terminate();
    },
  };
}

type WorkerClient = ReturnType<typeof createWorkerClient>;

/** Note the longest gap between main-thread timer ticks until stopped. */
function watchMainThread() {
  let lastTick = performance.now();
  let maxGapMs = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - lastTick);
    lastTick = now;
  }, 4);
  return () => {
    clearInterval(ticker);
    return maxGapMs;
  };
}

// --- Decoding ------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * A file's format and whether it carries alpha, from its header: what sharp's
 * metadata gives `effects:assets check`. `hadAlpha` is null for a format this
 * trial does not read the header of.
 */
function sniffImage(bytes: Uint8Array): {
  format: string;
  type: string;
  hadAlpha: boolean | null;
} {
  const ascii = (start: number, length: number) =>
    String.fromCharCode(...bytes.subarray(start, start + length));
  if (PNG_SIGNATURE.every((value, index) => bytes[index] === value)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Colour types 4 and 6 have an alpha channel; the others get one from a
    // tRNS chunk, which comes before the image data.
    const colourType = bytes[25];
    let hadAlpha = colourType === 4 || colourType === 6;
    for (let offset = 8; !hadAlpha && offset + 8 <= bytes.length; ) {
      const type = ascii(offset + 4, 4);
      if (type === "IDAT") break;
      hadAlpha = type === "tRNS";
      offset += 12 + view.getUint32(offset);
    }
    return { format: "png", type: "image/png", hadAlpha };
  }
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP")
    return { format: "webp", type: "image/webp", hadAlpha: null };
  if (bytes[0] === 0xff && bytes[1] === 0xd8)
    return { format: "jpeg", type: "image/jpeg", hadAlpha: false };
  return {
    format: "unknown",
    type: "application/octet-stream",
    hadAlpha: null,
  };
}

/** Decode through `createImageBitmap` and a 2D canvas, as stored. */
async function decodeWithCanvas(
  file: Uint8Array<ArrayBuffer>,
  type: string,
): Promise<ArtPixels> {
  // No colour conversion: sharp's raw pixels ignore gamma and profile chunks.
  // The canvas itself still holds premultiplied pixels.
  const bitmap = await createImageBitmap(new Blob([file], { type }), {
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const { data } = context.getImageData(0, 0, width, height);
  return { data: new Uint8ClampedArray(data), width, height };
}

/**
 * Decode through WebCodecs; null where the browser cannot. The frame is
 * copied in its own pixel format: Chromium's frames hold straight alpha, and
 * asking `copyTo` for another format premultiplies on the way.
 */
async function decodeWithImageDecoder(
  file: Uint8Array<ArrayBuffer>,
  type: string,
): Promise<(ArtPixels & { frameFormat: string | null }) | null> {
  if (
    typeof ImageDecoder === "undefined" ||
    !(await ImageDecoder.isTypeSupported(type))
  )
    return null;
  const decoder = new ImageDecoder({
    data: file,
    type,
    colorSpaceConversion: "none",
  });
  const { image: frame } = await decoder.decode();
  try {
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    const frameFormat = frame.format;
    const packedRgb =
      frameFormat !== null &&
      ["RGBA", "RGBX", "BGRA", "BGRX"].includes(frameFormat);
    // Any other layout (a JPEG's planes, say) is converted by the browser.
    const options: VideoFrameCopyToOptions = packedRgb
      ? {}
      : { format: "RGBA", colorSpace: "srgb" };
    const packed = new Uint8Array(frame.allocationSize(options));
    const [plane] = await frame.copyTo(packed, options);
    if (!plane) throw new Error("ImageDecoder copied no pixel plane.");
    const blueFirst = packedRgb && frameFormat.startsWith("BGR");
    const noAlpha = packedRgb && frameFormat.endsWith("X");
    // Rows may be padded; keep `width × 4` bytes of each, as RGBA.
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      const row = plane.offset + y * plane.stride;
      for (let x = 0; x < width; x += 1) {
        const from = row + x * 4;
        const to = (y * width + x) * 4;
        data[to] = packed[from + (blueFirst ? 2 : 0)]!;
        data[to + 1] = packed[from + 1]!;
        data[to + 2] = packed[from + (blueFirst ? 0 : 2)]!;
        data[to + 3] = noAlpha ? 255 : packed[from + 3]!;
      }
    }
    return { data, width, height, frameFormat };
  } finally {
    frame.close();
    decoder.close();
  }
}

// --- Encoding and resampling -----------------------------------------------------

function canvasOf(pixels: ArtPixels) {
  const canvas = new OffscreenCanvas(pixels.width, pixels.height);
  canvas
    .getContext("2d")!
    .putImageData(
      new ImageData(pixels.data, pixels.width, pixels.height),
      0,
      0,
    );
  return canvas;
}

/** Encode through a 2D canvas, which holds premultiplied pixels. */
const encodeWithCanvas2d = (pixels: ArtPixels): Promise<Blob | null> =>
  canvasOf(pixels).convertToBlob({ type: "image/png" });

/**
 * Encode through a WebGL canvas told to hold straight alpha, so colour under
 * alpha 0 can reach the file. It is a canvas element because an
 * `OffscreenCanvas` premultiplies in `convertToBlob` whatever its context
 * holds; that leaves this encoder to the main thread.
 */
async function encodeWithWebgl(pixels: ArtPixels): Promise<Blob | null> {
  const { width, height } = pixels;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const gl = canvas.getContext("webgl2", {
    premultipliedAlpha: false,
    antialias: false,
    preserveDrawingBuffer: true,
  });
  if (!gl) return null;
  try {
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      width,
      height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array(pixels.data.buffer),
    );
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, gl.createFramebuffer());
    gl.framebufferTexture2D(
      gl.READ_FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0,
    );
    // Copy the texture to the canvas as it is. A texture's first row is the
    // canvas's bottom row, so the copy is flipped.
    gl.blitFramebuffer(
      0,
      0,
      width,
      height,
      0,
      height,
      width,
      0,
      gl.COLOR_BUFFER_BIT,
      gl.NEAREST,
    );
    return await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  } finally {
    // A page may hold only a few WebGL contexts at once.
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

const CANVAS_ENCODERS: Record<
  CanvasEncoder,
  (pixels: ArtPixels) => Promise<Blob | null>
> = { canvas2d: encodeWithCanvas2d, webgl: encodeWithWebgl };

/**
 * Encode with the JavaScript codec on the main thread and in the worker,
 * decode the worker's PNG back, and upload it as `<uploadPrefix>.js.png`.
 */
async function jsEncodeTrial(
  pixels: ArtPixels,
  worker: WorkerClient,
  uploadPrefix: string,
): Promise<JsEncodeTrial> {
  const mainStarted = performance.now();
  const mainPng = await encodePng(pixels);
  const mainMs = performance.now() - mainStarted;

  const forWorker = copyPixels(pixels);
  const stopWatching = watchMainThread();
  const roundTripStarted = performance.now();
  let mainThreadMaxGapMs = 0;
  const reply = await worker
    .run({ kind: "encodePng", image: forWorker })
    .finally(() => {
      mainThreadMaxGapMs = stopWatching();
    });
  const workerRoundTripMs = performance.now() - roundTripStarted;

  const decodeStarted = performance.now();
  const decoded = await decodePng(reply.png);
  const decodeMs = performance.now() - decodeStarted;
  await upload(`${uploadPrefix}.js.png`, reply.png);
  return {
    ms: reply.ms,
    pngBytes: reply.png.length,
    workerRoundTripMs,
    mainThreadMaxGapMs,
    mainMs,
    mainMatchesWorker: differingBytes(mainPng, reply.png) === 0,
    decodeMs,
    roundTripDifferingBytes: differingBytes(decoded.data, pixels.data),
  };
}

/** Encode with each encoder and upload `<uploadPrefix>.<encoder>.png`. */
async function encodeTrial(
  pixels: ArtPixels,
  worker: WorkerClient,
  uploadPrefix: string,
): Promise<EncodeTrial> {
  const trial: EncodeTrial = { canvas2d: null, webgl: null, js: null };
  for (const name of Object.keys(CANVAS_ENCODERS) as CanvasEncoder[]) {
    const started = performance.now();
    const blob = await CANVAS_ENCODERS[name](pixels);
    if (!blob) continue;
    trial[name] = { ms: performance.now() - started, pngBytes: blob.size };
    await upload(`${uploadPrefix}.${name}.png`, blob);
  }
  const streams = platformStreams();
  if (streams.compressionStream && streams.decompressionStream)
    trial.js = await jsEncodeTrial(pixels, worker, uploadPrefix);
  return trial;
}

/** Halve an image with the canvas's best smoothing. */
function halve(pixels: ArtPixels): ArtPixels & { ms: number } {
  const source = canvasOf(pixels);
  const width = Math.round(pixels.width / 2);
  const height = Math.round(pixels.height / 2);
  const started = performance.now();
  const context = new OffscreenCanvas(width, height).getContext("2d", {
    willReadFrequently: true,
  })!;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  return {
    data: new Uint8ClampedArray(data),
    width,
    height,
    ms: performance.now() - started,
  };
}

// --- The trial -------------------------------------------------------------------

/** Fix sharp's pixels on the main thread and in the worker, and time both. */
async function fixTrial(
  source: ArtPixels,
  worker: WorkerClient,
  uploadPrefix: string,
): Promise<FixTrial> {
  const main = fixPixels(copyPixels(source));

  const forWorker = copyPixels(source);
  const stopWatching = watchMainThread();
  const roundTripStarted = performance.now();
  let mainThreadMaxGapMs = 0;
  const reply = await worker
    .run({ kind: "fix", image: forWorker })
    .finally(() => {
      mainThreadMaxGapMs = stopWatching();
    });
  const workerRoundTripMs = performance.now() - roundTripStarted;

  await upload(`${uploadPrefix}.fixed.rgba`, main.image.data);
  return {
    background: main.background,
    mainMs: main.ms,
    removeBackgroundMs: main.removeBackgroundMs,
    alphaThresholdsMs: main.alphaThresholdsMs,
    bleedEdgesMs: main.bleedEdgesMs,
    workerMs: reply.ms,
    workerRoundTripMs,
    mainThreadMaxGapMs,
    workerDifferingBytes: differingBytes(reply.image.data, main.image.data),
    encodes: await encodeTrial(main.image, worker, `${uploadPrefix}.fixed`),
  };
}

async function imageTrial(
  image: ArtTrialImage,
  worker: WorkerClient,
  uploadUrl: string,
): Promise<ImageTrial> {
  const uploadPrefix = `${uploadUrl}/${image.key}`;
  const file = new Uint8Array(await fetchBytes(image.pngUrl));
  const sniffed = sniffImage(file);

  const canvasStarted = performance.now();
  const canvas = await decodeWithCanvas(file, sniffed.type);
  const canvasMs = performance.now() - canvasStarted;
  const decoderStarted = performance.now();
  const decoded = await decodeWithImageDecoder(file, sniffed.type);
  const decoderMs = performance.now() - decoderStarted;
  await upload(`${uploadPrefix}.canvas.rgba`, canvas.data);
  if (decoded) await upload(`${uploadPrefix}.imageDecoder.rgba`, decoded.data);

  let js: ImageTrial["decodes"]["js"] = null;
  if (sniffed.format === "png" && platformStreams().decompressionStream) {
    const jsStarted = performance.now();
    const main = await decodePng(file);
    const ms = performance.now() - jsStarted;
    const roundTripStarted = performance.now();
    const reply = await worker.run({ kind: "decodePng", file: file.slice() });
    const workerRoundTripMs = performance.now() - roundTripStarted;
    await upload(`${uploadPrefix}.js.rgba`, main.data);
    js = {
      width: main.width,
      height: main.height,
      ms,
      hadAlpha: main.hadAlpha,
      workerMs: reply.ms,
      workerRoundTripMs,
      workerDifferingBytes: differingBytes(reply.image.data, main.data),
    };
  }

  // Without a header this trial reads, any see-through pixel counts as alpha.
  const hadAlpha =
    sniffed.hadAlpha ??
    canvas.data.some((value, index) => index % 4 === 3 && value < 255);
  const described = (pixels: ArtPixels): DescribedPixels => ({
    data: pixels.data,
    width: pixels.width,
    height: pixels.height,
    format: sniffed.format,
    hadAlpha,
  });
  const main = checkPixels(described(canvas), image.budget);
  const checkStarted = performance.now();
  const workerReply = await worker.run({
    kind: "issues",
    image: described(copyPixels(canvas)),
    budget: image.budget,
  });
  const checkWorkerRoundTripMs = performance.now() - checkStarted;

  // The fixes, the encoder and the resampler all start from sharp's pixels,
  // so a decoding difference cannot show up in their results.
  const source: ArtPixels | null =
    image.fix || image.encode || image.resample
      ? {
          data: new Uint8ClampedArray(await fetchBytes(image.rgbaUrl)),
          width: image.width,
          height: image.height,
        }
      : null;
  let fix: ImageTrial["fix"] = null;
  if (source && image.fix) fix = await fixTrial(source, worker, uploadPrefix);
  let encode: ImageTrial["encode"] = null;
  if (source && image.encode)
    encode = await encodeTrial(source, worker, `${uploadPrefix}.encoded`);
  let resample: ImageTrial["resample"] = null;
  if (source && image.resample) {
    const half = halve(source);
    await upload(`${uploadPrefix}.half.rgba`, half.data);
    resample = { width: half.width, height: half.height, ms: half.ms };
  }

  return {
    key: image.key,
    format: sniffed.format,
    hadAlpha,
    decodes: {
      canvas: { width: canvas.width, height: canvas.height, ms: canvasMs },
      imageDecoder: decoded && {
        width: decoded.width,
        height: decoded.height,
        ms: decoderMs,
        frameFormat: decoded.frameFormat,
      },
      js,
    },
    issues: {
      main: main.issues,
      worker: workerReply.issues,
      imageDecoder:
        decoded && checkPixels(described(decoded), image.budget).issues,
    },
    checkMainMs: main.ms,
    checkWorkerRoundTripMs,
    fix,
    encode,
    resample,
  };
}

async function run(request: ArtTrialRequest): Promise<ArtTrialResult> {
  const worker = createWorkerClient();
  try {
    // The first request starts the worker; a one-pixel check adds nothing.
    const workerStarted = performance.now();
    await worker.run({
      kind: "issues",
      image: {
        data: new Uint8ClampedArray(4),
        width: 1,
        height: 1,
        format: "png",
        hadAlpha: true,
      },
      budget: null,
    });
    const workerStartMs = performance.now() - workerStarted;
    const images: ImageTrial[] = [];
    for (const image of request.images)
      images.push(await imageTrial(image, worker, request.uploadUrl));
    return {
      userAgent: navigator.userAgent,
      hasImageDecoder: typeof ImageDecoder !== "undefined",
      streams: {
        page: platformStreams(),
        worker: await worker.run({ kind: "streams" }),
      },
      workerStartMs,
      images,
    };
  } finally {
    worker.dispose();
  }
}

declare global {
  interface Window {
    runArtTrial: (request: ArtTrialRequest) => Promise<ArtTrialResult>;
    artTrialReady: boolean;
  }
}

window.runArtTrial = run;
window.artTrialReady = true;
