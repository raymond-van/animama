/**
 * The pixel rules of `effects:assets`: what `check` finds in an image's RGBA
 * pixels and how `fix` repairs them. Plain loops over straight
 * (non-premultiplied) RGBA with no Node or DOM dependency, so Node, a page
 * and a Web Worker run the same code. `data` is any byte array of
 * `width × height × 4` values: a Node `Buffer`, a `Uint8Array` or a
 * `Uint8ClampedArray`. The fixes change `data` in place.
 *
 * Decoding, resizing, cropping and encoding stay with the caller
 * (`effect-assets.mjs` uses sharp).
 */

/** Alpha at or above this counts as meant to be opaque. */
export const DEFAULT_OPAQUE_FROM = 250;
/** Alpha below this is invisible noise and is cleared. */
export const DEFAULT_CLEAR_BELOW = 4;
/** Colour distance (RGB, 0–441) within which a pixel matches the backdrop. */
export const BACKGROUND_TOLERANCE = 28;
/** Pixels this close to a transparent pixel count as edge, not interior. */
export const EDGE_RADIUS = 3;
/** Passes of edge-colour bleed into transparent pixels. */
export const BLEED_PASSES = 8;

/** A problem with the art or the request that the user can act on. */
export class EffectAssetError extends Error {}

function distance(data, offset, color) {
  return Math.hypot(
    data[offset] - color[0],
    data[offset + 1] - color[1],
    data[offset + 2] - color[2],
  );
}

/** Offsets of the outer ring of pixels, about 2% of the short side thick. */
export function borderOffsets(width, height) {
  const ring = Math.max(1, Math.round(Math.min(width, height) * 0.02));
  const offsets = [];
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1)
      if (x < ring || y < ring || x >= width - ring || y >= height - ring)
        offsets.push((y * width + x) * 4);
  return offsets;
}

/**
 * Classify the border: "none" (mostly transparent), "solid" (one flat colour),
 * "checkerboard" (two light neutral colours, as generators paint
 * transparency) or "opaque" (other art reaching the edges).
 */
export function detectBackground({ data, width, height }) {
  const border = borderOffsets(width, height);
  const opaque = border.filter((offset) => data[offset + 3] >= 250);
  if (opaque.length < border.length * 0.9) return { kind: "none", colors: [] };
  // Cluster by 8-level buckets, then merge buckets close to a larger one.
  const buckets = new Map();
  for (const offset of opaque) {
    const key = [0, 1, 2].map((c) => data[offset + c] >> 3).join(",");
    const bucket = buckets.get(key) ?? { count: 0, sum: [0, 0, 0] };
    bucket.count += 1;
    for (let c = 0; c < 3; c += 1) bucket.sum[c] += data[offset + c];
    buckets.set(key, bucket);
  }
  const clusters = [];
  for (const bucket of [...buckets.values()].sort(
    (a, b) => b.count - a.count,
  )) {
    const color = bucket.sum.map((v) => v / bucket.count);
    const near = clusters.find(
      (cluster) =>
        Math.hypot(...cluster.color.map((v, c) => v - color[c])) <=
        BACKGROUND_TOLERANCE,
    );
    if (near) near.count += bucket.count;
    else clusters.push({ color, count: bucket.count });
  }
  clusters.sort((a, b) => b.count - a.count);
  const share = (cluster) => (cluster?.count ?? 0) / opaque.length;
  const [first, second] = clusters;
  if (share(first) >= 0.9) return { kind: "solid", colors: [first.color] };
  const neutralLight = ({ color }) =>
    Math.max(...color) - Math.min(...color) <= 24 &&
    (color[0] + color[1] + color[2]) / 3 >= 128;
  if (
    second &&
    share(first) + share(second) >= 0.9 &&
    share(second) >= 0.2 &&
    neutralLight(first) &&
    neutralLight(second)
  )
    return { kind: "checkerboard", colors: [first.color, second.color] };
  return { kind: "opaque", colors: [] };
}

/**
 * Mark pixels within `radius` of a transparent pixel (alpha below
 * `clearBelow`) or the image edge. Anything else visible is the art's
 * interior.
 */
