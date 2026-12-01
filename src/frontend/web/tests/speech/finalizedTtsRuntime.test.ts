import { describe, expect, it } from "vitest";

import {
  convertPcm16ToFloat32,
  decodeBase64Pcm16,
  finalizedSampleRate,
} from "@/hooks/useFinalizedTtsRuntime";

/** Base64 of raw bytes. */
function base64(bytes: number[]): string {
  return btoa(String.fromCharCode(...bytes));
}

describe("finalized TTS runtime helpers", () => {
  it("decodes base64 PCM into little-endian Int16 samples", () => {
    const { pcm, carry } = decodeBase64Pcm16(
      base64([0x01, 0x00, 0x02, 0x00, 0x00, 0x80]),
    );
    expect(Array.from(pcm)).toEqual([1, 2, -32768]);
    expect(carry).toBeNull();
  });

  it("carries an odd byte into the next chunk, so no sample splits", () => {
    const first = decodeBase64Pcm16(base64([0x01, 0x00, 0x34]));
    expect(Array.from(first.pcm)).toEqual([1]);
    expect(first.carry).toBe(0x34);

    const second = decodeBase64Pcm16(base64([0x12, 0xff, 0x7f]), first.carry);
    expect(Array.from(second.pcm)).toEqual([0x1234, 0x7fff]);
    expect(second.carry).toBeNull();
  });

  it("reads the sample rate an output format names, and 24 kHz otherwise", () => {
    expect(finalizedSampleRate("pcm_24000")).toBe(24000);
    expect(finalizedSampleRate("pcm_44100")).toBe(44100);
    expect(finalizedSampleRate("pcm_16000")).toBe(16000);
    for (const unknown of [undefined, null, 24000, "", "mp3_44100", "pcm_0"])
      expect(finalizedSampleRate(unknown)).toBe(24000);
  });

  it("converts Int16 PCM into normalized Float32 samples", () => {
    const samples = convertPcm16ToFloat32(
      new Int16Array([-32768, -16384, 0, 16384, 32767]),
    );

    expect(Array.from(samples)).toEqual([-1, -0.5, 0, 0.5, 32767 / 32768]);
  });
});
