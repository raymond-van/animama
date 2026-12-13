import { readFileSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

import {
  DEFAULT_CLEAR_BELOW,
  DEFAULT_OPAQUE_FROM,
  EffectAssetError,
  applyAlphaThresholds,
  bleedEdges,
  detectBackground,
  edgeMask,
  measure,
  pixelIssues,
  removeBackground,
} from "./effect-art-pixels.mjs";

// The pixel rules live in `effect-art-pixels.mjs`, which a page can load too.
export {
  DEFAULT_CLEAR_BELOW,
  DEFAULT_OPAQUE_FROM,
  EffectAssetError,
  detectBackground,
};

/**
 * Check and fix effect art (Avatar, Particle and Scene Effects) before it goes
 * into an effect folder.
 *
 *   pnpm -s effects:assets check <png...> [--budget <name>] [--json]
 *   pnpm -s effects:assets fix <in.png> --out <out.png> [options]
 *   pnpm -s effects:assets frames <key.png> --mode boil|draw-on --out-dir <dir> [options]
 *   pnpm -s effects:assets flipbook <frame.png...> --out <sheet.png> [options]
 *   pnpm -s effects:assets preview <png> --out <preview.png>
 *
 * It works on any PNG, generated or hand-made. Image generators often return
 * art on a painted checkerboard or a flat backdrop, with "opaque" pixels at
 * alpha 250–254 and wide transparent margins; `check` reports these and
 * `fix` repairs them. `fix` also bleeds the art's edge colour into the fully
 * transparent pixels around it, so texture filtering shows no light or dark
 * fringe. `frames` derives consistent flipbook frames from one key image, on
 * its canvas. `flipbook` lays frames out on the grid `art.flipbook` describes
 * and prints that definition fragment. `preview` shows art on a dark, a light
 * and a checkered backdrop, which exposes halos and see-through patches that
 * a single backdrop hides.
 */

/** Mirrors `src/lib/avatar/vfx/effect-image-limits.ts`; a test keeps them equal. */
export const RUNTIME_LIMITS = {
  bytes: 16 * 1024 * 1024,
  dimension: 4096,
  pixels: 4096 * 4096,
};

/** Mirrors the `/2` contract (`app/contracts/avatar_effect.py`); a test keeps them equal. */
export const FLIPBOOK_LIMITS = { grid: 16, frames: 256, fps: 60 };

/**
 * Hard limits for Particle textures and Scene images, shared with the app
 * (`src/lib/effects/effectArtLimits.ts`) and the backend
 * (`app/contracts/effect_art_limits.py`) through this record.
 */
export const EFFECT_ART_LIMITS = JSON.parse(
  readFileSync(
    new URL(
      "../src/lib/content/fixtures/effect-art-limits.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

/**
 * Size budgets per use. Effects are small on screen; larger art only costs
 * memory and upload time. A brief may justify a larger budget. `limits` names
 * the app's hard limits for that kind of art (Avatar Effect images otherwise);
 * `opaqueAllowed` art may cover its whole canvas.
 */
export const BUDGETS = {
  /** Floating face art: eyes, emotes, marks above the head. */
  landmark: { maxDimension: 512, maxKiB: 256 },
  /**
   * Painted on the face. The image is laid over the face texture's UV
   * layout, so its margins position the art and must not be trimmed.
   */
  surface: { maxDimension: 1024, maxKiB: 512, keepsLayout: true },
  body: { maxDimension: 512, maxKiB: 256 },
  sticker: { maxDimension: 512, maxKiB: 256 },
  silhouette: { maxDimension: 1024, maxKiB: 512 },
  /** A whole flipbook sheet; keep each frame near 256 px. */
  flipbook: { maxDimension: 2048, maxKiB: 1024 },
  /** One Particle sprite; large enough for detailed rays and rings. */
  "particle-texture": {
    maxDimension: 1024,
    maxKiB: 512,
    limits: EFFECT_ART_LIMITS.particleTexture,
  },
  /** A Particle sprite sheet; keep each tile near 256 px. */
  "particle-sheet": {
    maxDimension: 2048,
    maxKiB: 2048,
    limits: EFFECT_ART_LIMITS.particleTexture,
  },
  /** A Scene marquee item. */
  "scene-sticker": {
    maxDimension: 512,
    maxKiB: 256,
    limits: EFFECT_ART_LIMITS.sceneImage,
  },
  /**
   * A repeating Scene pattern tile; may be opaque. Its margins are the
   * spacing between repeats, so they are kept.
   */
  "scene-tile": {
    maxDimension: 512,
    maxKiB: 256,
    limits: EFFECT_ART_LIMITS.sceneImage,
    opaqueAllowed: true,
    keepsLayout: true,
  },
  /** A full Scene background; may be opaque and keeps its framing. */
  "scene-background": {
    maxDimension: 2048,
    maxKiB: 1024,
    limits: EFFECT_ART_LIMITS.sceneImage,
    opaqueAllowed: true,
    keepsLayout: true,
  },
};

/**
 * Decoded pixels accepted from a source image: four times the app's limit
 * (8192 × 8192), so oversized generated art can still be shrunk by `fix`
 * while a hostile file cannot expand without bound.
 */
const MAX_SOURCE_PIXELS = RUNTIME_LIMITS.pixels * 4;

/** Open an untrusted image with the source pixel limit. */
function openImage(input) {
  return sharp(input, { limitInputPixels: MAX_SOURCE_PIXELS });
}

function describe(input) {
  return Buffer.isBuffer(input) ? "the image" : input;
}

/** Read an image's header; an unreadable file becomes an `EffectAssetError`. */
export async function readMetadata(input) {
  try {
    return await openImage(input).metadata();
  } catch (error) {
    throw new EffectAssetError(
      `cannot read ${describe(input)} as an image (${error.message})`,
    );
  }
}

/** Decode any image to straight (non-premultiplied) RGBA. */
export async function readRgba(input) {
  const metadata = await readMetadata(input);
  let decoded;
  try {
    decoded = await openImage(input)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch (error) {
    throw new EffectAssetError(
      `cannot decode ${describe(input)} (${error.message})`,
    );
  }
  const { data, info } = decoded;
  return {
    data,
    width: info.width,
    height: info.height,
    format: metadata.format,
    hadAlpha: Boolean(metadata.hasAlpha),
  };
}

function budgetIssues({ width, height, bytes }, budget) {
  const issues = [];
  const longest = Math.max(width, height);
  const limits = budget?.limits ?? RUNTIME_LIMITS;
  if (longest > limits.dimension || width * height > limits.pixels)
    issues.push({
      level: "FAIL",
      code: "dimension_limit",
      message: `${width}×${height} exceeds the app's ${limits.dimension} px limit`,
    });
  if (bytes > limits.bytes)
    issues.push({
      level: "FAIL",
      code: "bytes_limit",
      message: `${kib(bytes)} KiB exceeds the app's ${limits.bytes / 1024 / 1024} MiB limit`,
    });
  if (budget && longest > budget.maxDimension)
    issues.push({
      level: "FAIL",
      code: "budget_dimension",
      message: `${width}×${height} exceeds the ${budget.maxDimension} px budget; fix --max ${budget.maxDimension}`,
    });
  if (budget && bytes > budget.maxKiB * 1024)
    issues.push({
      level: "FAIL",
      code: "budget_bytes",
      message: `${kib(bytes)} KiB exceeds the ${budget.maxKiB} KiB budget; simplify the art or lower its size`,
    });
  return issues;
}

const kib = (bytes) => Math.ceil(bytes / 1024);

/**
 * Check one image. Returns its size and a list of `{ level, code, message }`
 * issues; FAIL issues make the art unusable as is, WARN issues are worth a look.
 */
export async function checkImage(input, { budget } = {}) {
  const bytes = Buffer.isBuffer(input)
    ? input.length
    : (await stat(input)).size;
  const image = await readRgba(input);
  const { width, height } = image;
  const issues = [
    ...pixelIssues(image, budget),
    ...budgetIssues({ width, height, bytes }, budget),
  ];
  return { width, height, bytes, issues };
}

function rawImage(image) {
  return sharp(image.data, {
    raw: { width: image.width, height: image.height, channels: 4 },
  });
}

async function toRgba(pipeline) {
  const { data, info } = await pipeline
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/**
 * Repair one image and return `{ buffer, report }`, a PNG and what changed.
 * With `canvas: { size, art }` the art is trimmed, scaled so its longest
 * side is `art` px and centred on a `size` px transparent square instead of
 * squaring, padding and shrinking.
 * Steps run in a fixed order: remove the backdrop, trim, square, resize so
 * the result including `pad` fits `maxDimension` (never enlarging), pad in
 * output pixels, clear faint alpha, raise near-opaque alpha, make the
 * interior opaque (`solidInterior`; edges keep their antialiasing), bleed
 * edge colour, encode.
 */
export async function fixImage(
  input,
  {
    removeBackground: remove = false,
    solidInterior = false,
    trim = false,
    square = false,
    pad = 0,
    maxDimension,
    canvas,
    clearBelow = DEFAULT_CLEAR_BELOW,
    opaqueFrom = DEFAULT_OPAQUE_FROM,
  } = {},
) {
  const source = await readRgba(input);
  let image = { data: source.data, width: source.width, height: source.height };
  const report = {
    from: { width: image.width, height: image.height },
    background: null,
  };
  if (remove) report.background = removeBackground(image);
  // Faint noise must not hold the trim box open.
  applyAlphaThresholds(image, clearBelow, 256);
  if (canvas && (square || pad || maxDimension))
    throw new EffectAssetError(
      "a canvas sets the size and margins itself; leave out square, pad and max",
    );
  if (trim || canvas) {
    const { bounds } = measure(image, { clearBelow });
    if (!bounds) throw new EffectAssetError("no visible pixels to keep");
    image = await toRgba(
      rawImage(image).extract({
        left: bounds.x,
        top: bounds.y,
        width: bounds.width,
        height: bounds.height,
      }),
    );
  }
  if (canvas) {
    // Trimmed art at a set size, centred on a fixed canvas: the framing that
    // painted face art (an iris pattern, a decal) is placed by.
    image = await toRgba(
      rawImage(image).resize({
        width: canvas.art,
        height: canvas.art,
        fit: "inside",
        kernel: "lanczos3",
      }),
    );
    const extraX = canvas.size - image.width;
    const extraY = canvas.size - image.height;
    image = await toRgba(
      rawImage(image).extend({
        left: Math.floor(extraX / 2),
        right: Math.ceil(extraX / 2),
        top: Math.floor(extraY / 2),
        bottom: Math.ceil(extraY / 2),
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      }),
    );
  }
  if (square && image.width !== image.height) {
    const side = Math.max(image.width, image.height);
    const extraX = side - image.width;
    const extraY = side - image.height;
    image = await toRgba(
      rawImage(image).extend({
        left: Math.floor(extraX / 2),
        right: Math.ceil(extraX / 2),
        top: Math.floor(extraY / 2),
        bottom: Math.ceil(extraY / 2),
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      }),
    );
  }
  if (maxDimension) {
    const inner = maxDimension - 2 * pad;
    if (inner < 1)
      throw new EffectAssetError(
        `--pad ${pad} leaves no room inside ${maxDimension} px`,
      );
    if (Math.max(image.width, image.height) > inner)
      image = await toRgba(
        rawImage(image).resize({
          width: inner,
          height: inner,
          fit: "inside",
          kernel: "lanczos3",
        }),
      );
  }
  if (pad)
    image = await toRgba(
      rawImage(image).extend({
        left: pad,
        right: pad,
        top: pad,
        bottom: pad,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      }),
    );
  applyAlphaThresholds(image, clearBelow, opaqueFrom);
  if (solidInterior) {
    const edge = edgeMask(image);
    for (let index = 0; index < edge.length; index += 1)
      if (!edge[index] && image.data[index * 4 + 3] > 0)
        image.data[index * 4 + 3] = 255;
  }
  bleedEdges(image);
  const buffer = await rawImage(image)
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();
  return {
    buffer,
    report: {
      ...report,
      width: image.width,
      height: image.height,
      bytes: buffer.length,
    },
  };
}

/**
 * Lay frames out left to right, top to bottom, as `art.flipbook` reads them.
 * Frames must share one size unless `cell` is given (px for a square, or
 * `{ width, height }`); each frame is then fitted inside the cell and centred.
 * `trim` crops every frame to one shared box first, so equal-size frames stay
 * aligned. Returns the sheet and the definition fragment.
 */
export async function assembleFlipbook(
  frames,
  { columns, cell: cellOption, fps = 12, loop = "loop", trim = false } = {},
) {
  // A cell is one size (square) or `{ width, height }`; frames are fitted
  // inside it and centred.
  const cell =
    typeof cellOption === "number"
      ? { width: cellOption, height: cellOption }
      : cellOption;
  if (!frames.length) throw new EffectAssetError("a flipbook needs frames");
  if (frames.length > FLIPBOOK_LIMITS.frames)
    throw new EffectAssetError(
      `${frames.length} frames exceed the ${FLIPBOOK_LIMITS.frames} frames a flipbook allows`,
    );
  if (!(fps > 0 && fps <= FLIPBOOK_LIMITS.fps))
    throw new EffectAssetError(
      `fps must be above 0 and at most ${FLIPBOOK_LIMITS.fps}`,
    );
  if (!["loop", "once", "pingpong"].includes(loop))
    throw new EffectAssetError("loop must be loop, once or pingpong");
  const count = frames.length;
  const cols = columns ?? Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  if (!Number.isInteger(cols) || cols < 1 || cols > FLIPBOOK_LIMITS.grid)
    throw new EffectAssetError(`columns must be 1–${FLIPBOOK_LIMITS.grid}`);
  if (rows > FLIPBOOK_LIMITS.grid)
    throw new EffectAssetError(
      `${count} frames need ${rows} rows; the grid allows ${FLIPBOOK_LIMITS.grid}, so add columns`,
    );
  // Sizes come from the headers, so without `trim` a sheet over the limit is
  // refused before any frame is decoded (`trim` decodes each frame once to
  // find the shared box); frames are then decoded one at a time.
  const headers = [];
  for (const frame of frames) headers.push(await readMetadata(frame));
  const sizes = new Set(
    headers.map((header) => `${header.width}×${header.height}`),
  );
  if (sizes.size > 1 && (!cell || trim))
    throw new EffectAssetError(
      `frames must be the same size (found ${[...sizes].join(", ")}); ${trim ? "--trim crops every frame to one shared box" : "pass --cell <px|WxH> to fit them"}`,
    );
  // `trim`: one crop box around the art of every frame, so frames keep their
  // positions relative to each other.
  let box = null;
  if (trim) {
    for (const frame of frames) {
      const image = await readRgba(frame);
      applyAlphaThresholds(image, DEFAULT_CLEAR_BELOW, 256);
      const { bounds } = measure(image);
      if (!bounds) continue;
      box = box
        ? {
            left: Math.min(box.left, bounds.x),
            top: Math.min(box.top, bounds.y),
            right: Math.max(box.right, bounds.x + bounds.width),
            bottom: Math.max(box.bottom, bounds.y + bounds.height),
          }
        : {
            left: bounds.x,
            top: bounds.y,
            right: bounds.x + bounds.width,
            bottom: bounds.y + bounds.height,
          };
    }
    if (!box) throw new EffectAssetError("no visible pixels in any frame");
  }
  let cellWidth;
  let cellHeight;
  if (cell) {
    cellWidth = cell.width;
    cellHeight = cell.height;
  } else if (box) {
    cellWidth = box.right - box.left;
    cellHeight = box.bottom - box.top;
  } else {
    cellWidth = headers[0].width;
    cellHeight = headers[0].height;
  }
  const width = cols * cellWidth;
  const height = rows * cellHeight;
  if (Math.max(width, height) > RUNTIME_LIMITS.dimension)
    throw new EffectAssetError(
      `the sheet would be ${width}×${height}, over the app's ${RUNTIME_LIMITS.dimension} px limit; use --cell or fewer columns`,
    );
  const composites = [];
  for (const [index, frame] of frames.entries()) {
    let image = await readRgba(frame);
    if (box)
      image = await toRgba(
        rawImage(image).extract({
          left: box.left,
          top: box.top,
          width: box.right - box.left,
          height: box.bottom - box.top,
        }),
      );
    if (cell)
      image = await toRgba(
        rawImage(image).resize({
          width: cell.width,
          height: cell.height,
          fit: "inside",
          withoutEnlargement: true,
          kernel: "lanczos3",
        }),
      );
    // Resampling brings back faint and near-opaque alpha; settle it per frame
    // so the sheet ships as clean as fixed single images.
    applyAlphaThresholds(image, DEFAULT_CLEAR_BELOW, DEFAULT_OPAQUE_FROM);
    bleedEdges(image);
    composites.push({
      input: await rawImage(image).png().toBuffer(),
      left:
        (index % cols) * cellWidth + Math.floor((cellWidth - image.width) / 2),
      top:
        Math.floor(index / cols) * cellHeight +
        Math.floor((cellHeight - image.height) / 2),
    });
  }
  const buffer = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite(composites)
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();
  return {
    buffer,
    flipbook: { columns: cols, rows, frames: count, fps, loop },
  };
}

/**
 * Most frames `frames` derives: an 8 × 8 grid of 256 px cells fills the
 * `flipbook` budget's 2048 px sheet.
 */
export const MAX_DERIVED_FRAMES = 64;

/**
 * Per mode: the default frame count, and the playback that suits the frames
 * (`fps` and `loop` for `flipbook`). A boil loops on twos or threes; a
 * draw-on plays once and holds its last frame.
 */
const FRAME_MODES = {
  boil: { frames: 4, fps: 8, loop: "loop" },
  "draw-on": { frames: 6, breakOffFrames: 8, fps: 12, loop: "once" },
};
/** Largest boil displacement in pixels. */
const MAX_BOIL_AMPLITUDE = 8;
/**
 * Default boil displacement as a fraction of the key's longer side: the art
 * is shown at a set size whatever its pixels, so the wobble scales with the
 * canvas (3.2 px on a 256 px key). Much less is invisible at chat size.
 */
const DEFAULT_BOIL_AMPLITUDE_FRACTION = 0.0125;
/**
 * Boil control points across the art's longest side: a few wobbles along a
 * line, as when it is traced again by hand, not a ripple.
 */
const BOIL_CELLS = 6;
/** Width in pixels of a draw-on reveal's soft edge. */
const REVEAL_SOFTNESS = 2;
/** For each wipe direction, a pixel's distance along it. */
const WIPES = {
  right: (x) => x,
  left: (x, y, width) => width - 1 - x,
  down: (x, y) => y,
  up: (x, y, width, height) => height - 1 - y,
};

/**
 * Deterministic random numbers in [0, 1) from a seed (mulberry32), as
 * `createMulberry32` in `src/lib/scene-vfx/focus-lines.ts`.
 */
function createMulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A smooth random displacement field: a vector of `amplitude / 2` to
 * `amplitude` px in a random direction at each point of a grid `spacing` px
 * apart, blended between grid points with smoothstep weights so the warp has
 * no creases. Returns `(x, y, out)`, which writes `[dx, dy]` into `out`.
 */
function displacementField(width, height, spacing, amplitude, random) {
  const columns = Math.ceil(width / spacing) + 2;
  const rows = Math.ceil(height / spacing) + 2;
  const vectors = new Float64Array(columns * rows * 2);
  for (let point = 0; point < columns * rows; point += 1) {
    const angle = random() * Math.PI * 2;
    const length = amplitude * (0.5 + 0.5 * random());
    vectors[point * 2] = Math.cos(angle) * length;
    vectors[point * 2 + 1] = Math.sin(angle) * length;
  }
  const smooth = (t) => t * t * (3 - 2 * t);
  return (x, y, out) => {
    const column = Math.floor(x / spacing);
    const row = Math.floor(y / spacing);
    const tx = smooth(x / spacing - column);
    const ty = smooth(y / spacing - row);
    for (let axis = 0; axis < 2; axis += 1) {
      const at = (c, r) => vectors[(r * columns + c) * 2 + axis];
      const top = at(column, row) * (1 - tx) + at(column + 1, row) * tx;
      const bottom =
        at(column, row + 1) * (1 - tx) + at(column + 1, row + 1) * tx;
      out[axis] = top * (1 - ty) + bottom * ty;
    }
  };
}

/**
 * Resample the art through a displacement field: each pixel takes the art's
 * colour at (x + dx, y + dy), bilinearly and on premultiplied alpha, so the
 * colour of transparent pixels never bleeds into the art. Beyond the canvas
 * is transparent.
 */
function displace({ data, width, height }, field) {
  const out = Buffer.alloc(data.length);
  const offset = new Float64Array(2);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      field(x, y, offset);
      const sx = x + offset[0];
      const sy = y + offset[1];
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      let alpha = 0;
      const color = [0, 0, 0];
      // The four neighbours: corner bit 0 picks the column, bit 1 the row.
      for (let corner = 0; corner < 4; corner += 1) {
        const px = x0 + (corner & 1);
        const py = y0 + (corner >> 1);
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        const weight = (corner & 1 ? fx : 1 - fx) * (corner >> 1 ? fy : 1 - fy);
        const source = (py * width + px) * 4;
        const ink = data[source + 3] * weight;
        alpha += ink;
        for (let c = 0; c < 3; c += 1) color[c] += data[source + c] * ink;
      }
      if (alpha <= 0) continue;
      const target = (y * width + x) * 4;
      for (let c = 0; c < 3; c += 1)
        out[target + c] = Math.round(color[c] / alpha);
      out[target + 3] = Math.round(alpha);
    }
  return { data: out, width, height };
}

/**
 * `boil` frames: each warps the key by its own displacement field, drawn in
 * order from one random stream, so a seed always gives the same frames.
 */
function boilRenderer(key, bounds, { seed, amplitude }) {
  const spacing = Math.max(
    8,
    Math.round(Math.max(bounds.width, bounds.height) / BOIL_CELLS),
  );
  const random = createMulberry32(seed);
  return () =>
    displace(
      key,
      displacementField(key.width, key.height, spacing, amplitude, random),
    );
}

/**
 * `draw-on` frames: each pixel's distance from the origin (or along the
 * wipe) decides when it appears. The reveal front moves from the art's
 * nearest pixel to its farthest over the reveal frames, so the first frame
 * already shows some art and the last reveal frame shows all of it. Break-off
 * frames then clear the art from the same start, keeping the far ends in the
 * last frame.
 */
function drawOnRenderer(key, bounds, { count, origin, direction, breakOff }) {
  const { data, width, height } = key;
  const centre = origin
    ? { x: origin.x * (width - 1), y: origin.y * (height - 1) }
    : {
        x: bounds.x + (bounds.width - 1) / 2,
        y: bounds.y + (bounds.height - 1) / 2,
      };
  const along = direction
    ? WIPES[direction]
    : (x, y) => Math.hypot(x - centre.x, y - centre.y);
  const distances = new Float32Array(width * height);
  let nearest = Infinity;
  let farthest = -Infinity;
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      distances[index] = along(x, y, width, height);
      if (data[index * 4 + 3] === 0) continue;
      nearest = Math.min(nearest, distances[index]);
      farthest = Math.max(farthest, distances[index]);
    }
  const span = farthest - nearest + REVEAL_SOFTNESS;
  const reveals = breakOff ? Math.ceil(count / 2) : count;
  const clears = count - reveals;
  const ramp = (value) => Math.min(1, Math.max(0, value / REVEAL_SOFTNESS));
  return (index) => {
    const revealing = index < reveals;
    const front = revealing
      ? nearest + span * ((index + 1) / reveals)
      : Infinity;
    const back = revealing
      ? -Infinity
      : nearest + (farthest - nearest) * ((index - reveals + 1) / (clears + 1));
    const out = Buffer.from(data);
    for (let pixel = 0; pixel < distances.length; pixel += 1) {
      const distance = distances[pixel];
      const shown = ramp(front - distance) * ramp(distance - back);
      out[pixel * 4 + 3] = Math.round(out[pixel * 4 + 3] * shown);
    }
    return { data: out, width, height };
  };
}

/**
 * Derive flipbook frames from one key image. Every frame keeps the key's
 * canvas, so the frames feed `assembleFlipbook` unchanged and painted face
 * art keeps its UV layout. Returns `{ frames, width, height, fps, loop,
 * amplitude }`: PNG buffers in play order, the playback that suits them and,
 * for a boil, the displacement used.
 *
 * - `boil` (default 4 frames): each frame warps the art by its own smooth
 *   random displacement of at most `amplitude` px (default 1.25% of the key's
 *   longer side, at most 8 px), so the lines wobble like art traced again for
 *   every frame, the anime "line boil". The same `seed` (default 1) gives the
 *   same frames. The result's `amplitude` is the one used.
 * - `draw-on` (default 6 frames): the art appears outward from `origin`
 *   (`{ x, y }` fractions of the canvas; default the centre of the art), or
 *   wipes across it toward `direction` (`right`, `left`, `up` or `down`).
 *   With `breakOff` (default 8 frames), the first half of the frames reveal
 *   the art and the rest clear it from the same start, so the lines detach
 *   and fly off.
 *
 * Frames get the same alpha clean-up and edge bleed as `fix`.
 */
export async function deriveFrames(
  input,
  { mode, frames, seed, amplitude, origin, direction, breakOff = false } = {},
) {
  // Own keys only: `toString` or `__proto__` is not a mode.
  const defaults = Object.hasOwn(FRAME_MODES, mode) ? FRAME_MODES[mode] : null;
  if (!defaults) throw new EffectAssetError("mode must be boil or draw-on");
  if (
    mode === "boil" &&
    (origin !== undefined || direction !== undefined || breakOff)
  )
    throw new EffectAssetError(
      "origin, direction and break-off apply to draw-on frames",
    );
  if (mode === "draw-on" && (seed !== undefined || amplitude !== undefined))
    throw new EffectAssetError("seed and amplitude apply to boil frames");
  const count =
    frames ?? (breakOff ? defaults.breakOffFrames : defaults.frames);
  if (!Number.isInteger(count) || count < 2 || count > MAX_DERIVED_FRAMES)
    throw new EffectAssetError(
      `frames must be an integer from 2 to ${MAX_DERIVED_FRAMES}`,
    );
  const boilSeed = seed ?? 1;
  if (!Number.isInteger(boilSeed) || boilSeed < 0 || boilSeed > 0xffffffff)
    throw new EffectAssetError("seed must be an integer from 0 to 4294967295");
  if (
    amplitude !== undefined &&
    !(amplitude > 0 && amplitude <= MAX_BOIL_AMPLITUDE)
  )
    throw new EffectAssetError(
      `amplitude must be above 0 and at most ${MAX_BOIL_AMPLITUDE} px`,
    );
  if (origin !== undefined && direction !== undefined)
    throw new EffectAssetError(
      "a draw-on grows from an origin or wipes toward a direction; choose one",
    );
  if (
    origin !== undefined &&
    ![origin?.x, origin?.y].every((value) => value >= 0 && value <= 1)
  )
    throw new EffectAssetError(
      "origin must lie on the canvas: x and y are fractions from 0 to 1",
    );
  if (direction !== undefined && !Object.hasOwn(WIPES, direction))
    throw new EffectAssetError(
      `direction must be ${Object.keys(WIPES).join(", ")}`,
    );

  const source = await readRgba(input);
  const key = { data: source.data, width: source.width, height: source.height };
  // Faint noise is not art: it must not start a reveal or widen the boil.
  applyAlphaThresholds(key, DEFAULT_CLEAR_BELOW, 256);
  const { bounds } = measure(key);
  if (!bounds)
    throw new EffectAssetError("the key image has no visible pixels");
  const boilAmplitude =
    mode === "boil"
      ? (amplitude ?? defaultBoilAmplitude(key.width, key.height))
      : undefined;
  const render =
    mode === "boil"
      ? boilRenderer(key, bounds, { seed: boilSeed, amplitude: boilAmplitude })
      : drawOnRenderer(key, bounds, { count, origin, direction, breakOff });
  // One frame at a time, so a long run on a large canvas stays small in memory.
  const buffers = [];
  for (let index = 0; index < count; index += 1) {
    const image = render(index);
    applyAlphaThresholds(image, DEFAULT_CLEAR_BELOW, DEFAULT_OPAQUE_FROM);
    bleedEdges(image);
    buffers.push(
      await rawImage(image)
        .png({ compressionLevel: 9, adaptiveFiltering: true })
        .toBuffer(),
    );
  }
  return {
    frames: buffers,
    width: key.width,
    height: key.height,
    fps: defaults.fps,
    loop: defaults.loop,
    ...(boilAmplitude === undefined ? {} : { amplitude: boilAmplitude }),
  };
}

/** The default boil displacement for a key canvas, to 0.1 px. */
function defaultBoilAmplitude(width, height) {
  const scaled = Math.max(width, height) * DEFAULT_BOIL_AMPLITUDE_FRACTION;
  return Math.min(
    MAX_BOIL_AMPLITUDE,
    Math.max(0.1, Math.round(scaled * 10) / 10),
  );
}

/** Backdrops for `preview`: chat-like dark, paper light, and a checkerboard. */
const PREVIEW_BACKDROPS = ["#3a3f4a", "#f4f1ea", "checker"];

/** Place the art on each preview backdrop side by side, at most 384 px each. */
export async function previewImage(input) {
  await readMetadata(input);
  let art;
  try {
    art = await openImage(input)
      .ensureAlpha()
      .resize({
        width: 384,
        height: 384,
        fit: "inside",
        withoutEnlargement: true,
      })
      .png()
      .toBuffer();
  } catch (error) {
    throw new EffectAssetError(
      `cannot decode ${describe(input)} (${error.message})`,
    );
  }
  const { width, height } = await sharp(art).metadata();
  const tiles = await Promise.all(
    PREVIEW_BACKDROPS.map(async (backdrop) => {
      let base;
      if (backdrop === "checker") {
        const data = Buffer.alloc(width * height * 3);
        for (let y = 0; y < height; y += 1)
          for (let x = 0; x < width; x += 1)
            data.fill(
              (Math.floor(x / 16) + Math.floor(y / 16)) % 2 ? 200 : 240,
              (y * width + x) * 3,
              (y * width + x) * 3 + 3,
            );
        base = sharp(data, { raw: { width, height, channels: 3 } });
      } else {
        base = sharp({
          create: { width, height, channels: 3, background: backdrop },
        });
      }
      return base
        .composite([{ input: art }])
        .png()
        .toBuffer();
    }),
  );
  return sharp({
    create: {
      width: width * tiles.length,
      height,
      channels: 3,
      background: "#000000",
    },
  })
    .composite(
      tiles.map((tile, index) => ({
        input: tile,
        left: index * width,
        top: 0,
      })),
    )
    .png()
    .toBuffer();
}

const USAGE = [
  "Usage:",
  "  pnpm -s effects:assets check <png...> [--budget <name>] [--json]",
  "  pnpm -s effects:assets fix <in.png> --out <out.png> [options]",
  "  pnpm -s effects:assets frames <key.png> --mode boil|draw-on --out-dir <dir> [options]",
  "  pnpm -s effects:assets flipbook <frame.png...> --out <sheet.png> [--trim] [--columns N] [--cell px|WxH] [--fps 12] [--loop loop|once|pingpong]",
  "      --trim crops every frame to one shared box around all the art",
  "  pnpm -s effects:assets preview <png> --out <preview.png>    art on dark, light and checkered backdrops",
  "",
  `Budgets: ${Object.entries(BUDGETS)
    .map(([name, b]) => `${name} (${b.maxDimension} px, ${b.maxKiB} KiB)`)
    .join(", ")}.`,
  "",
  "fix options:",
  "  --remove-background    clear a painted checkerboard or flat backdrop",
  "  --solid-interior       make see-through patches inside the art opaque",
  "  --trim                 crop transparent margins",
  "  --square               pad to a square, centred",
  "  --pad <px>             transparent margin on every side, in output pixels",
  "  --max <px>             shrink so the longest side fits (never enlarges)",
  "  --budget <name>        --max from the budget, then check against it",
  "  --canvas <px> --art-size <px>  trim, scale to art-size and centre on a",
  "                         canvas-size square (fixed framing for painted art)",
  `  --opaque-from <1-256>  raise alpha at or above this to 255; 256 turns it off (default ${DEFAULT_OPAQUE_FROM})`,
  `  --clear-below <0-255>  clear alpha below this (default ${DEFAULT_CLEAR_BELOW})`,
  "",
  "frames options (every frame keeps the key's canvas; written as <key>-<mode>-NN.png):",
  `  --mode boil            the lines wobble as if traced again each frame; loops (default ${FRAME_MODES.boil.frames} frames)`,
  "  --seed <n>             boil: the same seed gives the same frames (default 1)",
  `  --amplitude <px>       boil: largest displacement (default ${DEFAULT_BOIL_AMPLITUDE_FRACTION * 100}% of the key's longer side, at most ${MAX_BOIL_AMPLITUDE})`,
  `  --mode draw-on         the art appears from a start; plays once (default ${FRAME_MODES["draw-on"].frames} frames)`,
  "  --origin <x,y>         draw-on: grow outward from here, fractions of the canvas",
  "                         (default the centre of the art)",
  "  --direction <dir>      draw-on: wipe toward right, left, up or down instead",
  `  --break-off            draw-on: reveal in the first half, then clear from the start (default ${FRAME_MODES["draw-on"].breakOffFrames} frames)`,
  `  --frames <n>           how many frames (2-${MAX_DERIVED_FRAMES})`,
  "",
  "check exits 1 when any image has a FAIL; fix exits 1 when its output does.",
  "fix, frames, flipbook and preview never overwrite their input.",
].join("\n");

const VALUE_OPTIONS = new Set([
  "--out",
  "--budget",
  "--pad",
  "--max",
  "--opaque-from",
  "--clear-below",
  "--canvas",
  "--art-size",
  "--columns",
  "--cell",
  "--fps",
  "--loop",
  "--mode",
  "--out-dir",
  "--frames",
  "--seed",
  "--amplitude",
  "--origin",
  "--direction",
]);
const FLAG_OPTIONS = new Set([
  "--json",
  "--remove-background",
  "--solid-interior",
  "--trim",
  "--square",
  "--break-off",
  "--help",
]);

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const positional = [];
  const values = {};
  const flags = new Set();
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (FLAG_OPTIONS.has(arg)) flags.add(arg);
    else if (VALUE_OPTIONS.has(arg)) {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--"))
        throw new EffectAssetError(`${arg} needs a value.`);
      values[arg] = value;
      index += 1;
    } else if (arg.startsWith("--"))
      throw new EffectAssetError(`Unknown option ${arg}.`);
    else positional.push(arg);
  }
  return { command, positional, values, flags };
}

function integer(values, name, min, max) {
  if (values[name] === undefined) return undefined;
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new EffectAssetError(
      `${name} must be an integer from ${min} to ${max}.`,
    );
  return value;
}

/** `--cell`: one size for square cells, or `WxH`. */
function parseCell(value) {
  if (value === undefined) return undefined;
  const match = /^([1-9]\d{0,3})(?:x([1-9]\d{0,3}))?$/.exec(value);
  if (!match)
    throw new EffectAssetError("--cell takes <px> or <width>x<height>.");
  const width = Number(match[1]);
  const height = Number(match[2] ?? match[1]);
  if (Math.max(width, height) > RUNTIME_LIMITS.dimension)
    throw new EffectAssetError(
      `--cell must fit in ${RUNTIME_LIMITS.dimension} px.`,
    );
  return { width, height };
}

/** `--origin`: `x,y` fractions of the canvas; `deriveFrames` checks the range. */
function parseOrigin(value) {
  if (value === undefined) return undefined;
  const match = /^\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*$/.exec(value);
  if (!match)
    throw new EffectAssetError(
      "--origin takes x,y as fractions of the canvas, for example 0.5,0.4.",
    );
  return { x: Number(match[1]), y: Number(match[2]) };
}

/** A number option as given; the command's own checks name its range. */
function numberOption(values, name) {
  return values[name] === undefined ? undefined : Number(values[name]);
}

function budgetFor(values) {
  const name = values["--budget"];
  if (name === undefined) return undefined;
  const budget = BUDGETS[name];
  if (!budget)
    throw new EffectAssetError(
      `Unknown budget ${name}; use ${Object.keys(BUDGETS).join(", ")}.`,
    );
  return budget;
}

/**
 * True when `out` already names the same file as one of `inputs`, including
 * through a symlink or a case-insensitive file system.
 */
async function overwritesInput(out, inputs) {
  const target = await stat(out).catch(() => null);
  if (!target) return false;
  for (const input of inputs) {
    const source = await stat(input).catch(() => null);
    if (source && source.dev === target.dev && source.ino === target.ino)
      return true;
  }
  return false;
}

/** A path as typed from `cwd`: relative inside it, otherwise absolute. */
function displayPath(file, cwd) {
  const relative = path.relative(cwd, file);
  return !relative || relative.startsWith("..") ? file : relative;
}

/** Quote a word for a POSIX shell unless it holds only safe characters. */
function shellWord(word) {
  return /^[\w@%+=:,./-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", "'\\''")}'`;
}

function printCheck(file, result, cwd) {
  const label = displayPath(file, cwd);
  const size = `${result.width}×${result.height}, ${kib(result.bytes)} KiB`;
  const fails = result.issues.filter((issue) => issue.level === "FAIL");
  if (!result.issues.length) console.log(`PASS ${label} (${size})`);
  for (const issue of result.issues)
    console.log(`${issue.level} ${label}: ${issue.message} [${issue.code}]`);
  if (result.issues.length && !fails.length)
    console.log(`PASS ${label} (${size}) with warnings`);
  return fails.length === 0;
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.log(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const { command, positional, values, flags } = parsed;
  if (!command || command === "--help" || flags.has("--help")) {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  const cwd = process.env.INIT_CWD ?? process.cwd();
  const resolve = (file) => path.resolve(cwd, file);
  try {
    const budget = budgetFor(values);
    if (command === "check") {
      if (!positional.length) throw new EffectAssetError("check needs images.");
      const results = [];
      let ok = true;
      for (const file of positional.map(resolve)) {
        let result;
        try {
          result = await checkImage(file, { budget });
        } catch (error) {
          if (!(error instanceof EffectAssetError) && error.code !== "ENOENT")
            throw error;
          // Report and keep checking the rest of the batch.
          result = {
            width: 0,
            height: 0,
            bytes: 0,
            issues: [
              { level: "FAIL", code: "unreadable", message: error.message },
            ],
          };
        }
        results.push({ file, ...result });
        if (!flags.has("--json")) ok = printCheck(file, result, cwd) && ok;
        else ok = ok && !result.issues.some((issue) => issue.level === "FAIL");
      }
      if (flags.has("--json")) console.log(JSON.stringify(results, null, 2));
      return ok ? 0 : 1;
    }
    if (command === "fix") {
      if (positional.length !== 1 || !values["--out"])
        throw new EffectAssetError("fix takes one image and --out <out.png>.");
      const input = resolve(positional[0]);
      const out = resolve(values["--out"]);
      if (path.extname(out).toLowerCase() !== ".png")
        throw new EffectAssetError("--out must be a .png file.");
      if (await overwritesInput(out, [input]))
        throw new EffectAssetError(
          "fix never overwrites its input; choose another --out.",
        );
      const canvasSize = integer(
        values,
        "--canvas",
        1,
        RUNTIME_LIMITS.dimension,
      );
      const artSize = integer(
        values,
        "--art-size",
        1,
        RUNTIME_LIMITS.dimension,
      );
      if ((canvasSize === undefined) !== (artSize === undefined))
        throw new EffectAssetError("--canvas and --art-size go together.");
      if (canvasSize !== undefined && artSize > canvasSize)
        throw new EffectAssetError("--art-size must fit inside --canvas.");
      if (
        budget?.keepsLayout &&
        (flags.has("--trim") || flags.has("--square") || values["--pad"])
      )
        throw new EffectAssetError(
          "this budget's art keeps its size and margins (face-surface art lies over the face texture; Scene tiles and backgrounds keep their framing): no --trim, --square or --pad.",
        );
      const { buffer, report } = await fixImage(input, {
        removeBackground: flags.has("--remove-background"),
        solidInterior: flags.has("--solid-interior"),
        trim: flags.has("--trim"),
        square: flags.has("--square"),
        pad: integer(values, "--pad", 0, 1024) ?? 0,
        // With a canvas only an explicit --max is passed, which fixImage
        // refuses; the budget's size does not apply.
        maxDimension:
          canvasSize === undefined
            ? (integer(values, "--max", 1, RUNTIME_LIMITS.dimension) ??
              budget?.maxDimension)
            : integer(values, "--max", 1, RUNTIME_LIMITS.dimension),
        canvas:
          canvasSize === undefined
            ? undefined
            : { size: canvasSize, art: artSize },
        opaqueFrom:
          integer(values, "--opaque-from", 1, 256) ?? DEFAULT_OPAQUE_FROM,
        clearBelow:
          integer(values, "--clear-below", 0, 255) ?? DEFAULT_CLEAR_BELOW,
      });
      await writeFile(out, buffer);
      console.log(
        `Fixed ${report.from.width}×${report.from.height} → ${report.width}×${report.height}` +
          (report.background
            ? `, removed ${report.background} background`
            : ""),
      );
      return printCheck(out, await checkImage(out, { budget }), cwd) ? 0 : 1;
    }
    if (command === "frames") {
      if (positional.length !== 1 || !values["--out-dir"])
        throw new EffectAssetError(
          "frames takes one key image and --out-dir <dir>.",
        );
      const input = resolve(positional[0]);
      const outDir = resolve(values["--out-dir"]);
      const mode = values["--mode"];
      const derived = await deriveFrames(input, {
        mode,
        frames: numberOption(values, "--frames"),
        seed: numberOption(values, "--seed"),
        amplitude: numberOption(values, "--amplitude"),
        origin: parseOrigin(values["--origin"]),
        direction: values["--direction"],
        breakOff: flags.has("--break-off"),
      });
      // Numbered in play order; the printed `flipbook` command names these
      // files, so frames left in the folder by an earlier run never mix in.
      const stem = path.basename(input, path.extname(input));
      const outputs = derived.frames.map((_, index) =>
        path.join(
          outDir,
          `${stem}-${mode}-${String(index + 1).padStart(2, "0")}.png`,
        ),
      );
      for (const out of outputs)
        if (await overwritesInput(out, [input]))
          throw new EffectAssetError(
            "frames never overwrites its input; choose another --out-dir.",
          );
      await mkdir(outDir, { recursive: true });
      for (const [index, out] of outputs.entries())
        await writeFile(out, derived.frames[index]);
      console.log(
        `Wrote ${outputs.length} ${mode} frames on the key's ${derived.width}×${derived.height} canvas` +
          (derived.amplitude === undefined
            ? ":"
            : ` (amplitude ${derived.amplitude} px):`),
      );
      for (const out of outputs) console.log(`  ${displayPath(out, cwd)}`);
      // The key is already framed: trimming the frames would change the
      // effect's size and placement (and any per-use size an Action sets).
      console.log("Assemble them on the key's canvas, without --trim:");
      console.log(
        `  pnpm -s effects:assets flipbook ${outputs
          .map((out) => shellWord(displayPath(out, cwd)))
          .join(
            " ",
          )} --out <sheet.png> --fps ${derived.fps} --loop ${derived.loop}`,
      );
      return 0;
    }
    if (command === "flipbook") {
      if (!positional.length || !values["--out"])
        throw new EffectAssetError(
          "flipbook takes frames and --out <sheet.png>.",
        );
      const out = resolve(values["--out"]);
      const inputs = positional.map(resolve);
      if (path.extname(out).toLowerCase() !== ".png")
        throw new EffectAssetError("--out must be a .png file.");
      if (await overwritesInput(out, inputs))
        throw new EffectAssetError(
          "flipbook never overwrites a frame; choose another --out.",
        );
      const fps =
        values["--fps"] === undefined ? undefined : Number(values["--fps"]);
      const { buffer, flipbook } = await assembleFlipbook(inputs, {
        columns: integer(values, "--columns", 1, FLIPBOOK_LIMITS.grid),
        cell: parseCell(values["--cell"]),
        fps,
        loop: values["--loop"],
        trim: flags.has("--trim"),
      });
      await writeFile(out, buffer);
      const sheet = await checkImage(out, {
        budget: budget ?? BUDGETS.flipbook,
      });
      const ok = printCheck(out, sheet, cwd);
      console.log("Definition fragment for art:");
      console.log(JSON.stringify({ flipbook }, null, 2));
      return ok ? 0 : 1;
    }
    if (command === "preview") {
      if (positional.length !== 1 || !values["--out"])
        throw new EffectAssetError(
          "preview takes one image and --out <preview.png>.",
        );
      const input = resolve(positional[0]);
      const out = resolve(values["--out"]);
      if (await overwritesInput(out, [input]))
        throw new EffectAssetError(
          "preview never overwrites its input; choose another --out.",
        );
      await writeFile(out, await previewImage(input));
      console.log(`Preview: ${out}`);
      return 0;
    }
    throw new EffectAssetError(`Unknown command ${command}.`);
  } catch (error) {
    if (!(error instanceof EffectAssetError) && error.code !== "ENOENT")
      throw error;
    console.log(`${error.message}\n\n${USAGE}`);
    return 2;
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  process.exit(await main(process.argv.slice(2)));
}
