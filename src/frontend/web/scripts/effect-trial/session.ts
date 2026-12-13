import * as THREE from "three";

import type { PreviewParticleEffect } from "@/lib/avatar/motion-authoring/preview/previewMedia";

import {
  EffectSession,
  placeCamera,
  seedRandom,
  type AvatarDiagnostics,
  type ViewName,
} from "../effect-render/session";
import {
  addChatLights,
  chatPortraitFraming,
  createStage,
  type EffectSource,
} from "../effect-render/stage";

/**
 * Feasibility trial for effect checks in a page (driven by
 * `scripts/effect-session-trial.mjs`).
 *
 * `pnpm -s effects check` proves an effect shows by comparing browser
 * screenshots. A page of the app cannot take one, so this trial applies the
 * same effects on production Avatars and reads the frames back from WebGL,
 * two ways: from a renderer of its own, and from a render target on a
 * renderer that already exists (as the Generate page's preview renderer
 * would). Each frame is laid over the review stage's backdrop, as the
 * screenshot shows it, and compared with a baseline frame. The runner
 * compares the counts with the screenshot path.
 */

/** The review stage's backdrop (`reviewStage.tsx`), under a transparent canvas. */
const BACKDROP = [0x8e, 0x90, 0x97] as const;

type Variant = { effects: EffectSource[]; particles: PreviewParticleEffect[] };

type TrialCase = { id: string; applied: Variant; baseline: Variant };

type TrialRequest = {
  avatars: { id: string; url: string }[];
  cases: TrialCase[];
  times: number[];
  views: ViewName[];
  tile: { width: number; height: number };
  threshold: number;
};

type Strategy = "ownRenderer" | "renderTarget";

type Capture = {
  diagnostics: AvatarDiagnostics;
  /** One opaque RGBA frame per time and view, top row first. */
  frames: Uint8ClampedArray[];
};

const SRGB_FROM_LINEAR = Uint8Array.from({ length: 256 }, (_, value) => {
  const linear = value / 255;
  const encoded =
    linear <= 0.0031308
      ? linear * 12.92
      : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
  return Math.round(encoded * 255);
});

/**
 * Lay premultiplied WebGL pixels (bottom row first) over the backdrop.
 * `linear` pixels are a render target's and are encoded to sRGB first.
 */
function overBackdrop(
  pixels: Uint8Array,
  width: number,
  height: number,
  linear: boolean,
): Uint8ClampedArray {
  const frame = new Uint8ClampedArray(pixels.length);
  const rowLength = width * 4;
  for (let line = 0; line < height; line += 1) {
    const from = (height - 1 - line) * rowLength;
    const to = line * rowLength;
    for (let offset = 0; offset < rowLength; offset += 4) {
      const alpha = pixels[from + offset + 3]! / 255;
      for (let channel = 0; channel < 3; channel += 1) {
        let value = pixels[from + offset + channel]!;
        if (linear && alpha > 0) {
          const straight = Math.min(255, Math.round(value / alpha));
          value = SRGB_FROM_LINEAR[straight]! * alpha;
        }
        frame[to + offset + channel] = value + (1 - alpha) * BACKDROP[channel]!;
      }
      frame[to + offset + 3] = 255;
    }
  }
  return frame;
}

/** Pixels whose largest channel difference exceeds `threshold`. */
function changedPixels(
  after: Uint8ClampedArray,
  before: Uint8ClampedArray,
  threshold: number,
): number {
  let changed = 0;
  for (let offset = 0; offset < after.length; offset += 4) {
    const delta = Math.max(
      Math.abs(after[offset]! - before[offset]!),
      Math.abs(after[offset + 1]! - before[offset + 1]!),
      Math.abs(after[offset + 2]! - before[offset + 2]!),
    );
    if (delta > threshold) changed += 1;
  }
  return changed;
}

/** Mean absolute channel difference of two frames. */
function meanDifference(
  left: Uint8ClampedArray,
  right: Uint8ClampedArray,
): number {
  let total = 0;
  for (let offset = 0; offset < left.length; offset += 4)
    for (let channel = 0; channel < 3; channel += 1)
      total += Math.abs(left[offset + channel]! - right[offset + channel]!);
  return total / ((left.length / 4) * 3);
}

/** The longest gap between timer ticks while `work` runs: a main-thread block. */
async function withLongestGap<T>(
  work: () => Promise<T>,
): Promise<{ value: T; longestGapMs: number }> {
  let longestGapMs = 0;
  let last = performance.now();
  let running = true;
  const tick = () => {
    const now = performance.now();
    longestGapMs = Math.max(longestGapMs, now - last);
    last = now;
    if (running) setTimeout(tick, 0);
  };
  setTimeout(tick, 0);
  try {
    return { value: await work(), longestGapMs };
  } finally {
    running = false;
    longestGapMs = Math.max(longestGapMs, performance.now() - last);
  }
}

