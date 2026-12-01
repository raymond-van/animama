import { describe, expect, it } from "vitest";

import {
  decodeLipSyncCapture,
  encodeLipSyncCapture,
  type LipSyncCapture,
} from "./capture-file";

const capture: LipSyncCapture = {
  id: "reply-1",
  provider: "audiocpp",
  sampleRate: 44_100,
  pcm: new Int16Array([0, 1, -1, 0x7fff, -0x8000]),
  text: "Hello there.",
  parts: [{ sample: 0, text: "Hello there." }],
  timing: [],
};

describe("lip-sync capture files", () => {
  it("keeps an audio.cpp reply at its own rate", () => {
    const file = JSON.parse(JSON.stringify(encodeLipSyncCapture(capture)));
    const decoded = decodeLipSyncCapture(file);
    expect(decoded).toMatchObject({ provider: "audiocpp", sampleRate: 44_100 });
    expect(Array.from(decoded.pcm)).toEqual(Array.from(capture.pcm));
  });

  it("refuses a provider it does not know", () => {
    const file = { ...encodeLipSyncCapture(capture), provider: "other" };
    expect(() => decodeLipSyncCapture(file)).toThrow("missing fields");
  });
});
