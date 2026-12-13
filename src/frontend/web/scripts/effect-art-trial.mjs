import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { chromium } from "playwright";
import sharp from "sharp";
import { createServer } from "vite";

import {
  DEFAULT_CLEAR_BELOW,
  DEFAULT_OPAQUE_FROM,
  EffectAssetError,
  applyAlphaThresholds,
  bleedEdges,
  pixelIssues,
  removeBackground,
} from "./effect-art-pixels.mjs";
import { PngError, decodePng, encodePng } from "./effect-art-png.mjs";
import { BUDGETS, checkImage, readRgba } from "./effect-assets.mjs";
import { budgetForDefinition } from "./effect-check.mjs";

/**
 * Whether a page and a Web Worker can run `effects:assets`' art checks and
 * fixes, measured in headless Chromium against sharp in Node. Prints one JSON
 * object.
 *
 *   node scripts/effect-art-trial.mjs [--gl swiftshader|gpu]
 *
 * It takes Included Avatar Effect art spread by file size, each with the
 * budget `effects check` holds it to, and faulty images it builds itself
 * (art on flat white, on a checkerboard, with wide margins, with generator
 * alpha noise, and at 2048 px), and reports:
 *
 * - **decode:** how far the pixels a page decodes (2D canvas, WebCodecs
 *   `ImageDecoder`, the JavaScript codec of `effect-art-png.mjs`) are from
 *   sharp's;
 * - **findings:** whether `pixelIssues` in the page and the worker reports
 *   what `checkImage` reports here, file size and dimension limits aside;
 * - **fixes:** whether the pixel fixes give the same bytes in the page, the
 *   worker and Node from the same RGBA, and how long they take;
 * - **encodes:** the size of a PNG the page encodes (through a 2D canvas,
 *   through a WebGL canvas holding straight alpha, and with the JavaScript
 *   codec in a worker) beside sharp's, how long the codec takes, and whether
 *   each keeps the colour `fix` bleeds into fully transparent pixels;
 * - **formats:** whether the JavaScript codec reads each kind of PNG as sharp
 *   does, here in Node, and refuses the kinds it does not read;
 * - **resamples:** how far a canvas `drawImage` at half size is from sharp's
 *   lanczos3.
 */
const webRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = path.resolve(webRoot, "../../..");
const includedEffectDir = path.join(repoRoot, "content/included/vfx/avatar");

/** The largest result the page may upload: 2048 × 2048 RGBA, with headroom. */
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

/** Codes `checkImage` adds from the file's size, which pixels do not show. */
const SIZE_CODES = new Set([
  "dimension_limit",
  "bytes_limit",
  "budget_dimension",
  "budget_bytes",
]);

/** Chromium flags for the software renderer or the machine's GPU. */
function glArguments(gl) {
  if (gl === "swiftshader")
    return ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"];
  // Headless Chromium on macOS draws on the GPU only through Metal.
  return process.platform === "darwin" ? ["--use-angle=metal"] : [];
}

const round = (value) => Math.round(value * 10) / 10;

// --- Test images -------------------------------------------------------------

/** Every Included Avatar Effect image with its effect's budget, by file size. */
async function includedArt() {
  const entries = [];
  for (const slug of await readdir(includedEffectDir)) {
    const folder = path.join(includedEffectDir, slug);
    const names = await readdir(folder).catch(() => []);
    let definition;
    for (const name of names.filter((name) => name.endsWith(".json"))) {
      const descriptor = JSON.parse(
        await readFile(path.join(folder, name), "utf8"),
      );
      if (descriptor?.content_type === "avatar_effect")
        ({ definition } = descriptor);
    }
    if (!definition) continue;
    for (const name of names.filter((name) => /\.(png|webp)$/i.test(name))) {
      const png = await readFile(path.join(folder, name));
      entries.push({
        id: `${slug}/${name}`,
        kind: "included",
        png,
        budget: budgetForDefinition(definition),
      });
    }
  }
  return entries.sort(
    (a, b) => a.png.length - b.png.length || a.id.localeCompare(b.id),
  );
}

/**
 * Included Avatar Effect images, each with its effect's budget: `selection`
 * of them spread by file size from smallest to largest, or the ones it names
 * as `<effect folder>/<file>`.
 */
export async function includedArtSpread(selection) {
  const entries = await includedArt();
  if (Array.isArray(selection))
    return selection.map((id) => {
      const entry = entries.find((candidate) => candidate.id === id);
      if (!entry) throw new Error(`No Included Avatar Effect image ${id}.`);
      return entry;
    });
  // Some effects share one image; a file of the same size is taken once.
  const distinct = entries.filter(
    (entry, index) => entry.png.length !== entries[index - 1]?.png.length,
  );
  const picked = new Set();
  for (let index = 0; index < selection && distinct.length; index += 1)
    picked.add(
      distinct[
        Math.round((index * (distinct.length - 1)) / Math.max(1, selection - 1))
      ],
    );
  return [...picked];
}

