import { afterEach, describe, expect, it, vi } from "vitest";
import { PocketTTSCore } from "@/lib/speech/pocket/index.js";
import { shouldStartAdaptivePlayback } from "./core/adaptive-playback";
// @ts-expect-error -- the worker's dependency-free helpers are plain JavaScript.
import { estimateAudioDuration } from "../../../../public/tts/workers/pocket-runtime.js";

afterEach(() => vi.restoreAllMocks());

function setup(strategy = "adaptive") {
  const core = new PocketTTSCore({ playbackStrategy: strategy });
  const played: Float32Array[] = [];
  core.player = {
    playAudio: vi.fn((audio: Float32Array) => played.push(audio)),
    notifyStreamEnded: vi.fn(),
    getPlaybackStatus: () => ({ worklet: { bufferLevelMs: 0, underruns: 0 } }),
  };
  core.isGenerating = true;
  core.activeGenerationId = "current";
  core._resetGenerationMetrics();
  return { core, played };
}

describe("Pocket duration estimate", () => {
  it("errs longer than speech at the slowest measured token rate", () => {
    expect(estimateAudioDuration([39])).toBeGreaterThan(10);
    expect(estimateAudioDuration([54])).toBeGreaterThan(10);
  });

  it("includes all text chunks and only the gaps between them", () => {
    expect(estimateAudioDuration([14, 21], 0.2)).toBeCloseTo(10.2);
    expect(estimateAudioDuration([14], 0.2)).toBe(4);
    expect(estimateAudioDuration([], 0.2)).toBe(0);
  });
});

describe("Pocket adaptive start rule", () => {
  it("streams at real time or faster without a length estimate", () => {
    expect(shouldStartAdaptivePlayback(0.24, 0.24, NaN, 1)).toBe(true);
    expect(shouldStartAdaptivePlayback(0.24, 0.24, NaN, 2)).toBe(true);
  });

  it("waits until the buffer covers the remaining generation shortfall", () => {
    expect(shouldStartAdaptivePlayback(4, 4, 10, 0.5)).toBe(false);
    expect(shouldStartAdaptivePlayback(5, 5, 10, 0.5)).toBe(true);
    expect(shouldStartAdaptivePlayback(7, 7, 10, 0.25)).toBe(false);
    expect(shouldStartAdaptivePlayback(7.5, 7.5, 10, 0.25)).toBe(true);
  });

  it("handles an exhausted estimate and waits for usable speed and length", () => {
    expect(shouldStartAdaptivePlayback(11, 11, 10, 0.5)).toBe(true);
    expect(shouldStartAdaptivePlayback(1, 1, NaN, 0.5)).toBe(false);
    expect(shouldStartAdaptivePlayback(1, 1, 0, 0.5)).toBe(false);
    expect(shouldStartAdaptivePlayback(1, 1, 10, 0)).toBe(false);
    expect(shouldStartAdaptivePlayback(1, 1, 10, NaN)).toBe(false);
  });
});

describe("Pocket adaptive playback", () => {
  it("starts slow synthesis before stream end and plays each chunk exactly once", () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { core, played } = setup();
    const chunks = Array.from({ length: 10 }, () => new Float32Array(24000));
    for (let index = 0; index < chunks.length; index++) {
      now += 2000;
      core._handleAudioChunk(
        chunks[index],
        {
          chunkDuration: 1,
          genTimeSec: 2,
          estimatedTotalDurationSec: 10,
          isFirst: index === 0,
        },
        "current",
      );
      if (index === 3) expect(played).toHaveLength(0);
      if (index === 4) expect(played).toHaveLength(5);
    }
    core._handleStreamEnd("current");
    expect(played).toHaveLength(chunks.length);
    played.forEach((chunk, index) => expect(chunk).toBe(chunks[index]));
    expect(core.player.notifyStreamEnded).toHaveBeenCalledOnce();
  });

  it("streams a fast machine's first chunk", () => {
    const { core, played } = setup();
    const audio = new Float32Array(24000);
    core._handleAudioChunk(
      audio,
      {
        chunkDuration: 1,
        genTimeSec: 0.5,
        isFirst: true,
        estimatedTotalDurationSec: 10,
      },
      "current",
    );
    expect(played).toEqual([audio]);
  });

  it("flushes a short or overestimated reply on stream end", () => {
    const { core, played } = setup();
    const audio = new Float32Array(24000);
    core._handleAudioChunk(
      audio,
      {
        chunkDuration: 1,
        genTimeSec: 2,
        isFirst: true,
        estimatedTotalDurationSec: 100,
      },
      "current",
    );
    expect(played).toHaveLength(0);
    core._handleStreamEnd("current");
    expect(played).toEqual([audio]);
    core._handleStreamEnd("current");
    expect(played).toEqual([audio]);
  });

  it("keeps explicit buffer_all and stream strategies", () => {
    for (const strategy of ["stream", "buffer_all"]) {
      const { core, played } = setup(strategy);
      const audio = new Float32Array(24000);
      core._handleAudioChunk(
        audio,
        {
          chunkDuration: 1,
          genTimeSec: 0.5,
          isFirst: true,
          estimatedTotalDurationSec: 1,
        },
        "current",
      );
      expect(played).toHaveLength(strategy === "stream" ? 1 : 0);
      core._handleStreamEnd("current");
      expect(played).toEqual([audio]);
    }
  });

  it("flushes missing estimates without ending a preserved playback stream", () => {
    const { core, played } = setup();
    core.activeGenerationOptions = { preservePlayback: true, endStream: false };
    const audio = new Float32Array(24000);
    core._handleAudioChunk(
      audio,
      {
        chunkDuration: 1,
        genTimeSec: 2,
        isFirst: true,
      },
      "current",
    );
    expect(played).toHaveLength(0);
    core._handleStreamEnd("current");
    expect(played).toEqual([audio]);
    expect(core.player.notifyStreamEnded).not.toHaveBeenCalled();
    expect(core.isGenerating).toBe(false);
  });

  it("includes inter-chunk silence and ignores stale generations", () => {
    const { core, played } = setup();
    const first = new Float32Array(24000);
    const gap = new Float32Array(2400);
    const last = new Float32Array(24000);
    const metrics = {
      chunkDuration: 1,
      genTimeSec: 2,
      estimatedTotalDurationSec: 4.2,
    };
    core._handleAudioChunk(first, { ...metrics, isFirst: true }, "current");
    core._handleAudioChunk(gap, { isSilence: true }, "current");
    core._handleAudioChunk(last, metrics, "stale");
    core._handleStreamEnd("stale");
    expect(played).toHaveLength(0);
    core._handleAudioChunk(last, metrics, "current");
    expect(played).toEqual([first, gap, last]);
    core._handleStreamEnd("current");
    expect(played).toHaveLength(3);
  });

  it("resets duration and buffer state for the next generation", () => {
    const { core, played } = setup();
    const oldAudio = new Float32Array(24000);
    core._handleAudioChunk(
      oldAudio,
      {
        chunkDuration: 1,
        genTimeSec: 2,
        estimatedTotalDurationSec: 100,
      },
      "current",
    );
    core._resetGenerationMetrics();
    const newAudio = new Float32Array(24000);
    core._handleAudioChunk(
      newAudio,
      {
        chunkDuration: 1,
        genTimeSec: 2,
        estimatedTotalDurationSec: 4,
        isFirst: true,
      },
      "current",
    );
    expect(played).toHaveLength(0);
    core._handleStreamEnd("current");
    expect(played).toEqual([newAudio]);
  });
});