export function edgeMask(
  { data, width, height },
  { radius = EDGE_RADIUS, clearBelow = 1 } = {},
) {
  const transparent = new Uint8Array(width * height);
  for (let index = 0; index < transparent.length; index += 1)
    transparent[index] = data[index * 4 + 3] < clearBelow ? 1 : 0;
  // Separable square dilation; the image border counts as transparent.
  const rows = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      let hit = x < radius || x >= width - radius;
      for (let dx = -radius; !hit && dx <= radius; dx += 1)
        hit = transparent[y * width + x + dx] === 1;
      rows[y * width + x] = hit ? 1 : 0;
    }
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      let hit = y < radius || y >= height - radius;
      for (let dy = -radius; !hit && dy <= radius; dy += 1)
        hit = rows[(y + dy) * width + x] === 1;
      mask[y * width + x] = hit ? 1 : 0;
    }
  return mask;
}

/**
 * Pixel statistics `check` reports on. Alpha below `clearBelow` counts as
 * transparent, as `fix` clears it, so faint noise neither hides margins nor
 * looks like see-through art.
 */
export function measure(
  { data, width, height },
  { opaqueFrom = DEFAULT_OPAQUE_FROM, clearBelow = DEFAULT_CLEAR_BELOW } = {},
) {
  let visible = 0;
  let faint = 0;
  let nearOpaque = 0;
  let belowOpaque = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const alpha = data[(y * width + x) * 4 + 3];
      if (alpha < 255) belowOpaque += 1;
      if (alpha === 0) continue;
      if (alpha < clearBelow) {
        faint += 1;
        continue;
      }
      visible += 1;
      if (alpha >= opaqueFrom && alpha < 255) nearOpaque += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  const edge = edgeMask({ data, width, height }, { clearBelow });
  let interiorTranslucent = 0;
  for (let index = 0; index < edge.length; index += 1) {
    const alpha = data[index * 4 + 3];
    if (!edge[index] && alpha >= clearBelow && alpha < opaqueFrom)
      interiorTranslucent += 1;
  }
  const bounds =
    maxX < 0
      ? null
      : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  return {
    visible,
    faint,
    nearOpaque,
    belowOpaque,
    interiorTranslucent,
    bounds,
  };
}

/**
 * What an image's pixels say against the art rules, as a list of
 * `{ level, code, message }` issues: FAIL issues make the art unusable as is,
 * WARN issues are worth a look. `format` is the decoded file's format
 * ("png", "webp", …) and `hadAlpha` whether the file carried an alpha
 * channel; `budget` is an `effects:assets` budget or nothing. File size and
 * dimension limits are the caller's to check.
 */
export function pixelIssues({ data, width, height, hadAlpha, format }, budget) {
  const image = { data, width, height };
  const issues = [];
  if (format !== "png")
    issues.push({
      level: "FAIL",
      code: "not_png",
      message: `${format} image; effect art is PNG (fix writes one)`,
    });
  const stats = measure(image);
  const background = detectBackground(image);
  if (!budget?.opaqueAllowed && (!hadAlpha || stats.belowOpaque === 0))
    issues.push({
      level: "FAIL",
      code: "no_alpha",
      message: "no transparency; the art must sit on a transparent background",
    });
  if (stats.visible === 0)
    issues.push({ level: "FAIL", code: "empty", message: "no visible pixels" });
  if (background.kind === "checkerboard")
    issues.push({
      level: "FAIL",
      code: "checkerboard",
      message:
        "a checkerboard is painted where transparency should be; fix --remove-background",
    });
  // Opaque tiles and backgrounds may fill their canvas: a full or flat
  // border is their art, not a backdrop. A painted checkerboard still fails.
  else if (background.kind === "solid" && !budget?.opaqueAllowed)
    issues.push({
      level: "WARN",
      code: "solid_background",
      message:
        "a flat colour fills the border; if it is a backdrop, fix --remove-background",
    });
  else if (background.kind === "opaque" && !budget?.opaqueAllowed)
    issues.push({
      level: "WARN",
      code: "opaque_border",
      message: "opaque art reaches the edges; check it is not cropped",
    });
  if (stats.visible > 0 && stats.nearOpaque / stats.visible > 0.02)
    issues.push({
      level: "WARN",
      code: "near_opaque",
      message: `${Math.round((stats.nearOpaque / stats.visible) * 100)}% of the art is at alpha ${DEFAULT_OPAQUE_FROM}–254; fix makes it fully opaque`,
    });
  if (stats.faint > width * height * 0.01)
    issues.push({
      level: "WARN",
      code: "faint_alpha",
      message: `${stats.faint} pixels hold faint alpha (below ${DEFAULT_CLEAR_BELOW}); fix clears them`,
    });
  // Painted face tints are meant to be see-through; only floating art is
  // expected to be solid inside.
  if (
    !budget?.keepsLayout &&
    stats.visible > 0 &&
    stats.interiorTranslucent / stats.visible > 0.01
  )
    issues.push({
      level: "WARN",
      code: "interior_translucency",
      message: `${Math.round((stats.interiorTranslucent / stats.visible) * 100)}% of the art's inside is see-through; unless the brief wants that (glows, tears), fix --solid-interior`,
    });
  // Wide margins on every side waste texture space. Art that reaches two
  // opposite edges (a tall drop squared with `--square`) is already tight.
  if (stats.bounds && background.kind === "none" && !budget?.keepsLayout) {
    const { bounds } = stats;
    if (Math.max(bounds.width / width, bounds.height / height) < 0.85)
      issues.push({
        level: "WARN",
        code: "padding",
        message: `the art fills ${bounds.width}×${bounds.height} of ${width}×${height}; fix --trim (with --pad/--square)`,
      });
  }
  return issues;
}

