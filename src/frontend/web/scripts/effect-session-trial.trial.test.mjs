import assert from "node:assert/strict";
import test from "node:test";

import { runSessionTrial, visibleFloor } from "./effect-session-trial.mjs";

/**
 * The stable facts of the effect check trial: a page that reads its own WebGL
 * frames reaches the verdicts `effects check` reaches from screenshots, for
 * art on the face and for art beside the Avatar.
 */
test(
  "a page counts an effect's visible pixels as the screenshot path does",
  { timeout: 600_000 },
  async () => {
    const trial = await runSessionTrial({
      effects: ["vfx/avatar/sweat_drop", "vfx/avatar/idea_bulb"],
      avatars: ["Annie"],
    });
    assert.equal(trial.floor, visibleFloor(trial.tile));
    assert.equal(trial.results.length, 2);
    for (const result of trial.results) {
      assert.ok(
        result.screenshotCounts.flat().some((count) => count >= trial.floor),
        `${result.case} shows in the screenshot path`,
      );
      for (const strategy of ["ownRenderer", "renderTarget"]) {
        assert.equal(result[strategy].applied, true);
        assert.deepEqual(result[strategy].warnings, []);
        assert.equal(
          result[strategy].matchesScreenshotVerdicts,
          true,
          `${result.case} ${strategy} verdicts`,
        );
      }
      // On the software renderer a renderer of the page's own gives the
      // screenshot's pixels exactly.
      assert.deepEqual(result.ownRenderer.counts, result.screenshotCounts);
    }
  },
);
