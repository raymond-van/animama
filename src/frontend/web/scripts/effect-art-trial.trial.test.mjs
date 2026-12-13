import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compareRgba,
  pngFormatChecks,
  runArtTrial,
} from "./effect-art-trial.mjs";

/** What `effects:assets check` finds in each seeded image, in its order. */
const SEEDED_FINDINGS = {
  clean: [],
  "white-background": ["no_alpha", "solid_background"],
  checkerboard: ["no_alpha", "checkerboard"],
  "wide-margins": ["padding"],
  "alpha-noise": ["near_opaque", "faint_alpha"],
  "white-background-2048": ["no_alpha", "solid_background"],
};

/**
 * Included art with see-through pixels and with colour under alpha 0, which
 * a canvas decodes and encodes inexactly.
 */
const TRANSLUCENT_ART = "blush_band/blush_band.png";

// One page run serves every page test: starting Vite and Chromium is the slow
// part. The seeded images cover one clean image and each fault.
const trial = runArtTrial({ included: [TRANSLUCENT_ART] });
trial.catch(() => undefined);

// The art checks (`pixelIssues`, in a page and in a worker, on pixels the
// page decoded) against what `effects:assets check` reports for the same file.
test("art findings agree between the command line, a page and a worker", async () => {
  const images = (await trial).images.filter(({ kind }) => kind === "seeded");
  assert.deepEqual(
    images.map((image) => image.id),
    Object.keys(SEEDED_FINDINGS),
  );
  for (const { id, findings } of images) {
    assert.deepEqual(findings.node, SEEDED_FINDINGS[id], `${id}: check`);
    // `pixelIssues` is `checkImage` less the file size and dimension codes.
    assert.equal(findings.nodePixelIssuesMatchCheckImage, true, id);
    assert.deepEqual(findings.page, findings.node, `${id}: page`);
    assert.deepEqual(findings.worker, findings.node, `${id}: worker`);
  }
});

// The art fixes (remove the backdrop, alpha thresholds, edge bleed) on the
// same RGBA in a worker and on the page's main thread.
test("a worker fixes art to the same pixels as the main thread", async () => {
  const { fixes } = await trial;
  assert.deepEqual(
    fixes.map((fix) => fix.id),
    Object.keys(SEEDED_FINDINGS).filter((id) => id !== "clean"),
  );
  for (const fix of fixes) {
    assert.equal(fix.workerMatchesPage, true, `${fix.id}: worker`);
    // The page against the command line, on the same decoded pixels.
    assert.equal(fix.pageMatchesNode, true, `${fix.id}: page against Node`);
  }
  // Only a painted backdrop is removed.
  assert.deepEqual(
    fixes.map((fix) => fix.background),
    ["solid", "checkerboard", null, null, "solid"],
  );
});

// The JavaScript PNG codec (`effect-art-png.mjs`) in a page and its worker,
// against sharp's raw pixels.
test("the JavaScript codec decodes translucent art to sharp's pixels", async () => {
  const image = (await trial).images.find(({ id }) => id === TRANSLUCENT_ART);
  const { js } = image.decode;
  assert.ok(
    js.alpha128to254.pixels + js.alpha4to127.pixels > 0,
    "the art has see-through pixels",
  );
  assert.equal(js.exact, true, "page");
  assert.equal(js.workerMatchesMain, true, "worker");
  assert.equal(js.nodeExact, true, "Node");
  assert.equal(js.hadAlphaMatchesSharp, true);
});

test("the JavaScript codec keeps colour under alpha 0 through a round trip", async () => {
  const { encodes, fixes } = await trial;
  // The Included art as it is, and each seeded fault after its edge bleed.
  const written = [...encodes, ...fixes];
  assert.equal(written.length, 6);
  for (const { id, png } of written) {
    assert.ok(png.js.alpha0.coloured > 0, `${id}: has hidden colour`);
    // The page decodes the worker's PNG back to the pixels it encoded...
    assert.equal(png.js.pageRoundTripExact, true, `${id}: round trip`);
    // ...and sharp reads the same pixels from that file.
    assert.equal(png.js.exact, true, `${id}: sharp`);
  }
});

// Every PNG kind the codec reads, and every kind it refuses, against sharp.
test("the JavaScript codec reads or refuses each kind of PNG as expected", async () => {
  const checks = await pngFormatChecks();
  assert.ok(checks.length >= 17);
  for (const check of checks) assert.equal(check.ok, true, check.name);
});

test("pixels are compared by how visible the reference pixel is", () => {
  // Opaque, half see-through, faint, and fully transparent with a colour.
  const reference = [9, 9, 9, 255, 9, 9, 9, 128, 90, 9, 9, 1, 10, 20, 30, 0];
  // What a premultiplying canvas returns: faint and hidden colour is lost.
  const candidate = [9, 9, 9, 255, 10, 9, 9, 128, 0, 0, 0, 1, 0, 0, 0, 0];
  const compared = compareRgba(reference, candidate);
  assert.deepEqual(compared.alpha, { differingPixels: 0, maxDifference: 0 });
  assert.equal(compared.alpha255.differingPixels, 0);
  assert.equal(compared.alpha128to254.rgbMaxDifference, 1);
  assert.equal(compared.alpha1to3.rgbMaxDifference, 90);
  assert.deepEqual(compared.alpha0, {
    pixels: 1,
    differingPixels: 1,
    rgbMaxDifference: 30,
    rgbMeanDifference: 30,
    coloured: 1,
  });
  assert.deepEqual(compareRgba(reference, reference.slice(4)), {
    sameSize: false,
  });
});
