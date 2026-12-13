import { describe, expect, it, vi } from "vitest";

import {
  ENGINE_REFERENCE_RATE,
  ENGINE_REFERENCE_SECONDS,
  encodeWavPcm16,
  engineReferenceWav,
  type ReferenceDecoder,
} from "@/lib/speech/engine-reference";

import {
  AUDIOCPP_VOICE_CLONE_CODEC,
  prepareAudiocppClone,
  referenceTranscript,
} from "./audiocpp-clones";

/** A decoder that returns `seconds` of a quiet tone, whatever the file holds. */
function toneDecoder(seconds: number): ReferenceDecoder {
  return async (_file, rate) =>
    Float32Array.from(
      { length: Math.round(seconds * rate) },
      (_, index) => Math.sin(index / 10) * 0.5,
    );
}

async function wavFacts(wav: Blob) {
  const view = new DataView(await wav.arrayBuffer());
  const text = (offset: number) =>
    String.fromCharCode(
      ...Array.from({ length: 4 }, (_, i) => view.getUint8(offset + i)),
    );
  return {
    riff: text(0),
    wave: text(8),
    format: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    rate: view.getUint32(24, true),
    bits: view.getUint16(34, true),
    dataBytes: view.getUint32(40, true),
    first: view.getInt16(44, true),
    view,
  };
}

describe("audio.cpp clone references", () => {
  it("writes mono 16-bit little-endian PCM WAV, clamping out-of-range samples", async () => {
    const facts = await wavFacts(
      encodeWavPcm16(new Float32Array([1.5, -2, 0.5]), 24_000),
    );
    expect(facts).toMatchObject({
      riff: "RIFF",
      wave: "WAVE",
      format: 1,
      channels: 1,
      rate: 24_000,
      bits: 16,
      dataBytes: 6,
      first: 0x7fff,
    });
    expect(facts.view.getInt16(46, true)).toBe(-0x8000);
    // Web Audio's [-1, 1] maps onto Int16, truncated toward zero.
    expect(facts.view.getInt16(48, true)).toBe(Math.trunc(0.5 * 0x7fff));
  });

  it("trims the reference to 15 seconds at 24 kHz", async () => {
    const facts = await wavFacts(
      await engineReferenceWav(new Blob(["x"]), toneDecoder(20)),
    );
    expect(facts.rate).toBe(ENGINE_REFERENCE_RATE);
    expect(facts.dataBytes).toBe(
      ENGINE_REFERENCE_SECONDS * ENGINE_REFERENCE_RATE * 2,
    );
  });

  it("refuses a recording the browser cannot read, or one with no sound", async () => {
    const unreadable = vi.fn(async () => {
      throw new Error("decode failed");
    });
    await expect(
      engineReferenceWav(new Blob(["x"]), unreadable),
    ).rejects.toMatchObject({
      field: "files",
      message:
        "This browser could not read the recording. Use a WAV, MP3 or Ogg file.",
    });
    await expect(
      engineReferenceWav(
        new Blob(["x"]),
        async (_file, rate) => new Float32Array(rate),
      ),
    ).rejects.toMatchObject({
      field: "files",
      message: "The recording has no sound.",
    });
  });

  it("keeps a transcript of at most 8 KB of UTF-8", () => {
    expect(referenceTranscript("  Hello there.  ")).toBe("Hello there.");
    // Each of these characters is three bytes in UTF-8.
    expect(referenceTranscript("あ".repeat(2730))).toHaveLength(2730);
    expect(() => referenceTranscript("あ".repeat(2731))).toThrow(
      expect.objectContaining({ field: "transcript" }),
    );
  });
});

describe("preparing an audio.cpp clone", () => {
  const recording = () =>
    new File(["recorded bytes"], "Narrator Take.MP3", { type: "audio/mpeg" });

  it("keeps the original beside the reference and the transcript", async () => {
    const prepared = await prepareAudiocppClone({
      name: " Narrator ",
      file: recording(),
      transcript: " Hello there. ",
      operationId: "save-op",
      decode: toneDecoder(6),
    });
    expect(prepared.operationId).toBe("save-op");
    expect(prepared.entryName).toMatch(/^narrator-[0-9a-f-]{36}$/);
    expect(prepared.descriptor).toMatchObject({
      content_type: "voice",
      name: "Narrator",
      codec: AUDIOCPP_VOICE_CLONE_CODEC,
      sample_rate_hz: ENGINE_REFERENCE_RATE,
      files: [
        { path: "original.mp3", role: "source_sample" },
        { path: "reference.wav", role: "engine_reference" },
        { path: "transcript.txt", role: "reference_transcript" },
      ],
    });
    expect(prepared.files.map((file) => [file.name, file.type])).toEqual([
      ["original.mp3", "audio/mpeg"],
      ["reference.wav", "audio/wav"],
      ["transcript.txt", "text/plain"],
    ]);
    expect(await prepared.files[0]!.text()).toBe("recorded bytes");
    expect(await prepared.files[2]!.text()).toBe("Hello there.");
    expect((await wavFacts(prepared.files[1]!)).dataBytes).toBe(
      6 * ENGINE_REFERENCE_RATE * 2,
    );
  });

  it("leaves the transcript out when none is typed, and names the clone after the file", async () => {
    const prepared = await prepareAudiocppClone({
      file: recording(),
      transcript: "   ",
      decode: toneDecoder(6),
    });
    expect(prepared.descriptor.name).toBe("Narrator Take");
    expect(prepared.descriptor.files.map((file) => file.role)).toEqual([
      "source_sample",
      "engine_reference",
    ]);
    expect(prepared.files).toHaveLength(2);
  });

  it("refuses an empty file or one that is not WAV, MP3 or Ogg", async () => {
    await expect(
      prepareAudiocppClone({
        file: new File([], "empty.wav"),
        decode: toneDecoder(6),
      }),
    ).rejects.toMatchObject({ field: "files" });
    await expect(
      prepareAudiocppClone({
        file: new File(["bytes"], "voice.flac"),
        decode: toneDecoder(6),
      }),
    ).rejects.toMatchObject({ field: "files" });
  });
});
