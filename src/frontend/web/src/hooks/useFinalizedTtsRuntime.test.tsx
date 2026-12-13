// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addSpeechPcmListener,
  type SpeechPcmTapEvent,
} from "@/lib/speech/speech-pcm-tap";
import { useFinalizedTtsRuntime } from "./useFinalizedTtsRuntime";

/** A Web Audio stand-in whose clock the test moves. */
class FakeAudioContext {
  static current: FakeAudioContext | null = null;
  currentTime = 0;
  state = "running";
  sampleRate = 48_000;
  destination = {};
  constructor() {
    FakeAudioContext.current = this;
  }
  createGain() {
    return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    return { duration: length / sampleRate, copyToChannel: vi.fn() };
  }
  createBufferSource() {
    return {
      buffer: null,
      onended: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
  }
  async resume() {}
  async close() {}
}

/** `seconds` of PCM at `rate` (Gemini's 24 kHz by default), as the server sends it. */
const pcmBase64 = (seconds: number, rate = 24_000) =>
  Buffer.from(new Int16Array(Math.round(seconds * rate)).buffer).toString(
    "base64",
  );

let root: Root | null = null;
const latest = {
  current: null as ReturnType<typeof useFinalizedTtsRuntime> | null,
};
const onAudioDurationResolved = vi.fn();
const onWarning = vi.fn();

function Harness() {
  latest.current = useFinalizedTtsRuntime({
    onAudioDurationResolved,
    onWarning,
  });
  return null;
}

describe("useFinalizedTtsRuntime", () => {
  beforeEach(() => {
    onAudioDurationResolved.mockClear();
    onWarning.mockClear();
    vi.stubGlobal("AudioContext", FakeAudioContext);
    act(() => {
      root = createRoot(document.createElement("div"));
      root.render(<Harness />);
    });
  });
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    vi.unstubAllGlobals();
  });

  it("taps each chunk as played, with gap silence and each part's text", async () => {
    const events: SpeechPcmTapEvent[] = [];
    const stop = addSpeechPcmListener((event) => events.push(event));

    await act(async () => {
      latest.current!.acceptAudioChunk("run-1", {
        audio_base64: pcmBase64(0.2),
        part_text: "Hello there.",
      });
    });
    const context = FakeAudioContext.current!;
    // The first chunk plays from 0.08 s to 0.28 s; the next part's audio
    // arrives late, at 0.5 s, so playback is silent in between.
    context.currentTime = 0.5;
    await act(async () => {
      latest.current!.acceptAudioChunk("run-1", {
        audio_base64: pcmBase64(0.2),
        part_text: "How are you?",
      });
      latest.current!.acceptAudioChunk("run-1", {
        audio_base64: pcmBase64(0.2),
      });
    });
    stop();

    expect(
      events.map((event) => ({
        sec: event.pcm.length / event.sampleRate,
        partText: event.partText,
        provider: event.provider,
      })),
    ).toEqual([
      { sec: 0.2, partText: "Hello there.", provider: "gemini" },
      { sec: expect.closeTo(0.24, 3), partText: undefined, provider: "gemini" },
      { sec: 0.2, partText: "How are you?", provider: "gemini" },
      { sec: 0.2, partText: undefined, provider: "gemini" },
    ]);

    // The reported length is the run clock's, gap included.
    await act(async () => latest.current!.finishPushedStream("run-1"));
    expect(onAudioDurationResolved).toHaveBeenCalledWith({
      runId: "run-1",
      audioDurationSec: expect.closeTo(0.84, 3),
    });
  });

  it("plays audio.cpp speech at the rate its output format names", async () => {
    const events: SpeechPcmTapEvent[] = [];
    const stop = addSpeechPcmListener((event) => events.push(event));
    await act(async () => {
      latest.current!.prepareRun("run-1", "audiocpp");
      latest.current!.acceptAudioChunk("run-1", {
        output_format: "pcm_44100",
        audio_base64: pcmBase64(0.2, 44_100),
        part_text: "Hello there.",
      });
    });
    stop();

    expect(events).toEqual([
      expect.objectContaining({
        provider: "audiocpp",
        sampleRate: 44_100,
        partText: "Hello there.",
      }),
    ]);
    expect(events[0]!.pcm.length).toBe(8_820);
    await act(async () => latest.current!.finishPushedStream("run-1"));
    expect(onAudioDurationResolved).toHaveBeenCalledWith({
      runId: "run-1",
      audioDurationSec: expect.closeTo(0.2, 6),
    });
  });

  it("keeps a sample whole when its two bytes arrive in different chunks", async () => {
    const events: SpeechPcmTapEvent[] = [];
    const stop = addSpeechPcmListener((event) => events.push(event));
    const bytes = Buffer.from(new Int16Array([1, 2, 3, 4]).buffer);
    await act(async () => {
      latest.current!.prepareRun("run-1", "audiocpp");
      for (const part of [bytes.subarray(0, 3), bytes.subarray(3)])
        latest.current!.acceptAudioChunk("run-1", {
          output_format: "pcm_24000",
          audio_base64: part.toString("base64"),
        });
    });
    stop();

    const played = events.filter((event) => event.pcm instanceof Int16Array);
    expect(played.flatMap((event) => Array.from(event.pcm))).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it("tags a run its first chunk starts with the provider it names", async () => {
    const events: SpeechPcmTapEvent[] = [];
    const stop = addSpeechPcmListener((event) => events.push(event));
    await act(async () => {
      latest.current!.acceptAudioChunk(
        "run-2",
        { output_format: "pcm_24000", audio_base64: pcmBase64(0.2) },
        "audiocpp",
      );
    });
    stop();
    expect(events.map((event) => event.provider)).toEqual(["audiocpp"]);
  });

  it("fails with the server's code, so the reply's warning can word it", async () => {
    await act(async () => {
      latest.current!.prepareRun("run-1", "audiocpp");
      latest.current!.failPushedStream("run-1", {
        code: "audiocpp_busy",
        error: "audio.cpp text-to-speech failed.",
      });
    });
    expect(onWarning).toHaveBeenCalledWith(
      "run-1",
      "audiocpp_busy",
      "audio.cpp text-to-speech failed.",
    );
  });
});
