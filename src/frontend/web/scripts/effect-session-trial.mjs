import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  AVATARS,
  DEFAULT_THRESHOLD,
  DEFAULT_TILE,
  VIEW_NAMES,
  VISIBLE_SHARE,
  artBaselineEffect,
  avatarFileUrl,
  captureStage,
  countChangedPixels,
  pageSources,
  rawRgba,
  sourceRoots,
  withRendererPage,
} from "./effect-render.mjs";
import { DEFAULT_CHECK_TIMES } from "./effect-check.mjs";
import {
  INCLUDED_CONTENT_ROOT,
  resolveAnyEffectSource,
} from "./effect-render-sources.mjs";

/**
 * Feasibility trial: can a page of the app run the visible-art check of
 * `pnpm -s effects check` without a browser screenshot?
 *
 * For Included Avatar Effects of each attachment kind and one Particle
 * Effect, on both Included Avatars, it counts the pixels the effect changes
 * three ways: from screenshots, as `effects check` does today, and from
 * WebGL frames a page reads back itself, through a renderer of its own and
 * through a render target on an existing renderer. It prints, as JSON, each
 * count, whether the page reaches the screenshot path's verdict for every
 * frame, the time a check takes and the longest main-thread block.
 *
 *   node scripts/effect-session-trial.mjs [--gl swiftshader|gpu]
 */

/** One Included effect per attachment kind, and one Particle Effect. */
export const SESSION_TRIAL_EFFECTS = [
  "vfx/avatar/heart_eyes",
  "vfx/avatar/sweat_drop",
  "vfx/avatar/blush",
  "vfx/avatar/streaming_tears",
  "vfx/avatar/heart_pop",
  "vfx/avatar/idea_bulb",
  "vfx/avatar/gray-silhouette",
  "vfx/particle/quark/heart-burst",
];

/** Chromium launch options for the software renderer or the machine's GPU. */
function launchFor(gl) {
  return {
    headless: true,
    // A preinstalled Chromium, where Playwright's own download is unavailable.
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args:
      gl === "swiftshader"
        ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
        : // Headless Chromium on macOS draws on the GPU only through Metal.
          process.platform === "darwin"
          ? ["--use-angle=metal"]
          : [],
  };
}

/** A frame shows the effect when at least this many pixels change. */
export const visibleFloor = (tile) =>
  Math.ceil(tile.width * tile.height * VISIBLE_SHARE);

/**
 * The effect and baseline variants of one source, as the page applies them:
 * a face effect's baseline keeps the effect with transparent stand-in art,
 * every other baseline is the bare Avatar (`effect-check.mjs`).
 */
async function trialCase(source, context) {
  const applied = await pageSources([source], context);
  const standIn = await artBaselineEffect(source, applied.effects[0]);
  return {
    id: source.stem,
    applied: { effects: applied.effects, particles: applied.particles },
    baseline: { effects: standIn ? [standIn] : [], particles: [] },
  };
}

/** Changed pixels per time and view between two screenshot captures. */
async function screenshotCounts(after, before, threshold) {
  const counts = [];
  for (const [time, views] of after.entries()) {
    const row = [];
    for (const [view, png] of views.entries()) {
      const [afterRgba, beforeRgba] = await Promise.all([
        rawRgba(png),
        rawRgba(before[time][view]),
      ]);
      row.push(
        countChangedPixels(afterRgba, beforeRgba, { threshold }).changed,
      );
    }
    counts.push(row);
  }
  return counts;
}

/**
 * Run the trial. Returns the page's measurements with, for each case and
 * Avatar, the screenshot path's counts and whether each strategy reaches the
 * same verdict for every frame.
 */
export async function runSessionTrial({
  effects = SESSION_TRIAL_EFFECTS,
  times = DEFAULT_CHECK_TIMES,
  views = VIEW_NAMES,
  tile = DEFAULT_TILE,
  threshold = DEFAULT_THRESHOLD,
  gl = "swiftshader",
  avatars = AVATARS,
} = {}) {
  const sources = [];
  for (const effect of effects)
    sources.push(
      await resolveAnyEffectSource(path.join(INCLUDED_CONTENT_ROOT, effect)),
    );
  const extraRoots = await sourceRoots(sources);
  const avatarsFor = (fsUrl) =>
    avatars.map((id) => ({ id, url: avatarFileUrl(fsUrl, id) }));

  // The screenshot path, as `effects check` runs it.
  const truth = await withRendererPage(
    { extraRoots },
    async ({ page, fsUrl, imageUrl }) => {
      const byCase = new Map();
      for (const source of sources) {
        const { applied, baseline } = await trialCase(source, {
          fsUrl,
          imageUrl,
        });
        const common = { tile, expression: null, clip: null, clipMedia: null };
        const capture = (variant) =>
          captureStage(page, {
            request: { ...common, ...variant, scenes: [] },
            avatars: avatarsFor(fsUrl),
            times,
            views,
          });
        const after = await capture(applied);
        const before = await capture(baseline);
        const perAvatar = new Map();
        for (const [index, avatar] of after.avatars.entries())
          perAvatar.set(
            avatar.id,
            await screenshotCounts(
              avatar.frames,
              before.avatars[index].frames,
              threshold,
            ),
          );
        byCase.set(source.stem, perAvatar);
      }
      return byCase;
    },
  );

  const measured = await withRendererPage(
    { extraRoots, pageDir: "effect-trial", launch: launchFor(gl) },
    async ({ page, fsUrl, imageUrl }) => {
      const cases = [];
      for (const source of sources)
        cases.push(await trialCase(source, { fsUrl, imageUrl }));
      return page.evaluate((request) => window.runEffectSessionTrial(request), {
        avatars: avatarsFor(fsUrl),
        cases,
        times,
        views,
        tile,
        threshold,
      });
    },
  );

  const floor = visibleFloor(tile);
  const verdicts = (counts) => counts.flat().map((count) => count >= floor);
  const round = (value) => Math.round(value * 10) / 10;
  return {
    gl,
    webglRenderer: measured.webglRenderer,
    tile,
    times,
    views,
    floor,
    sharedRendererMemory: measured.sharedRendererMemory,
    results: measured.results.map((result) => {
      const screenshot = truth.get(result.case).get(result.avatar);
      const expected = verdicts(screenshot);
      const strategy = (name) => ({
        applied: result[name].diagnostics.applied,
        warnings: result[name].diagnostics.warnings,
        counts: result[name].counts,
        matchesScreenshotVerdicts: verdicts(result[name].counts).every(
          (visible, index) => visible === expected[index],
        ),
        ms: round(result[name].ms),
        longestGapMs: round(result[name].longestGapMs),
      });
      return {
        case: result.case,
        avatar: result.avatar,
        screenshotCounts: screenshot,
        ownRenderer: strategy("ownRenderer"),
        renderTarget: strategy("renderTarget"),
        strategyMeanDifference: round(result.strategyMeanDifference),
      };
    }),
  };
}

const USAGE =
  "Usage: node scripts/effect-session-trial.mjs [--gl swiftshader|gpu]";

/** Command line entry: print the trial's measurements as JSON. */
export async function main(argv) {
  let gl = "swiftshader";
  for (let index = 0; index < argv.length; index += 1) {
    if (
      argv[index] !== "--gl" ||
      !["swiftshader", "gpu"].includes(argv[index + 1])
    ) {
      console.log(USAGE);
      return 2;
    }
    gl = argv[index + 1];
    index += 1;
  }
  console.log(JSON.stringify(await runSessionTrial({ gl }), null, 2));
  return 0;
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  process.exit(await main(process.argv.slice(2)));
}