/**
 * Stand-in art as straight RGBA: an orange disc with a dark outline and an
 * antialiased edge on a transparent square, `alpha` at its most opaque.
 */
function discArt(size, { alpha = 255 } = {}) {
  const data = Buffer.alloc(size * size * 4);
  const centre = (size - 1) / 2;
  const outer = size * 0.45;
  const inner = outer - Math.max(2, size * 0.03);
  const coverage = (radius, distance) =>
    Math.min(1, Math.max(0, radius - distance + 0.5));
  for (let y = 0; y < size; y += 1)
    for (let x = 0; x < size; x += 1) {
      const distance = Math.hypot(x - centre, y - centre);
      const visible = coverage(outer, distance);
      if (visible === 0) continue;
      const fill = coverage(inner, distance);
      data.set(
        [
          Math.round(40 + 215 * fill),
          Math.round(30 + 110 * fill),
          Math.round(60 - 60 * fill),
          Math.round(alpha * visible),
        ],
        (y * size + x) * 4,
      );
    }
  return data;
}

const rawRgba = (data, size) =>
  sharp(data, { raw: { width: size, height: size, channels: 4 } });

/** Art on a flat white backdrop with no alpha channel. */
const onWhite = (size) =>
  rawRgba(discArt(size), size)
    .flatten({ background: "#ffffff" })
    .png()
    .toBuffer();

/**
 * One clean image and the faults `effects:assets check` exists to find, as
 * PNGs. Every fault but the clean image is also fixed in the trial.
 */
export async function seededImages() {
  const size = 1024;
  // The checkerboard generators paint for transparency: two light greys.
  const square = 16;
  const checkerboard = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y += 1)
    for (let x = 0; x < size; x += 1)
      checkerboard.fill(
        (Math.floor(x / square) + Math.floor(y / square)) % 2 ? 204 : 255,
        (y * size + x) * 3,
        (y * size + x) * 3 + 3,
      );
  // Generator alpha: "opaque" art at alpha 252 and faint specks around it.
  const noisy = discArt(size, { alpha: 252 });
  for (let index = 0; index < size * size; index += 23)
    if (noisy[index * 4 + 3] === 0) noisy.set([128, 128, 128, 2], index * 4);
  const art = 384;
  const margin = (size - art) / 2;
  const images = {
    clean: await rawRgba(discArt(512), 512).png().toBuffer(),
    "white-background": await onWhite(size),
    checkerboard: await sharp(checkerboard, {
      raw: { width: size, height: size, channels: 3 },
    })
      .composite([
        { input: await rawRgba(discArt(size), size).png().toBuffer() },
      ])
      .png()
      .toBuffer(),
    "wide-margins": await rawRgba(discArt(art), art)
      .extend({
        top: margin,
        bottom: margin,
        left: margin,
        right: margin,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .png()
      .toBuffer(),
    "alpha-noise": await rawRgba(noisy, size).png().toBuffer(),
    "white-background-2048": await onWhite(2048),
  };
  return Object.entries(images).map(([id, png]) => ({
    id,
    kind: "seeded",
    png,
    budget: { name: "landmark", ...BUDGETS.landmark },
    fix: id !== "clean",
  }));
}

/**
 * A PNG written by hand from unfiltered rows of packed samples, for the
 * kinds sharp does not write. `transparency` is the data of a `tRNS` chunk.
 */
function handWrittenPng({
  width,
  height,
  bitDepth,
  colourType,
  rows,
  transparency,
}) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length, 0);
    frame.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([bitDepth, colourType, 0, 0, 0], 8);
  const stride = rows.length / height;
  const filtered = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1)
    filtered.set(
      rows.subarray(y * stride, (y + 1) * stride),
      y * (stride + 1) + 1,
    );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    ...(transparency ? [chunk("tRNS", Buffer.from(transparency))] : []),
    chunk("IDAT", deflateSync(filtered)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * The JavaScript codec against sharp on each kind of PNG, in Node: the kinds
 * it reads must give sharp's pixels, and the kinds it does not read (16-bit,
 * interlaced, damaged) must be refused with a `PngError`.
 */
