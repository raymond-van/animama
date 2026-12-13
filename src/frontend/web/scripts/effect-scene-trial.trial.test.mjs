import assert from "node:assert/strict";
import { test } from "node:test";

import sharp from "sharp";

import { comparePngs, runSceneTrial } from "./effect-scene-trial.mjs";

// One Chromium run serves every test: starting Vite and a browser is the slow
// part. Firefox and WebKit are measured by the command line only, since their
// builds are not installed everywhere.
const trial = runSceneTrial({
  engines: ["chromium"],
  scenes: ["confidence", "fear-b"],
  variants: ["stylesheet-data", "computed-data", "stylesheet-blob"],
  firstSnapshots: false,
});
trial.catch(() => undefined);

/** The Chromium measurements, or a failure naming why there are none. */
async function chromiumTrial() {
  const { engines } = await trial;
  assert.equal(engines.chromium.error, undefined);
  assert.deepEqual(engines.chromium.pageErrors, []);
  return engines.chromium;
}

// The real Scene layers, cloned into an SVG <foreignObject>, drawn on a canvas
// and read back, against a Playwright screenshot of the same paused stage.
test("a page-code snapshot of the Scene layers matches the screenshot", async () => {
  const { scenes } = await chromiumTrial();
  assert.deepEqual(
    scenes.map((scene) => [scene.scene, scene.layers]),
    [
      ["confidence", ["gradient", "rays", "scatter"]],
      ["fear-b", ["focus_lines"]],
    ],
  );
  // Image resampling and edge antialiasing differ between the two paths; the
  // measured shares are about 0.003 and 0.04.
  const tolerance = { confidence: 0.02, "fear-b": 0.08 };
  for (const scene of scenes) {
    assert.deepEqual(
      scene.frames.map((frame) => frame.time),
      [0.1, 1.5],
    );
    for (const frame of scene.frames) {
      const label = `${scene.scene} at ${frame.time}s`;
      // The paused stage is the same picture when screenshot again.
      assert.equal(frame.truthRepeatDifferingShare, 0, label);
      assert.ok(frame.animations > 0, `${label}: no animation was seeked`);
      const byVariant = Object.fromEntries(
        frame.snapshots.map((snapshot) => [snapshot.variant, snapshot]),
      );
      for (const variant of ["stylesheet-data", "computed-data"]) {
        const snapshot = byVariant[variant];
        assert.equal(snapshot.ok, true, `${label} ${variant}`);
        assert.equal(snapshot.tainted, false, `${label} ${variant}`);
        assert.equal(snapshot.sameSize, true, `${label} ${variant}`);
        assert.ok(
          snapshot.differingShare < tolerance[scene.scene],
          `${label} ${variant}: ${snapshot.differingShare} of pixels differ`,
        );
        assert.ok(
          snapshot.meanAbsDiff < 2,
          `${label} ${variant}: mean difference ${snapshot.meanAbsDiff}`,
        );
      }
      // Through a blob: URL the canvas may be tainted (it is in Chromium 145
      // and WebKit 26); that is reported, never thrown.
      const blob = byVariant["stylesheet-blob"];
      assert.ok(blob.ok || blob.tainted, JSON.stringify(blob.error));
      if (blob.tainted) {
        assert.equal(blob.error.step, "read");
        assert.equal(blob.error.name, "SecurityError");
      }
    }
  }
});

test("the snapshot works under the app's Content Security Policy", async () => {
  const { underAppPolicy } = await chromiumTrial();
  assert.equal(underAppPolicy.policyApplied, true);
  assert.deepEqual(underAppPolicy.pageErrors, []);
  for (const variant of ["stylesheet-data", "computed-data"]) {
    const summary = underAppPolicy.summary[variant];
    assert.equal(summary.ok, true, variant);
    assert.equal(summary.tainted, false, variant);
    // Measured about 0.018: a marquee and two scatters of resampled images.
    assert.ok(
      summary.worstDifferingShare < 0.06,
      `${variant}: ${summary.worstDifferingShare} of pixels differ`,
    );
  }
});

// The alternative to a snapshot, sized on two layer kinds.
test("a canvas painter draws the gradient and rays as the layers do", async () => {
  const { painter } = await chromiumTrial();
  assert.equal(painter.frames.length, 2);
  for (const frame of painter.frames) {
    assert.equal(frame.sameSize, true);
    // Measured about 0.002: the antialiased edges of the rays.
    assert.ok(
      frame.differingShare < 0.02,
      `at ${frame.time}s ${frame.differingShare} of pixels differ`,
    );
  }
});

test("restricted SVG draws as an image without requests or scripts", async () => {
  const { svg } = await chromiumTrial();
  assert.deepEqual(
    svg.documents.map((document) => document.id),
    ["sized-gradients", "viewbox-only", "clip-mask-use"],
  );
  for (const document of svg.documents) {
    assert.equal(document.loaded, true, document.id);
    assert.equal(document.tainted, false, document.id);
    assert.equal(document.error, null, document.id);
    assert.ok(document.drawnShare > 0.1, `${document.id} drew nothing`);
  }
  const { hostile } = svg;
  // The page's own request was counted both ways, so the counters work.
  assert.deepEqual(hostile.control.serverHits, { "/control": 1 });
  assert.equal(hostile.control.requestsSeen.length, 1);
  // The SVG's outside image, outside <use> and script reached nothing.
  assert.deepEqual(hostile.serverHits, {});
  assert.deepEqual(hostile.requestsSeen, []);
  assert.equal(hostile.requestLeftPage, false);
  assert.equal(hostile.scriptRan, false);
  assert.deepEqual(hostile.flagPixel, [0, 255, 0, 255]);
  assert.equal(hostile.loaded, true);
  assert.equal(hostile.tainted, false);
});

test("comparePngs reports the share and size of the difference", async () => {
  const flat = (background) =>
    sharp({ create: { width: 4, height: 2, channels: 4, background } })
      .png()
      .toBuffer();
  const [grey, nearGrey, white] = await Promise.all([
    flat("#808080"),
    flat("#848484"),
    flat("#ffffff"),
  ]);
  const same = await comparePngs(grey, nearGrey);
  // Four of 255 apart on three channels: within the threshold of 8.
  assert.equal(same.differingShare, 0);
  assert.equal(same.maxDiff, 4);
  assert.equal(same.meanAbsDiff, 3);
  const different = await comparePngs(grey, white);
  assert.equal(different.differingShare, 1);
  assert.equal(different.maxDiff, 127);
  const resized = await comparePngs(
    grey,
    await sharp({
      create: { width: 2, height: 2, channels: 4, background: "#808080" },
    })
      .png()
      .toBuffer(),
  );
  assert.equal(resized.sameSize, false);
});
