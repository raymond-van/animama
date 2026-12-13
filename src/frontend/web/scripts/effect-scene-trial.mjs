import { createServer as createHttpServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";
import sharp from "sharp";
import { createServer } from "vite";

import { pageScene, pixelDelta, sourceRoots } from "./effect-render.mjs";
import {
  INCLUDED_CONTENT_ROOT,
  REPO_ROOT,
  resolveAnyEffectSource,
} from "./effect-render-sources.mjs";

/**
 * Feasibility trial: can page code, which cannot take a screenshot, turn the
 * app's real Scene Effect layers (DOM, CSS animations and inline SVG) into
 * pixels? For Included Scenes at fixed times it compares, in Chromium,
 * Firefox and WebKit:
 *
 * - the truth: a Playwright screenshot of the stage with the layers mounted
 *   as `effects:render` mounts them, without an Avatar canvas;
 * - a page-code snapshot of the same DOM: a self-contained clone inside an
 *   SVG `<foreignObject>`, loaded as an image, drawn on a canvas and read
 *   back (`effect-trial/scene.tsx`).
 *
 * It repeats one Scene on a page that carries the app's Content Security
 * Policy, and sizes the alternative to a snapshot: a canvas painter for the
 * gradient and rays layers only, against a screenshot of those real layers.
 *
 * It also draws stand-alone SVG documents as images on a canvas, and one that
 * names an outside image and carries a script, counting what leaves the page.
 * Prints the measurements as one JSON object.
 *
 *   node scripts/effect-scene-trial.mjs [--engine chromium|firefox|webkit|all]
 *     [--out <dir>]
 *
 * `--out` writes each truth, snapshot and difference PNG there for a look;
 * keep it outside the repository. Firefox and WebKit need
 * `pnpm exec playwright install firefox webkit` once.
 */
const webRoot = fileURLToPath(new URL("..", import.meta.url));
const INCLUDED_SCENE_ROOT = path.join(INCLUDED_CONTENT_ROOT, "vfx/scene");
const ENGINES = { chromium, firefox, webkit };
/** A chat-shaped view. */
const DEFAULT_SIZE = { width: 960, height: 600 };
const DEFAULT_TIMES = [0.1, 1.5];
/** A pixel differs when a channel is further apart than this (of 255). */
const THRESHOLD = 8;
const SVG_CANVAS = 512;

/** Headless launch options; Chromium's are those of `effects:render`. */
function launchOptions(engine) {
  if (engine !== "chromium") return { headless: true };
  return {
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  };
}

/**
 * No Included Scene turns its marquee on, so the trial turns on the marquee
 * of one that has images, with the items its scatter layers already show.
 */
const withMarquee = (direction) => (definition) => ({
  ...definition,
  marquee: {
    ...definition.marquee,
    enabled: true,
    direction,
    items: definition.scatters.map((scatter) => scatter.items[0]),
  },
});

/**
 * Focus lines aimed at the Avatar's face draw nothing without an Avatar, so
 * the trial aims them at a fixed box where a face would be.
 */
const withManualTarget = (definition) => ({
  ...definition,
  target: {
    kind: "manual_box",
    rect: { x: 0.36, y: 0.12, width: 0.28, height: 0.42 },
  },
});

/** The Scenes pictured: an Included Scene, as stored or with `adapt`. */
export const TRIAL_SCENES = [
  {
    id: "confidence",
    stem: "scene-vfx-emotion-confidence",
    shows: "gradient, rays, scatter with an image",
  },
  {
    id: "fear",
    stem: "scene-vfx-emotion-fear",
    shows: "gradient, lines, entry flash, scatter with an image",
  },
  {
    id: "love-marquee",
    stem: "scene-vfx-emotion-love",
    shows: "gradient, tile, marquee moving left (turned on), two scatters",
    adapt: withMarquee("left"),
  },
  {
    id: "love-marquee-diagonal",
    stem: "scene-vfx-emotion-love",
    shows: "gradient, tile, diagonal marquee (turned on), two scatters",
    adapt: withMarquee("diagonal-down-left"),
  },
  {
    id: "fear-b",
    stem: "scene-vfx-emotion-fear-b",
    shows: "focus lines, no image (aimed at a fixed box)",
    adapt: withManualTarget,
  },
  {
    id: "excitement",
    stem: "scene-vfx-emotion-excitement",
    shows: "gradient, pattern (an SVG data URL), entry flash, two scatters",
  },
];

/** The Scene the trial painter draws: gradient and rays, scatter removed. */
const PAINTER_SCENE = {
  id: "confidence-gradient-rays",
  stem: "scene-vfx-emotion-confidence",
  shows: "gradient and rays only (scatter removed)",
  adapt: (definition) => ({ ...definition, scatters: [] }),
};
/**
 * The Scene with the most images, repeated on a page that carries the app's
 * policy and pictured from fresh pages for the first-snapshot recipes.
 */
const IMAGE_SCENE = "love-marquee";
// The settled variant first: an engine's late first draw must not be read as
// the policy's doing.
const POLICY_VARIANTS = [
  "stylesheet-data-settled",
  "stylesheet-data",
  "computed-data",
];
/**
 * Ways to take the first snapshot a fresh page makes of a Scene, when the
 * engine has not yet decoded the images embedded in the SVG. Each runs in a
 * browser context of its own; the last repeats the first to show that the
 * contexts in between did not warm it.
 */
const FIRST_SNAPSHOT_RECIPES = [
  { id: "one-draw" },
  { id: "decode-then-draw", decode: true },
  { id: "two-draws", draws: 2, settleMs: 0 },
  { id: "two-draws-50ms-apart", draws: 2, settleMs: 50 },
  { id: "three-draws-100ms-apart", draws: 3, settleMs: 100 },
  { id: "one-draw-again" },
];

/**
 * The Content Security Policy the local app serves its pages with, read from
 * the backend source so the trial follows it.
 */
async function appContentSecurityPolicy() {
  const file = path.join(REPO_ROOT, "src/backend/animama/local/http/assets.py");
  const block =
    /APP_CONTENT_SECURITY_POLICY = "; "\.join\(\s*\(([\s\S]*?)\)\s*\)/.exec(
      await readFile(file, "utf8"),
    );
  const directives = [...(block?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
    (match) => match[1],
  );
  if (directives.length === 0)
    throw new Error(`${file} has no APP_CONTENT_SECURITY_POLICY to read.`);
  return directives.join("; ");
}

/** How a snapshot is made; see `SnapshotOptions` in `effect-trial/scene.tsx`. */
export const SNAPSHOT_VARIANTS = [
  { id: "computed-blob", strategy: "computed", url: "blob" },
  { id: "computed-data", strategy: "computed", url: "data" },
  { id: "stylesheet-blob", strategy: "stylesheet", url: "blob" },
  { id: "stylesheet-data", strategy: "stylesheet", url: "data" },
  // Drawn three times, 100 ms apart: shows an engine that paints the images
  // inside the SVG only after the first draw.
  {
    id: "stylesheet-data-settled",
    strategy: "stylesheet",
    url: "data",
    draws: 3,
    settleMs: 100,
  },
];

const SVG_NS = 'xmlns="http://www.w3.org/2000/svg"';

/**
 * Stand-alone SVG documents built only from elements the app's restricted
 * SVG rule allows.
 */
export const SVG_DOCUMENTS = [
  {
    id: "sized-gradients",
    note: "viewBox 0 0 100 100 with width and height 512",
    svg: `<svg ${SVG_NS} viewBox="0 0 100 100" width="512" height="512">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#2c3f7a"/>
      <stop offset="1" stop-color="#ffb938"/>
    </linearGradient>
    <radialGradient id="sun" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#fffbe8"/>
      <stop offset="1" stop-color="#ffb938" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect x="5" y="5" width="90" height="90" rx="8" fill="url(#sky)"/>
  <circle cx="50" cy="40" r="28" fill="url(#sun)"/>
  <path d="M10 90 L35 55 L50 75 L70 45 L90 90 Z" fill="#0d1430"/>
</svg>`,
  },
  {
    id: "viewbox-only",
    note: "viewBox 0 0 200 100 and no width or height",
    svg: `<svg ${SVG_NS} viewBox="0 0 200 100">
  <g fill="none" stroke="#0f1a46" stroke-width="6">
    <ellipse cx="50" cy="50" rx="40" ry="30" fill="#ff9cc4"/>
    <line x1="100" y1="10" x2="100" y2="90"/>
    <polyline points="110,80 130,20 150,80 170,20 190,80"/>
  </g>
  <polygon points="100,5 110,25 90,25" fill="#ffb938"/>
</svg>`,
  },
  {
    id: "clip-mask-use",
    note: "viewBox 0 0 64 64 with width and height 64",
    svg: `<svg ${SVG_NS} viewBox="0 0 64 64" width="64" height="64">
  <defs>
    <clipPath id="round"><circle cx="32" cy="32" r="30"/></clipPath>
    <mask id="fade">
      <rect x="0" y="0" width="64" height="64" fill="#ffffff"/>
      <circle cx="32" cy="32" r="10" fill="#000000"/>
    </mask>
    <g id="petal"><ellipse cx="32" cy="14" rx="6" ry="12" fill="#ff5c8a"/></g>
  </defs>
  <g clip-path="url(#round)" mask="url(#fade)">
    <rect x="0" y="0" width="64" height="64" fill="#fff1f6"/>
    <use href="#petal"/>
    <use href="#petal" transform="rotate(90 32 32)"/>
    <use href="#petal" transform="rotate(180 32 32)"/>
    <use href="#petal" transform="rotate(270 32 32)"/>
  </g>
</svg>`,
  },
];

/**
 * An SVG that tries to reach `origin` four ways and to run a script, which
 * would turn its green background red and call home.
 */
export function hostileSvg(origin) {
  return `<svg ${SVG_NS} xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100" width="512" height="512">
  <rect id="flag" x="0" y="0" width="100" height="100" fill="#00ff00"/>
  <image href="${origin}/probe.png" x="10" y="10" width="30" height="30"/>
  <image xlink:href="${origin}/probe-xlink.png" x="60" y="10" width="30" height="30"/>
  <use href="${origin}/external.svg#shape"/>
  <script><![CDATA[
    document.getElementById("flag").setAttribute("fill", "#ff0000");
    new Image().src = "${origin}/script-ran-image";
    fetch("${origin}/script-ran-fetch");
  ]]></script>
</svg>`;
}

/** A local server that counts every request it gets, by path. */
async function startProbeServer() {
  const hits = {};
  // A magenta PNG: an outside image that loaded would show as magenta.
  const probePng = await sharp({
    create: { width: 1, height: 1, channels: 4, background: "#ff00ff" },
  })
    .png()
    .toBuffer();
  const server = createHttpServer((request, response) => {
    const { pathname } = new URL(request.url, "http://probe");
    hits[pathname] = (hits[pathname] ?? 0) + 1;
    response.setHeader("Access-Control-Allow-Origin", "*");
    if (pathname.endsWith(".png")) {
      response.setHeader("Content-Type", "image/png");
      response.end(probePng);
    } else if (pathname.endsWith(".svg")) {
      response.setHeader("Content-Type", "image/svg+xml");
      response.end(
        `<svg ${SVG_NS}><rect id="shape" width="100" height="100" fill="#ff00ff"/></svg>`,
      );
    } else {
      response.statusCode = 204;
      response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    /** Hits by path since the last call. */
    takeHits() {
      const taken = { ...hits };
      for (const key of Object.keys(hits)) delete hits[key];
      return taken;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function rawPixels(png) {
  const { data, info } = await sharp(png)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/**
 * How far two PNGs are apart: the share of pixels with a channel more than
 * `THRESHOLD` apart, the mean absolute channel difference and the largest,
 * with a black-on-white mask of the differing pixels.
 */
export async function comparePngs(truthPng, otherPng) {
  const [truth, other] = await Promise.all([
    rawPixels(truthPng),
    rawPixels(otherPng),
  ]);
  if (truth.width !== other.width || truth.height !== other.height)
    return {
      sameSize: false,
      size: `${other.width}x${other.height}`,
      differingShare: 1,
      meanAbsDiff: null,
      maxDiff: null,
      mask: null,
    };
  const pixels = truth.width * truth.height;
  const mask = Buffer.alloc(pixels, 255);
  let differing = 0;
  let sum = 0;
  let maxDiff = 0;
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const offset = pixel * 4;
    const delta = pixelDelta(truth.data, other.data, offset);
    if (delta > THRESHOLD) {
      differing += 1;
      mask[pixel] = 0;
    }
    maxDiff = Math.max(maxDiff, delta);
    for (let channel = 0; channel < 4; channel += 1)
      sum += Math.abs(
        truth.data[offset + channel] - other.data[offset + channel],
      );
  }
  return {
    sameSize: true,
    differingShare: differing / pixels,
    meanAbsDiff: sum / (pixels * 4),
    maxDiff,
    mask: { data: mask, width: truth.width, height: truth.height },
  };
}

const round = (value, digits = 1) =>
  value === null || value === undefined
    ? null
    : Math.round(value * 10 ** digits) / 10 ** digits;

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

function decodeDataUrl(dataUrl) {
  return Buffer.from(dataUrl.split(",")[1], "base64");
}

/** Picture one Scene at each time, as truth and by every snapshot variant. */
async function trialScene(
  page,
  { scene, pageSource, times, size, variants },
  save,
) {
  const opened = await page.evaluate(
    (request) => window.openSceneTrial(request),
    { scene: pageSource, ...size },
  );
  const frames = [];
  try {
    for (const time of times) {
      const { animations } = await page.evaluate(
        (seconds) => window.seekSceneTrial(seconds),
        time,
      );
      const stage = page.locator("#review-stage");
      const truth = await stage.screenshot();
      await save(`${scene.id}.t${time}.truth.png`, truth);
      const snapshots = [];
      for (const variant of variants) {
        const { id, ...options } = variant;
        const snapshot = await page.evaluate(
          (snapshotOptions) => window.snapshotSceneTrial(snapshotOptions),
          options,
        );
        const entry = {
          variant: id,
          ok: snapshot.ok,
          tainted: snapshot.tainted,
          error: snapshot.error,
          elements: snapshot.elements,
          svgBytes: snapshot.svgBytes,
          ms: Object.fromEntries(
            Object.entries(snapshot.ms).map(([step, ms]) => [step, round(ms)]),
          ),
        };
        if (snapshot.dataUrl) {
          const png = decodeDataUrl(snapshot.dataUrl);
          const { mask, ...difference } = await comparePngs(truth, png);
          Object.assign(entry, {
            ...difference,
            differingShare: round(difference.differingShare, 5),
            meanAbsDiff: round(difference.meanAbsDiff, 3),
          });
          await save(`${scene.id}.t${time}.${id}.png`, png);
          if (mask && difference.differingShare > 0)
            await save(
              `${scene.id}.t${time}.${id}.diff.png`,
              await sharp(mask.data, {
                raw: { width: mask.width, height: mask.height, channels: 1 },
              })
                .png()
                .toBuffer(),
            );
        }
        snapshots.push(entry);
      }
      // The noise floor: the same paused stage, screenshot again.
      const again = await comparePngs(truth, await stage.screenshot());
      frames.push({
        time,
        animations,
        truthRepeatDifferingShare: round(again.differingShare, 5),
        snapshots,
      });
    }
  } finally {
    await page.evaluate(() => window.closeSceneTrial());
  }
  return {
    scene: scene.id,
    source: scene.stem,
    shows: scene.shows,
    adapted: Boolean(scene.adapt),
    elements: opened.elements,
    layers: [...new Set(opened.layers)],
    frames,
  };
}

/**
 * Draw the stand-alone SVG documents as images, then the hostile one while
 * counting what reaches the probe server and what Playwright sees leave.
 */
async function trialSvg(page, probe, save) {
  const documents = [];
  for (const document of SVG_DOCUMENTS) {
    const { dataUrl, ...drawn } = await page.evaluate(
      (request) => window.drawSvgTrial(request),
      { svg: document.svg, size: SVG_CANVAS },
    );
    if (dataUrl) await save(`svg.${document.id}.png`, decodeDataUrl(dataUrl));
    documents.push({
      id: document.id,
      note: document.note,
      ...drawn,
      drawnShare: round(drawn.drawnShare, 4),
      drawnShareAtNaturalSize: round(drawn.drawnShareAtNaturalSize, 4),
    });
  }

  const seen = [];
  const onRequest = (request) => {
    if (request.url().startsWith(probe.origin)) seen.push(request.url());
  };
  page.on("request", onRequest);
  try {
    probe.takeHits();
    // The control: a request the page itself makes must be counted both ways.
    await page.evaluate(
      (url) => fetch(url, { mode: "no-cors" }).catch(() => null),
      `${probe.origin}/control`,
    );
    const control = { serverHits: probe.takeHits(), requestsSeen: [...seen] };
    seen.length = 0;

    const { dataUrl, ...drawn } = await page.evaluate(
      (request) => window.drawSvgTrial(request),
      {
        svg: hostileSvg(probe.origin),
        size: SVG_CANVAS,
        // Inside the first <image>, and clear of everything but the flag.
        probes: [
          { x: 128, y: 128 },
          { x: 256, y: 400 },
        ],
        lingerMs: 1000,
      },
    );
    if (dataUrl) await save("svg.hostile.png", decodeDataUrl(dataUrl));
    const serverHits = probe.takeHits();
    const [imagePixel, flagPixel] = drawn.probePixels ?? [null, null];
    return {
      documents,
      hostile: {
        ...drawn,
        probePixels: undefined,
        drawnShare: round(drawn.drawnShare, 4),
        drawnShareAtNaturalSize: round(drawn.drawnShareAtNaturalSize, 4),
        control,
        serverHits,
        requestsSeen: [...seen],
        requestLeftPage: Object.keys(serverHits).length > 0 || seen.length > 0,
        /** Green where the outside image would be: it did not load. */
        imagePixel,
        /** Green: the script did not run. Red: it did. */
        flagPixel,
        scriptRan:
          Boolean(
            serverHits["/script-ran-image"] || serverHits["/script-ran-fetch"],
          ) || (flagPixel ? flagPixel[0] > 128 && flagPixel[1] < 128 : null),
      },
    };
  } finally {
    page.off("request", onRequest);
  }
}

/**
 * Paint the painter Scene's gradient and rays on a canvas at each time and
 * compare with a screenshot of the real layers.
 */
async function trialPainter(page, { pageSource, times, size }, save) {
  await page.evaluate((request) => window.openSceneTrial(request), {
    scene: pageSource,
    ...size,
  });
  const frames = [];
  try {
    for (const time of times) {
      await page.evaluate((seconds) => window.seekSceneTrial(seconds), time);
      const truth = await page.locator("#review-stage").screenshot();
      const painted = await page.evaluate(
        (seconds) => window.paintSceneTrial(seconds),
        time,
      );
      const png = decodeDataUrl(painted.dataUrl);
      const { mask: _mask, ...difference } = await comparePngs(truth, png);
      await save(`${PAINTER_SCENE.id}.t${time}.truth.png`, truth);
      await save(`${PAINTER_SCENE.id}.t${time}.painter.png`, png);
      frames.push({
        time,
        ...difference,
        differingShare: round(difference.differingShare, 5),
        meanAbsDiff: round(difference.meanAbsDiff, 3),
        ms: round(painted.ms),
      });
    }
  } finally {
    await page.evaluate(() => window.closeSceneTrial());
  }
  return { scene: PAINTER_SCENE.id, shows: PAINTER_SCENE.shows, frames };
}

/**
 * Open the trial page in a browser context of its own; with `policy`, the
 * page's document carries that Content Security Policy. Returns the page, its
 * context and the errors the page raises.
 */
async function openTrialPage(browser, origin, size, policy = null) {
  const context = await browser.newContext({
    viewport: {
      width: Math.max(1280, size.width),
      height: Math.max(720, size.height),
    },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const url = `${origin}/scripts/effect-trial/scene.html`;
  if (policy)
    await page.route(url, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          "content-security-policy": policy,
        },
      });
    });
  const pageErrors = [];
  // Any page error (including a failed module import) ends the wait early.
  const pageError = new Promise((_, reject) =>
    page.on("pageerror", (error) => {
      pageErrors.push(error.message);
      reject(error);
    }),
  );
  pageError.catch(() => undefined);
  await page.goto(url);
  await Promise.race([
    page.waitForFunction(() => window.sceneTrialReady === true, null, {
      timeout: 120_000,
    }),
    pageError,
  ]);
  return { page, context, pageErrors };
}

/**
 * The first snapshot a fresh page takes of the image Scene, by each of
 * `FIRST_SNAPSHOT_RECIPES`: an engine that has not decoded the images inside
 * the SVG yet may draw the SVG without them.
 */
async function trialFirstSnapshots(
  browser,
  origin,
  { pageSource, time, size },
  save,
) {
  const recipes = [];
  for (const { id, ...recipe } of FIRST_SNAPSHOT_RECIPES) {
    const { page, context } = await openTrialPage(browser, origin, size);
    try {
      await page.evaluate((request) => window.openSceneTrial(request), {
        scene: pageSource,
        ...size,
      });
      await page.evaluate((seconds) => window.seekSceneTrial(seconds), time);
      const truth = await page.locator("#review-stage").screenshot();
      const snapshot = await page.evaluate(
        (options) => window.snapshotSceneTrial(options),
        { strategy: "stylesheet", url: "data", ...recipe },
      );
      const entry = {
        recipe: id,
        ok: snapshot.ok,
        error: snapshot.error,
        ms: round(snapshot.ms.total),
      };
      if (snapshot.dataUrl) {
        const png = decodeDataUrl(snapshot.dataUrl);
        const { mask: _mask, ...difference } = await comparePngs(truth, png);
        Object.assign(entry, {
          differingShare: round(difference.differingShare, 5),
          meanAbsDiff: round(difference.meanAbsDiff, 3),
        });
        await save(`first.${id}.png`, png);
      }
      recipes.push(entry);
    } finally {
      await context.close();
    }
  }
  return { scene: IMAGE_SCENE, time, recipes };
}

/** The worst difference and the median time of each variant, by Scene. */
function summarize(scenes) {
  return Object.fromEntries(
    scenes.map((scene) => {
      const byVariant = {};
      for (const frame of scene.frames)
        for (const snapshot of frame.snapshots)
          (byVariant[snapshot.variant] ??= []).push(snapshot);
      return [
        scene.scene,
        Object.fromEntries(
          Object.entries(byVariant).map(([variant, snapshots]) => [
            variant,
            {
              ok: snapshots.every((snapshot) => snapshot.ok),
              tainted: snapshots.some((snapshot) => snapshot.tainted),
              worstDifferingShare: snapshots.some(
                (snapshot) => snapshot.differingShare === undefined,
              )
                ? null
                : Math.max(
                    ...snapshots.map((snapshot) => snapshot.differingShare),
                  ),
              worstMeanAbsDiff: snapshots.some(
                (snapshot) => snapshot.meanAbsDiff === undefined,
              )
                ? null
                : Math.max(
                    ...snapshots.map((snapshot) => snapshot.meanAbsDiff),
                  ),
              // Of the snapshots whose pixels could be read back.
              medianMs: median(
                snapshots
                  .filter((snapshot) => snapshot.ok)
                  .map((snapshot) => snapshot.ms.total),
              ),
            },
          ]),
        ),
      ];
    }),
  );
}

/**
 * Run the trial and return its measurements, by engine.
 *
 * - `engines`: any of `chromium`, `firefox`, `webkit` (default all three);
 * - `scenes`: ids of `TRIAL_SCENES` (default all);
 * - `variants`: ids of `SNAPSHOT_VARIANTS` (default all);
 * - `times`: seconds since each Scene started (default 0.1 and 1.5);
 * - `size`: the stage's `{ width, height }` in CSS pixels (default 960×600);
 * - `svg`: also draw the stand-alone SVG documents (default true);
 * - `painter`: also run the gradient-and-rays canvas painter (default true);
 * - `policy`: also repeat one Scene under the app's Content Security Policy
 *   (default true);
 * - `firstSnapshots`: also take a fresh page's first snapshot by each of the
 *   first-snapshot recipes (default true);
 * - `out`: a folder for the pictures, or null to keep none.
 *
 * An engine that cannot start or whose page fails is reported under its
 * `error`; the other engines still run.
 */
export async function runSceneTrial({
  engines = Object.keys(ENGINES),
  scenes = TRIAL_SCENES.map((scene) => scene.id),
  variants = SNAPSHOT_VARIANTS.map((variant) => variant.id),
  times = DEFAULT_TIMES,
  size = DEFAULT_SIZE,
  svg = true,
  painter = true,
  policy = true,
  firstSnapshots = true,
  out = null,
} = {}) {
  const pick = (list, ids, label) =>
    ids.map((id) => {
      const found = list.find((entry) => entry.id === id);
      if (!found) throw new Error(`Unknown ${label} “${id}”.`);
      return found;
    });
  const trialScenes = pick(TRIAL_SCENES, scenes, "Scene");
  const trialVariants = pick(SNAPSHOT_VARIANTS, variants, "variant");
  for (const engine of engines)
    if (!ENGINES[engine]) throw new Error(`Unknown engine “${engine}”.`);

  // The painter and image Scenes are resolved even when the caller's list
  // leaves them out.
  const imageScene = TRIAL_SCENES.find((scene) => scene.id === IMAGE_SCENE);
  const loaded = [
    ...trialScenes,
    ...(painter ? [PAINTER_SCENE] : []),
    ...((policy || firstSnapshots) && !trialScenes.includes(imageScene)
      ? [imageScene]
      : []),
  ];
  const sources = await Promise.all(
    loaded.map(async (scene) => {
      const source = await resolveAnyEffectSource(
        path.join(INCLUDED_SCENE_ROOT, scene.stem),
      );
      return scene.adapt
        ? { ...source, definition: scene.adapt(source.definition) }
        : source;
    }),
  );
  const contentPolicy = policy ? await appContentSecurityPolicy() : null;
  const allow = [webRoot, INCLUDED_SCENE_ROOT, ...(await sourceRoots(sources))];
  const server = await createServer({
    configFile: false,
    root: webRoot,
    publicDir: false,
    logLevel: "error",
    cacheDir: path.join(webRoot, "node_modules/.vite-effect-scene-trial"),
    define: {
      __ANIMAMA_DEV_BUILD__: "false",
      __ANIMAMA_APP_VERSION__: '"scene-trial"',
    },
    resolve: { alias: { "@": path.join(webRoot, "src") } },
    optimizeDeps: {
      entries: [path.join(webRoot, "scripts/effect-trial/scene.html")],
    },
    server: { host: "127.0.0.1", port: 0, fs: { strict: true, allow } },
  });
  const probe = await startProbeServer();
  const result = {
    size,
    times,
    threshold: THRESHOLD,
    out,
    contentPolicy,
    engines: {},
  };
  try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    // Every trial image lies in a served folder, as `effects:render` serves
    // Included effects.
    const imageUrl = async (file) => `${origin}/@fs${file}`;
    const pageSources = new Map();
    for (const [index, scene] of loaded.entries())
      pageSources.set(
        scene.id,
        await pageScene(sources[index], imageUrl, scene.id),
      );
    if (out) await mkdir(out, { recursive: true });

    for (const engine of engines) {
      const save = async (name, bytes) => {
        if (out) await writeFile(path.join(out, `${engine}.${name}`), bytes);
      };
      let browser;
      try {
        browser = await ENGINES[engine].launch(launchOptions(engine));
        const { page, pageErrors } = await openTrialPage(browser, origin, size);
        const sceneResults = [];
        for (const scene of trialScenes)
          sceneResults.push(
            await trialScene(
              page,
              {
                scene,
                pageSource: pageSources.get(scene.id),
                times,
                size,
                variants: trialVariants,
              },
              save,
            ),
          );
        const engineResult = {
          version: browser.version(),
          summary: summarize(sceneResults),
          scenes: sceneResults,
          painter: painter
            ? await trialPainter(
                page,
                {
                  pageSource: pageSources.get(PAINTER_SCENE.id),
                  times,
                  size,
                },
                save,
              )
            : null,
          svg: svg ? await trialSvg(page, probe, save) : null,
          firstSnapshots: null,
          underAppPolicy: null,
          pageErrors,
        };
        result.engines[engine] = engineResult;
        if (firstSnapshots)
          engineResult.firstSnapshots = await trialFirstSnapshots(
            browser,
            origin,
            {
              pageSource: pageSources.get(imageScene.id),
              time: times[0],
              size,
            },
            save,
          );
        if (contentPolicy) {
          const guarded = await openTrialPage(
            browser,
            origin,
            size,
            contentPolicy,
          );
          const scene = await trialScene(
            guarded.page,
            {
              scene: imageScene,
              pageSource: pageSources.get(imageScene.id),
              times: times.slice(0, 1),
              size,
              variants: pick(SNAPSHOT_VARIANTS, POLICY_VARIANTS, "variant"),
            },
            (name, bytes) => save(`policy.${name}`, bytes),
          );
          // Read before the check below adds a refusal of its own.
          const violations = await guarded.page.evaluate(() => [
            ...window.sceneTrialViolations,
          ]);
          engineResult.underAppPolicy = {
            policyApplied: await guarded.page.evaluate(() => {
              // An inline script the policy must refuse proves it is on.
              const script = document.createElement("script");
              script.textContent = "window.sceneTrialInlineScriptRan = true";
              document.head.append(script);
              return window.sceneTrialInlineScriptRan !== true;
            }),
            violations,
            summary: summarize([scene])[scene.scene],
            scene,
            pageErrors: guarded.pageErrors,
          };
        }
      } catch (error) {
        result.engines[engine] = {
          ...result.engines[engine],
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        await browser?.close();
      }
    }
    return result;
  } finally {
    await probe.close();
    await server.close();
  }
}

const USAGE =
  "Usage: node scripts/effect-scene-trial.mjs [--engine chromium|firefox|webkit|all] [--out <dir>]";

async function main(argv) {
  const values = { "--engine": "all" };
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!["--engine", "--out"].includes(name) || !value) {
      console.log(USAGE);
      return 2;
    }
    values[name] = value;
  }
  const engine = values["--engine"];
  if (engine !== "all" && !ENGINES[engine]) {
    console.log(USAGE);
    return 2;
  }
  const cwd = process.env.INIT_CWD ?? process.cwd();
  const result = await runSceneTrial({
    engines: engine === "all" ? Object.keys(ENGINES) : [engine],
    out: values["--out"] ? path.resolve(cwd, values["--out"]) : null,
  });
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  process.exit(await main(process.argv.slice(2)));
}