export async function pngFormatChecks() {
  const size = 64;
  const pattern = Buffer.alloc(size * size * 4);
  for (let index = 0; index < size * size; index += 1)
    pattern.set(
      [
        index % 251,
        (index * 7) % 256,
        (index * 13) % 256,
        index % 3 === 0 ? 0 : (index * 5) % 256,
      ],
      index * 4,
    );
  const art = () => rawRgba(pattern, size);
  // Rows of every sample value in turn, packed `bitDepth` bits a pixel.
  const packed = (bitDepth, channels = 1) => {
    const rows = Buffer.alloc(
      Math.ceil((size * channels * bitDepth) / 8) * size,
    );
    const perByte = 8 / bitDepth;
    for (let index = 0; index < rows.length; index += 1) {
      let byte = 0;
      for (let pixel = 0; pixel < perByte; pixel += 1)
        byte =
          (byte << bitDepth) | ((index * perByte + pixel) % (1 << bitDepth));
      rows[index] = bitDepth === 8 ? (index * 3) % 256 : byte;
    }
    return { width: size, height: size, bitDepth, rows };
  };
  const rgb = await art().removeAlpha().png().toBuffer();
  const damaged = Buffer.from(rgb);
  damaged[damaged.length - 20] ^= 1;
  const readable = {
    rgba: await art().png().toBuffer(),
    rgb,
    greyscale: await art().removeAlpha().toColourspace("b-w").png().toBuffer(),
    "greyscale-alpha": await art().toColourspace("b-w").png().toBuffer(),
    "palette-8-bit": await art().png({ palette: true }).toBuffer(),
    "palette-4-bit": await art().png({ palette: true, colours: 16 }).toBuffer(),
    "palette-1-bit": await art()
      .removeAlpha()
      .png({ palette: true, colours: 2 })
      .toBuffer(),
    "greyscale-4-bit": handWrittenPng({ ...packed(4), colourType: 0 }),
    "greyscale-2-bit": handWrittenPng({ ...packed(2), colourType: 0 }),
    "greyscale-1-bit": handWrittenPng({ ...packed(1), colourType: 0 }),
    "greyscale-colour-key": handWrittenPng({
      ...packed(8),
      colourType: 0,
      transparency: [0, 3],
    }),
    "rgb-colour-key": handWrittenPng({
      ...packed(8, 3),
      colourType: 2,
      transparency: [0, 0, 0, 3, 0, 6],
    }),
  };
  const refused = {
    "16-bit": await art().toColourspace("rgb16").png().toBuffer(),
    interlaced: await art().png({ progressive: true }).toBuffer(),
    "damaged-crc": damaged,
    truncated: rgb.subarray(0, 60),
    "not-a-png": Buffer.from("not a PNG file at all"),
  };
  const checks = [];
  for (const [name, png] of [
    ...Object.entries(readable),
    ...Object.entries(refused),
  ]) {
    const check = {
      name,
      // As the file's header says: bit depth, colour type, interlacing.
      header: name === "not-a-png" ? null : [png[24], png[25], png[28]],
      expected: name in readable ? "exact" : "refused",
    };
    try {
      const decoded = await decodePng(png);
      const sharpPixels = await readRgba(png);
      check.result = isExact(compareRgba(sharpPixels.data, decoded.data))
        ? "exact"
        : "differs";
      check.hadAlphaMatchesSharp = decoded.hadAlpha === sharpPixels.hadAlpha;
    } catch (error) {
      if (!(error instanceof PngError)) throw error;
      check.result = "refused";
      check.message = error.message;
    }
    check.ok =
      check.result === check.expected && check.hadAlphaMatchesSharp !== false;
    checks.push(check);
  }
  return checks;
}

// --- Comparisons ---------------------------------------------------------------

/**
 * The bands of reference alpha that colour is compared in. A premultiplying
 * canvas loses more colour the fainter a pixel is, and `fix` clears alpha
 * below `DEFAULT_CLEAR_BELOW` anyway.
 */
const ALPHA_BANDS = [
  { name: "alpha255", from: 255 },
  { name: "alpha128to254", from: 128 },
  { name: `alpha${DEFAULT_CLEAR_BELOW}to127`, from: DEFAULT_CLEAR_BELOW },
  { name: `alpha1to${DEFAULT_CLEAR_BELOW - 1}`, from: 1 },
  { name: "alpha0", from: 0 },
];
const BAND_NAMES = ALPHA_BANDS.map((band) => band.name);

/**
 * How far `candidate` RGBA is from `reference` RGBA of the same size: alpha
 * on its own, then colour for each band of reference alpha, as the largest
 * and the mean of each pixel's largest channel difference. `alpha0.coloured`
 * counts the fully transparent reference pixels that hold a colour.
 */