/**
 * Clear every pixel connected to the border that matches the backdrop.
 * Returns the kind of backdrop removed ("solid" or "checkerboard") and throws
 * an `EffectAssetError` when the border holds neither.
 */
export function removeBackground(image) {
  const background = detectBackground(image);
  if (background.kind !== "solid" && background.kind !== "checkerboard")
    throw new EffectAssetError(
      "no painted background found on the border; nothing to remove",
    );
  const { data, width, height } = image;
  const matches = (index, tolerance) =>
    data[index * 4 + 3] > 0 &&
    background.colors.some(
      (color) => distance(data, index * 4, color) <= tolerance,
    );
  const removed = new Uint8Array(width * height);
  const queue = [];
  for (const offset of borderOffsets(width, height)) {
    const index = offset / 4;
    if (matches(index, BACKGROUND_TOLERANCE)) {
      removed[index] = 1;
      queue.push(index);
    }
  }
  while (queue.length) {
    const index = queue.pop();
    const x = index % width;
    const y = (index - x) / width;
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const next = ny * width + nx;
      if (!removed[next] && matches(next, BACKGROUND_TOLERANCE)) {
        removed[next] = 1;
        queue.push(next);
      }
    }
  }
  // One more ring: antialiased pixels blending art into the backdrop.
  const edge = [];
  for (let index = 0; index < removed.length; index += 1) {
    if (removed[index]) continue;
    const x = index % width;
    const touches =
      (x > 0 && removed[index - 1]) ||
      (x < width - 1 && removed[index + 1]) ||
      removed[index - width] ||
      removed[index + width];
    if (touches && matches(index, BACKGROUND_TOLERANCE * 2)) edge.push(index);
  }
  for (const index of edge) removed[index] = 1;
  for (let index = 0; index < removed.length; index += 1)
    if (removed[index]) data[index * 4 + 3] = 0;
  return background.kind;
}

/**
 * Clear alpha below `clearBelow` and raise alpha at or above `opaqueFrom` to
 * fully opaque; an `opaqueFrom` of 256 raises none.
 */
export function applyAlphaThresholds({ data }, clearBelow, opaqueFrom) {
  for (let offset = 3; offset < data.length; offset += 4) {
    if (data[offset] < clearBelow) data[offset] = 0;
    else if (data[offset] >= opaqueFrom) data[offset] = 255;
  }
}

/**
 * Give fully transparent pixels the average colour of their visible
 * neighbours, a few pixels deep. Their alpha stays 0; this only changes what
 * bilinear filtering and mipmaps blend in at the art's edge.
 */
export function bleedEdges({ data, width, height }) {
  const filled = new Uint8Array(width * height);
  for (let index = 0; index < filled.length; index += 1)
    filled[index] = data[index * 4 + 3] > 0 ? 1 : 0;
  for (let pass = 0; pass < BLEED_PASSES; pass += 1) {
    const updates = [];
    for (let index = 0; index < filled.length; index += 1) {
      if (filled[index]) continue;
      const x = index % width;
      const y = (index - x) / width;
      const sum = [0, 0, 0];
      let count = 0;
      for (let dy = -1; dy <= 1; dy += 1)
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const next = ny * width + nx;
          if (!filled[next]) continue;
          for (let c = 0; c < 3; c += 1) sum[c] += data[next * 4 + c];
          count += 1;
        }
      if (count) updates.push([index, sum.map((v) => Math.round(v / count))]);
    }
    if (!updates.length) break;
    for (const [index, color] of updates) {
      data.set(color, index * 4);
      filled[index] = 1;
    }
  }
  for (let index = 0; index < filled.length; index += 1)
    if (!filled[index]) data.fill(0, index * 4, index * 4 + 3);
}
