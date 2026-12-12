import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import type { Avatar } from "../Avatar";
import type { AnimaRuntimeMediaProvider } from "@/lib/runtime-content/AnimaRuntimeMediaCatalog";
import { ParticleVFXController } from "./ParticleVFXController";
import type { ParticleVFXCatalogEntry } from "./types";

const effect: ParticleVFXCatalogEntry = {
  id: "sparkle",
  label: "Sparkle",
  description: "Sparkles around the avatar.",
  assetPath: "/sparkle.json",
  defaultAnchor: "root",
  defaultDurationSec: 2,
  defaultFollowAnchor: false,
  defaultTransform: {
    offset: { x: 0, y: 0, z: 0 },
    depthOffset: 0,
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  },
  preloadTier: "none",
  performanceBudget: {
    maxDurationSec: 4,
    maxParticles: 100,
    loopingAllowed: false,
    canCoexist: true,
  },
};

function controllerFor(resolved: ParticleVFXCatalogEntry | null) {
  const avatar = {
    vrm: null,
    scene: new THREE.Scene(),
  } as unknown as Avatar;
  const catalog = {
    listParticleVFX: () => [],
    resolveParticleVFX: vi.fn().mockResolvedValue(resolved),
  } as unknown as AnimaRuntimeMediaProvider;
  return new ParticleVFXController(avatar, catalog);
}

/** A controller whose prefab load waits until the test releases it. */
function startingController() {
  const controller = controllerFor(effect);
  let releasePrefab: (prefab: THREE.Object3D) => void = () => {};
  let prefabRequested: () => void = () => {};
  const prefabStarted = new Promise<void>((resolve) => {
    prefabRequested = resolve;
  });
  const internals = controller as unknown as {
    _loadPrefab: (id: string, path: string) => Promise<THREE.Object3D>;
  };
  vi.spyOn(internals, "_loadPrefab").mockImplementation(() => {
    prefabRequested();
    return new Promise((resolve) => {
      releasePrefab = resolve;
    });
  });
  return {
    controller,
    prefabStarted,
    releasePrefab: () => releasePrefab(new THREE.Object3D()),
  };
}

describe("ParticleVFXController play outcome", () => {
  it("reports a play superseded mid-start as cancelled, not failed", async () => {
    const { controller, prefabStarted, releasePrefab } = startingController();
    const play = controller.playEffectOutcome({
      effectId: "sparkle",
      appliedId: "preview",
    });
    await prefabStarted;
    controller.clearEffect("preview");
    releasePrefab();

    await expect(play).resolves.toBe("cancelled");
    expect(controller.getSnapshot()).toMatchObject({
      warnings: [],
      lastError: null,
    });
  });

  it("reports a play outlived by its controller as cancelled", async () => {
    const { controller, prefabStarted, releasePrefab } = startingController();
    const play = controller.playEffectOutcome({
      effectId: "sparkle",
      appliedId: "preview",
    });
    await prefabStarted;
    controller.dispose();
    releasePrefab();

    await expect(play).resolves.toBe("cancelled");
  });

  it("reports an unknown effect as failed and keeps playEffect's boolean", async () => {
    const controller = controllerFor(null);

    await expect(
      controller.playEffectOutcome({ effectId: "missing" }),
    ).resolves.toBe("failed");
    await expect(controller.playEffect({ effectId: "missing" })).resolves.toBe(
      false,
    );
  });
});