export function compareRgba(reference, candidate) {
  if (reference.length !== candidate.length) return { sameSize: false };
  const bands = ALPHA_BANDS.map(() => ({
    pixels: 0,
    differingPixels: 0,
    rgbMaxDifference: 0,
    total: 0,
  }));
  const bandOf = new Uint8Array(256);
  for (let alpha = 0; alpha < 256; alpha += 1)
    bandOf[alpha] = ALPHA_BANDS.findIndex((band) => alpha >= band.from);
  const alpha = { differingPixels: 0, maxDifference: 0 };
  let coloured = 0;
  for (let offset = 0; offset < reference.length; offset += 4) {
    const referenceAlpha = reference[offset + 3];
    const alphaDifference = Math.abs(referenceAlpha - candidate[offset + 3]);
    if (alphaDifference) {
      alpha.differingPixels += 1;
      if (alphaDifference > alpha.maxDifference)
        alpha.maxDifference = alphaDifference;
    }
    const band = bands[bandOf[referenceAlpha]];
    band.pixels += 1;
    const difference = Math.max(
      Math.abs(reference[offset] - candidate[offset]),
      Math.abs(reference[offset + 1] - candidate[offset + 1]),
      Math.abs(reference[offset + 2] - candidate[offset + 2]),
    );
    if (difference) {
      band.differingPixels += 1;
      band.total += difference;
      if (difference > band.rgbMaxDifference)
        band.rgbMaxDifference = difference;
    }
    if (
      referenceAlpha === 0 &&
      (reference[offset] || reference[offset + 1] || reference[offset + 2])
    )
      coloured += 1;
  }
  const result = { sameSize: true, alpha };
  for (const [index, { total, ...band }] of bands.entries())
    result[BAND_NAMES[index]] = {
      ...band,
      rgbMeanDifference: thousandths(band.pixels ? total / band.pixels : 0),
    };
  result.alpha0.coloured = coloured;
  return result;
}

/** Whether a comparison found the same alpha and colour in every pixel. */
const isExact = (compared) =>
  compared.sameSize &&
  compared.alpha.differingPixels === 0 &&
  BAND_NAMES.every((band) => compared[band].differingPixels === 0);

const thousandths = (value) => Math.round(value * 1000) / 1000;

/**
 * Mean and largest per-channel difference between two resampled images: over
 * every channel as stored, over alpha, over colour weighted by alpha
 * (premultiplied, which is what shows on screen), and over the colour of
 * pixels opaque in both.
 */
export function channelDifference(a, b) {
  if (a.length !== b.length) return { sameSize: false };
  let total = 0;
  let max = 0;
  let alphaTotal = 0;
  let alphaMax = 0;
  let premultipliedTotal = 0;
  let premultipliedMax = 0;
  let opaqueTotal = 0;
  let opaqueMax = 0;
  let opaquePixels = 0;
  for (let offset = 0; offset < a.length; offset += 4) {
    const alphaA = a[offset + 3];
    const alphaB = b[offset + 3];
    const opaque = alphaA === 255 && alphaB === 255;
    if (opaque) opaquePixels += 1;
    const alphaDifference = Math.abs(alphaA - alphaB);
    total += alphaDifference;
    alphaTotal += alphaDifference;
    if (alphaDifference > alphaMax) alphaMax = alphaDifference;
    for (let channel = 0; channel < 3; channel += 1) {
      const valueA = a[offset + channel];
      const valueB = b[offset + channel];
      const difference = Math.abs(valueA - valueB);
      total += difference;
      if (difference > max) max = difference;
      const premultiplied = Math.abs(valueA * alphaA - valueB * alphaB) / 255;
      premultipliedTotal += premultiplied;
      if (premultiplied > premultipliedMax) premultipliedMax = premultiplied;
      if (opaque) {
        opaqueTotal += difference;
        if (difference > opaqueMax) opaqueMax = difference;
      }
    }
  }
  const pixels = a.length / 4;
  return {
    sameSize: true,
    mean: thousandths(total / a.length),
    max: Math.max(max, alphaMax),
    alphaMean: thousandths(alphaTotal / pixels),
    alphaMax,
    premultipliedRgbMean: thousandths(premultipliedTotal / (pixels * 3)),
    premultipliedRgbMax: thousandths(premultipliedMax),
    opaquePixels,
    opaqueRgbMean: thousandths(
      opaquePixels ? opaqueTotal / (opaquePixels * 3) : 0,
    ),
    opaqueRgbMax: opaqueMax,
  };
}

/** The pixel steps of `effects:assets fix` on a copy, as the page runs them. */
function fixInNode({ data, width, height }) {
  const image = { data: Buffer.from(data), width, height };
  const started = performance.now();
  let background = null;
  try {
    background = removeBackground(image);
  } catch (error) {
    // Art already on a transparent background has no backdrop to remove.
    if (!(error instanceof EffectAssetError)) throw error;
  }
  applyAlphaThresholds(image, DEFAULT_CLEAR_BELOW, DEFAULT_OPAQUE_FROM);
  bleedEdges(image);
  return { image, background, ms: performance.now() - started };
}

