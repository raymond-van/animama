import { expect, type Locator } from "playwright/test";

import type { EvidenceAttachment } from "../fixtures/animama";
import {
  observePlaybackWindow,
  type ExpectedPlaybackTarget,
  type PlaybackObservation,
} from "./playback-observation";

type BaseProof = {
  evidence: EvidenceAttachment;
  evidenceName: string;
  expectedTarget: ExpectedPlaybackTarget;
  surface: Locator;
  surfaceKind?: PlaybackObservation["surface"];
};

type ClipObservationChannel = "poseClip" | "reactionClip";

function advances(values: readonly number[], minimumDelta = 0.04): boolean {
  if (values.length < 2) return false;
  return Math.max(...values) - Math.min(...values) >= minimumDelta;
}

function eventIds(
  samples: readonly PlaybackObservation[],
  channel: ClipObservationChannel,
): Set<string> {
  return new Set(
    samples.flatMap((sample) => sample.motion[channel]?.firedEventIds ?? []),
  );
}

function effectIds(
  samples: readonly PlaybackObservation[],
  channel: "particle" | "avatar" | "scene",
): Set<string> {
  return new Set(
    samples.flatMap((sample) =>
      sample.effects[channel].map((effect) => effect.runtimeId),
    ),
  );
}

function containsAll(actual: Set<string>, expected: readonly string[]) {
  return expected.every((item) => actual.has(item));
}

/** Prove a selected VRMA action is weighted and advancing. */
export function proveVrmaPlayback(
  args: BaseProof,
): Promise<PlaybackObservation[]> {
  return observePlaybackWindow({
    ...args,
    until: (samples) => {
      const states = samples.flatMap((sample) =>
        sample.motion.vrma.filter(
          (item) =>
            item.runtimeId === args.expectedTarget.runtimeId && item.active,
        ),
      );
      return (
        states.some((state) => state.weight > 0) &&
        advances(states.map((state) => state.playheadSec))
      );
    },
  });
}

/** Prove an Anima pose clip, skeleton resolution, events, and time progression. */
export function provePoseClipPlayback(
  args: BaseProof & {
    expectedAvatarEffects?: readonly string[];
    expectedEventIds?: readonly string[];
    expectedSceneEffects?: readonly string[];
    maxMissingBones?: number;
  },
): Promise<PlaybackObservation[]> {
  return observePlaybackWindow({
    ...args,
    until: (samples) => {
      const clips = samples.flatMap((sample) => {
        const clip = sample.motion.poseClip;
        return clip?.runtimeId === args.expectedTarget.runtimeId ? [clip] : [];
      });
      return (
        clips.some(
          (clip) =>
            clip.active &&
            clip.resolvedBoneCount > 0 &&
            clip.missingBoneCount <= (args.maxMissingBones ?? 0),
        ) &&
        advances(clips.map((clip) => clip.playheadSec)) &&
        containsAll(
          eventIds(samples, "poseClip"),
          args.expectedEventIds ?? [],
        ) &&
        containsAll(
          effectIds(samples, "avatar"),
          args.expectedAvatarEffects ?? [],
        ) &&
        containsAll(
          effectIds(samples, "scene"),
          args.expectedSceneEffects ?? [],
        )
      );
    },
  });
}

/** Prove reaction timing, expression thresholds, fired events, and VFX lanes. */
export function proveReactionPlayback(
  args: BaseProof & {
    expressionThresholds: Readonly<Record<string, number>>;
    expectedAvatarEffects: readonly string[];
    expectedEventIds: readonly string[];
    expectedParticleEffects: readonly string[];
    expectedSceneEffects: readonly string[];
  },
): Promise<PlaybackObservation[]> {
  return observePlaybackWindow({
    ...args,
    until: (samples) => {
      const clips = samples.flatMap((sample) => {
        const clip = sample.motion.reactionClip;
        return clip?.runtimeId === args.expectedTarget.runtimeId ? [clip] : [];
      });
      const expressionsPass = Object.entries(args.expressionThresholds).every(
        ([name, threshold]) =>
          samples.some(
            (sample) => (sample.expressions[name] ?? 0) >= threshold,
          ),
      );
      const controllerError = samples.some((sample) =>
        sample.diagnostics.some(
          (diagnostic) =>
            (diagnostic.channel === "particle_vfx" ||
              diagnostic.channel === "avatar_vfx") &&
            (diagnostic.code === "controller_error" ||
              diagnostic.code === "controller_unavailable"),
        ),
      );
      return (
        clips.some((clip) => clip.active && Boolean(clip.phase)) &&
        advances(clips.map((clip) => clip.playheadSec)) &&
        expressionsPass &&
        containsAll(eventIds(samples, "reactionClip"), args.expectedEventIds) &&
        containsAll(effectIds(samples, "avatar"), args.expectedAvatarEffects) &&
        containsAll(
          effectIds(samples, "particle"),
          args.expectedParticleEffects,
        ) &&
        containsAll(effectIds(samples, "scene"), args.expectedSceneEffects) &&
        !controllerError
      );
    },
  });
}

/** Prove the dock remains at its default bottom-right viewport position. */
export async function expectBottomRightDock(dock: Locator): Promise<void> {
  const box = await dock.boundingBox();
  const viewport = dock.page().viewportSize();
  if (!box || !viewport)
    throw new Error("Preview Dock has no measurable viewport box.");
  expect(Math.abs(viewport.width - (box.x + box.width))).toBeLessThanOrEqual(
    20,
  );
  expect(Math.abs(viewport.height - (box.y + box.height))).toBeLessThanOrEqual(
    20,
  );
}