/** A renderer that outlives the trial's sessions, standing in for a preview's. */
let shared: ReturnType<typeof createStage> | null = null;

/**
 * Open one Avatar with `variant` applied and read a frame for each time and
 * view. `ownRenderer` creates and disposes a renderer for the capture;
 * `renderTarget` draws through a render target on the shared renderer.
 */
async function capture(
  strategy: Strategy,
  avatar: { id: string; url: string },
  variant: Variant,
  request: TrialRequest,
): Promise<Capture> {
  const { width, height } = request.tile;
  seedRandom(0x5eed);
  const own = strategy === "ownRenderer" ? createStage(width, height) : null;
  const renderer = own?.renderer ?? shared!.renderer;
  const scene = own?.scene ?? new THREE.Scene();
  if (!own) addChatLights(scene);
  const camera =
    own?.camera ?? new THREE.PerspectiveCamera(35, width / height, 0.01, 20);
  const target = own
    ? null
    : new THREE.WebGLRenderTarget(width, height, { samples: 4 });
  const pixels = new Uint8Array(width * height * 4);
  let session: EffectSession | null = null;
  try {
    session = await EffectSession.open(
      avatar.url,
      camera,
      renderer.domElement,
      {
        clip: null,
        clipMedia: null,
        expression: null,
        particles: variant.particles,
      },
    );
    scene.add(session.avatar.scene!);
    const framing = chatPortraitFraming(session.avatar);
    await session.apply(variant);
    const frames: Uint8ClampedArray[] = [];
    for (const time of request.times) {
      await session.advanceTo(time);
      for (const view of request.views) {
        placeCamera(camera, view, session.avatar, framing);
        if (target) {
          renderer.setRenderTarget(target);
          renderer.render(scene, camera);
          renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
          renderer.setRenderTarget(null);
        } else {
          renderer.render(scene, camera);
          const gl = renderer.getContext();
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        }
        frames.push(overBackdrop(pixels, width, height, Boolean(target)));
      }
    }
    return { diagnostics: session.diagnostics(avatar.id), frames };
  } finally {
    if (session?.avatar.scene) scene.remove(session.avatar.scene);
    session?.dispose();
    target?.dispose();
    own?.disposeRenderer();
  }
}

/** What three counts as held by a renderer. */
function memoryOf(renderer: THREE.WebGLRenderer) {
  return { ...renderer.info.memory };
}

/**
 * Run every case on every Avatar with both strategies. Returns, per case,
 * Avatar and strategy: the diagnostics after applying, the changed pixels of
 * each frame against the baseline (`counts[time][view]`), the time the whole
 * check took and the longest main-thread block in it.
 */
async function runEffectSessionTrial(request: TrialRequest) {
  shared = createStage(640, 480);
  const sharedBefore = memoryOf(shared.renderer);
  const results = [];
  try {
    for (const trialCase of request.cases) {
      for (const avatar of request.avatars) {
        const byStrategy: Partial<Record<Strategy, Capture>> = {};
        const entry: Record<string, unknown> = {
          case: trialCase.id,
          avatar: avatar.id,
        };
        for (const strategy of ["ownRenderer", "renderTarget"] as const) {
          const started = performance.now();
          const { value, longestGapMs } = await withLongestGap(async () => {
            const applied = await capture(
              strategy,
              avatar,
              trialCase.applied,
              request,
            );
            const baseline = await capture(
              strategy,
              avatar,
              trialCase.baseline,
              request,
            );
            return { applied, baseline };
          });
          byStrategy[strategy] = value.applied;
          const counts: number[][] = [];
          request.times.forEach((_, timeIndex) => {
            counts.push(
              request.views.map((__, viewIndex) => {
                const index = timeIndex * request.views.length + viewIndex;
                return changedPixels(
                  value.applied.frames[index]!,
                  value.baseline.frames[index]!,
                  request.threshold,
                );
              }),
            );
          });
          entry[strategy] = {
            diagnostics: value.applied.diagnostics,
            counts,
            ms: performance.now() - started,
            longestGapMs,
          };
        }
        // How far the two strategies' pictures are apart, frame by frame.
        entry.strategyMeanDifference = Math.max(
          ...byStrategy.ownRenderer!.frames.map((frame, index) =>
            meanDifference(frame, byStrategy.renderTarget!.frames[index]!),
          ),
        );
        results.push(entry);
      }
    }
    const gl = shared.renderer.getContext();
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      webglRenderer: debug
        ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL))
        : "unknown",
      results,
      sharedRendererMemory: {
        before: sharedBefore,
        after: memoryOf(shared.renderer),
      },
    };
  } finally {
    shared.disposeRenderer();
    shared = null;
  }
}

declare global {
  interface Window {
    runEffectSessionTrial: typeof runEffectSessionTrial;
    effectRendererReady: boolean;
  }
}

window.runEffectSessionTrial = runEffectSessionTrial;
window.effectRendererReady = true;