/** Encode RGBA as `effects:assets fix` does. */
const sharpPng = ({ data, width, height }) =>
  sharp(data, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();

// --- The page ------------------------------------------------------------------

/**
 * Serve `inputs` to the page at `/trial-data/in/<name>` and keep what it PUTs
 * to `/trial-data/out/<name>` in `uploads`, both in memory.
 */
function trialData(inputs, uploads) {
  return {
    name: "effect-art-trial-data",
    configureServer(server) {
      server.middlewares.use("/trial-data", (request, response, next) => {
        const [, direction, name] =
          /^\/(in|out)\/([\w.-]+)$/.exec(request.url ?? "") ?? [];
        if (direction === "in" && request.method === "GET") {
          const body = inputs.get(name);
          if (!body) {
            response.statusCode = 404;
            response.end();
            return;
          }
          response.setHeader("Content-Type", "application/octet-stream");
          response.end(body);
          return;
        }
        if (direction === "out" && request.method === "PUT") {
          const chunks = [];
          let bytes = 0;
          request.on("data", (chunk) => {
            bytes += chunk.length;
            if (bytes <= MAX_UPLOAD_BYTES) chunks.push(chunk);
          });
          request.on("end", () => {
            if (bytes > MAX_UPLOAD_BYTES) {
              response.statusCode = 413;
            } else {
              uploads.set(name, Buffer.concat(chunks));
              response.statusCode = 204;
            }
            response.end();
          });
          return;
        }
        next();
      });
    },
  };
}

/** Run the trial page in headless Chromium and return what it measured. */
async function runPage(request, inputs, uploads, gl) {
  const server = await createServer({
    configFile: false,
    root: webRoot,
    publicDir: false,
    logLevel: "error",
    cacheDir: path.join(webRoot, "node_modules/.vite-effect-art-trial"),
    plugins: [trialData(inputs, uploads)],
    optimizeDeps: {
      entries: [
        path.join(webRoot, "scripts/effect-trial/art.ts"),
        path.join(webRoot, "scripts/effect-trial/art-worker.ts"),
      ],
    },
    worker: { format: "es" },
    server: { host: "127.0.0.1", port: 0, fs: { allow: [webRoot] } },
  });
  let browser;
  try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = await chromium.launch({ headless: true, args: glArguments(gl) });
    const page = await browser.newPage();
    const errors = [];
    // Any page error (including a failed module import) ends the wait early.
    const pageError = new Promise((_, reject) =>
      page.on("pageerror", (error) => {
        errors.push(error.message);
        reject(error);
      }),
    );
    pageError.catch(() => undefined);
    await page.goto(`${origin}/scripts/effect-trial/art.html`);
    await Promise.race([
      page.waitForFunction(() => window.artTrialReady === true, null, {
        timeout: 120_000,
      }),
      pageError,
    ]);
    const result = await Promise.race([
      page.evaluate((trial) => window.runArtTrial(trial), {
        images: request.map((image) => ({
          ...image,
          pngUrl: `${origin}/trial-data/in/${image.key}.png`,
          rgbaUrl: `${origin}/trial-data/in/${image.key}.rgba`,
        })),
        uploadUrl: `${origin}/trial-data/out`,
      }),
      pageError,
    ]);
    if (errors.length) throw new Error(errors.join("\n"));
    return result;
  } finally {
    await browser?.close();
    await server.close();
  }
}

/**
 * The page's PNG encoders: a 2D canvas, a WebGL canvas with straight alpha,
 * and the JavaScript codec (in the worker).
 */
const PNG_ENCODERS = ["canvas2d", "webgl", "js"];

/**
 * What only the JavaScript codec reports about a PNG it wrote in the page's
 * worker: the worker's and main thread's times, whether the page decoded the
 * file back to the pixels given, and the same encode and decode here in Node.
 */
async function jsEncodeReport(trial, png, given) {
  const started = performance.now();
  const nodePng = await encodePng(given);
  const nodeEncodeMs = performance.now() - started;
  const exactlyGiven = async (file) =>
    isExact(compareRgba(given.data, (await decodePng(file)).data));
  return {
    workerRoundTripMs: round(trial.workerRoundTripMs),
    mainThreadMaxGapMs: round(trial.mainThreadMaxGapMs),
    mainEncodeMs: round(trial.mainMs),
    mainMatchesWorker: trial.mainMatchesWorker,
    pageDecodeMs: round(trial.decodeMs),
    pageRoundTripExact: trial.roundTripDifferingBytes === 0,
    nodeEncodeMs: round(nodeEncodeMs),
    nodeBytes: nodePng.length,
    nodeRoundTripExact: await exactlyGiven(nodePng),
    nodeDecodesPagePngExact: await exactlyGiven(png),
  };
}

const codes = (issues) => issues.map((issue) => issue.code);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Run the trial and return its report. `included` is how many Included
 * Avatar Effect images to take (0 for only the seeded images) or a list of
 * them as `<effect folder>/<file>`; `gl` is the renderer Chromium draws with.
 */
export async function runArtTrial({ gl = "swiftshader", included = 12 } = {}) {
  const sources = [
    ...(await includedArtSpread(included)),
    ...(await seededImages()),
  ];
  const inputs = new Map();
  const uploads = new Map();
  const prepared = [];
  for (const [index, source] of sources.entries()) {
    const key =
      source.kind === "seeded"
        ? `seeded-${source.id}`
        : `included-${String(index).padStart(2, "0")}`;
    const pixels = await readRgba(source.png);
    const node = await checkImage(source.png, { budget: source.budget });
    const started = performance.now();
    const nodePixelIssues = pixelIssues(pixels, source.budget);
    const nodeCheckMs = performance.now() - started;
    const decodeStarted = performance.now();
    const decoded = await decodePng(source.png);
    const nodeDecodeMs = performance.now() - decodeStarted;
    inputs.set(`${key}.png`, source.png);
    inputs.set(`${key}.rgba`, pixels.data);
    prepared.push({
      ...source,
      key,
      pixels,
      nodeCheckMs,
      // The JavaScript codec here in Node, against sharp.
      nodeDecode: {
        ms: nodeDecodeMs,
        exact: isExact(compareRgba(pixels.data, decoded.data)),
        hadAlpha: decoded.hadAlpha,
      },
      // What `checkImage` reports, less what only the file's size shows.
      nodeIssues: node.issues.filter((issue) => !SIZE_CODES.has(issue.code)),
      nodePixelIssues,
    });
  }
  // Halve three 1024 px images: Included art first, then seeded art with alpha.
  const resampled = new Set(
    prepared
      .filter(
        ({ pixels, kind, id }) =>
          Math.max(pixels.width, pixels.height) === 1024 &&
          (kind === "included" ||
            id === "wide-margins" ||
            id === "alpha-noise"),
      )
      .slice(0, 3)
      .map(({ key }) => key),
  );

  const page = await runPage(
    prepared.map(({ key, pixels, budget, kind, fix }) => ({
      key,
      width: pixels.width,
      height: pixels.height,
      budget,
      fix: Boolean(fix),
      encode: kind === "included",
      resample: resampled.has(key),
    })),
    inputs,
    uploads,
    gl,
  );

  /**
   * For each of the page's encoders: its PNG's size, how far the pixels sharp
   * reads back from it are from the pixels it was given, and sharp's size for
   * those read-back pixels (an encoder that drops hidden colour has less to
   * store).
   */
  const encodeReports = async (trial, uploadPrefix, given) => {
    const reports = {};
    for (const encoder of PNG_ENCODERS) {
      if (!trial[encoder]) {
        reports[encoder] = null;
        continue;
      }
      const png = uploads.get(`${uploadPrefix}.${encoder}.png`);
      const reread = await readRgba(png);
      const compared = compareRgba(given.data, reread.data);
      reports[encoder] = {
        encodeMs: round(trial[encoder].ms),
        bytes: png.length,
        sharpBytesForItsPixels: (await sharpPng(reread)).length,
        // Whether sharp reads the file back to the pixels given.
        exact: isExact(compared),
        ...(encoder === "js" ? await jsEncodeReport(trial.js, png, given) : {}),
        ...compared,
      };
    }
    return reports;
  };

  const images = [];
  const fixes = [];
  const encodes = [];
  const resamples = [];
  for (const [index, source] of prepared.entries()) {
    const { key, id, kind, pixels, budget } = source;
    const trial = page.images[index];
    const { width, height } = pixels;
    const decodeReport = (name, extra = () => ({})) => {
      const decode = trial.decodes[name];
      if (!decode) return null;
      const compared = compareRgba(
        pixels.data,
        uploads.get(`${key}.${name}.rgba`),
      );
      return {
        ms: round(decode.ms),
        frameFormat: decode.frameFormat,
        sameDimensions: decode.width === width && decode.height === height,
        exact: isExact(compared),
        ...extra(decode),
        ...compared,
      };
    };
    images.push({
      id,
      kind,
      width,
      height,
      fileBytes: source.png.length,
      budget: budget.name,
      headerMatchesSharp:
        trial.format === pixels.format && trial.hadAlpha === pixels.hadAlpha,
      decode: {
        canvas: decodeReport("canvas"),
        imageDecoder: decodeReport("imageDecoder"),
        js: decodeReport("js", (decode) => ({
          hadAlphaMatchesSharp: decode.hadAlpha === pixels.hadAlpha,
          workerMs: round(decode.workerMs),
          workerRoundTripMs: round(decode.workerRoundTripMs),
          workerMatchesMain: decode.workerDifferingBytes === 0,
          nodeMs: round(source.nodeDecode.ms),
          nodeExact: source.nodeDecode.exact,
          nodeHadAlphaMatchesSharp:
            source.nodeDecode.hadAlpha === pixels.hadAlpha,
        })),
      },
      findings: {
        node: codes(source.nodeIssues),
        page: codes(trial.issues.main),
        worker: codes(trial.issues.worker),
        imageDecoder:
          trial.issues.imageDecoder && codes(trial.issues.imageDecoder),
        // Whole issues, messages included, against `checkImage`'s.
        pageMatchesNode: same(trial.issues.main, source.nodeIssues),
        workerMatchesNode: same(trial.issues.worker, source.nodeIssues),
        imageDecoderMatchesNode:
          trial.issues.imageDecoder &&
          same(trial.issues.imageDecoder, source.nodeIssues),
        // `pixelIssues` here is `checkImage` less the size codes.
        nodePixelIssuesMatchCheckImage: same(
          source.nodePixelIssues,
          source.nodeIssues,
        ),
      },
      checkMs: {
        node: round(source.nodeCheckMs),
        main: round(trial.checkMainMs),
        workerRoundTrip: round(trial.checkWorkerRoundTripMs),
      },
    });

    if (trial.fix) {
      const node = fixInNode(pixels);
      fixes.push({
        id,
        width,
        height,
        background: trial.fix.background,
        nodeBackground: node.background,
        pageMatchesNode: node.image.data.equals(
          uploads.get(`${key}.fixed.rgba`),
        ),
        workerMatchesPage: trial.fix.workerDifferingBytes === 0,
        ms: {
          node: round(node.ms),
          main: round(trial.fix.mainMs),
          mainRemoveBackground: round(trial.fix.removeBackgroundMs),
          mainAlphaThresholds: round(trial.fix.alphaThresholdsMs),
          mainBleedEdges: round(trial.fix.bleedEdgesMs),
          worker: round(trial.fix.workerMs),
          workerRoundTrip: round(trial.fix.workerRoundTripMs),
          mainThreadMaxGap: round(trial.fix.mainThreadMaxGapMs),
        },
        sharpBytes: (await sharpPng(node.image)).length,
        png: await encodeReports(trial.fix.encodes, `${key}.fixed`, node.image),
      });
    }

    if (trial.encode) {
      const budgetBytes = budget.maxKiB * 1024;
      const sharpBytes = (await sharpPng(pixels)).length;
      const png = await encodeReports(trial.encode, `${key}.encoded`, pixels);
      encodes.push({
        id,
        width,
        height,
        budget: budget.name,
        budgetBytes,
        fileBytes: source.png.length,
        sharpBytes,
        overBudget: {
          file: source.png.length > budgetBytes,
          sharp: sharpBytes > budgetBytes,
          ...Object.fromEntries(
            PNG_ENCODERS.map((encoder) => [
              encoder,
              png[encoder] && png[encoder].bytes > budgetBytes,
            ]),
          ),
        },
        png,
      });
    }

    if (trial.resample) {
      const target = {
        width: trial.resample.width,
        height: trial.resample.height,
      };
      const { data } = await sharp(pixels.data, {
        raw: { width, height, channels: 4 },
      })
        .resize({ ...target, fit: "fill", kernel: "lanczos3" })
        .raw()
        .toBuffer({ resolveWithObject: true });
      resamples.push({
        id,
        from: { width, height },
        to: target,
        canvasMs: round(trial.resample.ms),
        ...channelDifference(data, uploads.get(`${key}.half.rgba`)),
      });
    }
  }

  const count = (items, test) => items.filter(test).length;
  const total = (items, read) =>
    items.reduce((sum, item) => sum + read(item), 0);
  const hidesColour = (compared) => compared?.alpha0?.coloured > 0;
  const keepsHiddenColour = (compared) =>
    hidesColour(compared) && compared.alpha0.differingPixels === 0;
  const encoderSummary = (reports, extra = () => ({})) =>
    Object.fromEntries(
      PNG_ENCODERS.map((encoder) => {
        const encoded = reports
          .map((report) => report.png[encoder])
          .filter(Boolean);
        return [
          encoder,
          {
            images: encoded.length,
            bytes: total(encoded, (png) => png.bytes),
            sharpBytesForItsPixels: total(
              encoded,
              (png) => png.sharpBytesForItsPixels,
            ),
            exact: count(encoded, (png) => png.exact),
            // Images with colour under alpha 0, and those whose PNG kept it.
            withHiddenColour: count(encoded, hidesColour),
            keptHiddenColour: count(encoded, keepsHiddenColour),
            ...(encoder === "js"
              ? {
                  pageRoundTripExact: count(
                    encoded,
                    (png) => png.pageRoundTripExact,
                  ),
                  mainMatchesWorker: count(
                    encoded,
                    (png) => png.mainMatchesWorker,
                  ),
                  nodeBytes: total(encoded, (png) => png.nodeBytes),
                  nodeRoundTripExact: count(
                    encoded,
                    (png) => png.nodeRoundTripExact,
                  ),
                }
              : {}),
            ...extra(encoder),
          },
        ];
      }),
    );
  const decodeSummary = (name) => {
    const decoded = images.map((image) => image.decode[name]).filter(Boolean);
    const worst = (read) => Math.max(0, ...decoded.map(read));
    return {
      images: decoded.length,
      exact: count(decoded, (decode) => decode.exact),
      alphaExact: count(
        decoded,
        (decode) => decode.alpha?.differingPixels === 0,
      ),
      alphaMaxDifference: worst((decode) => decode.alpha?.maxDifference ?? 0),
      // The worst colour difference over the images, by reference alpha.
      rgbMaxDifference: Object.fromEntries(
        BAND_NAMES.map((band) => [
          band,
          worst((decode) => decode[band]?.rgbMaxDifference ?? 0),
        ]),
      ),
      // Images with colour under alpha 0, and those that kept it.
      withHiddenColour: count(decoded, hidesColour),
      keptHiddenColour: count(decoded, keepsHiddenColour),
      ...(name === "js"
        ? {
            workerMatchesMain: count(
              decoded,
              (decode) => decode.workerMatchesMain,
            ),
            nodeExact: count(decoded, (decode) => decode.nodeExact),
          }
        : {}),
    };
  };
  const formats = await pngFormatChecks();
  return {
    gl,
    userAgent: page.userAgent,
    hasImageDecoder: page.hasImageDecoder,
    streams: page.streams,
    workerStartMs: round(page.workerStartMs),
    summary: {
      images: images.length,
      decode: {
        canvas: decodeSummary("canvas"),
        imageDecoder: decodeSummary("imageDecoder"),
        js: decodeSummary("js"),
      },
      formats: {
        checked: formats.length,
        ok: count(formats, (check) => check.ok),
      },
      findings: {
        pageMatchesNode: count(
          images,
          (image) => image.findings.pageMatchesNode,
        ),
        workerMatchesNode: count(
          images,
          (image) => image.findings.workerMatchesNode,
        ),
        imageDecoderMatchesNode: count(
          images,
          (image) => image.findings.imageDecoderMatchesNode,
        ),
      },
      fixes: {
        images: fixes.length,
        pageMatchesNode: count(fixes, (fix) => fix.pageMatchesNode),
        workerMatchesPage: count(fixes, (fix) => fix.workerMatchesPage),
        sharpBytes: total(fixes, (fix) => fix.sharpBytes),
        png: encoderSummary(fixes),
      },
      encodes: {
        images: encodes.length,
        fileBytes: total(encodes, (encode) => encode.fileBytes),
        sharpBytes: total(encodes, (encode) => encode.sharpBytes),
        overBudget: {
          file: count(encodes, (encode) => encode.overBudget.file),
          sharp: count(encodes, (encode) => encode.overBudget.sharp),
        },
        png: encoderSummary(encodes, (encoder) => ({
          overBudget: count(encodes, (encode) => encode.overBudget[encoder]),
        })),
      },
    },
    images,
    fixes,
    encodes,
    resamples,
    formats,
  };
}

const USAGE = "Usage: node scripts/effect-art-trial.mjs [--gl swiftshader|gpu]";

async function main(argv) {
  let gl = "swiftshader";
  if (argv.length) {
    if (
      argv.length !== 2 ||
      argv[0] !== "--gl" ||
      !["swiftshader", "gpu"].includes(argv[1])
    ) {
      console.log(USAGE);
      return 2;
    }
    gl = argv[1];
  }
  console.log(JSON.stringify(await runArtTrial({ gl }), null, 2));
  return 0;
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  process.exit(await main(process.argv.slice(2)));
}
