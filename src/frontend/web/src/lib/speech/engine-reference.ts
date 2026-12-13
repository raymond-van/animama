import { getI18n } from "react-i18next";

import { contentSaveFieldError } from "@/lib/content/contentSaveErrors";

/**
 * The WAV reference a voice clone stores for the owner's audio.cpp server
 * (spec #962 P12): role `engine_reference`, sent inline with each reply. Both
 * audio.cpp clones and Pocket clones keep one.
 */

/** References are trimmed to this length; 5 to 15 s works best. */
export const ENGINE_REFERENCE_SECONDS = 15;
/** One rate for every reference: the server resamples for its model. */
export const ENGINE_REFERENCE_RATE = 24_000;
/** audio.cpp's own limit for an inline reference. */
export const MAX_ENGINE_REFERENCE_BYTES = 5 * 1024 * 1024;

/** Decodes a recording to mono samples at `rate`; the browser's Web Audio does it. */
export type ReferenceDecoder = (
  file: Blob,
  rate: number,
) => Promise<Float32Array>;

/** Mono 16-bit PCM WAV bytes for `samples` in [-1, 1] at `rate`. */
export function encodeWavPcm16(samples: Float32Array, rate: number): Blob {
  const header = 44;
  const buffer = new ArrayBuffer(header + samples.length * 2);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1)
      view.setUint8(offset + index, text.charCodeAt(index));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(
      header + index * 2,
      sample < 0 ? sample * 0x8000 : sample * 0x7fff,
      true,
    );
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/** Decode with Web Audio: render the recording as one channel at `rate`. */
export const webAudioReferenceDecoder: ReferenceDecoder = async (
  file,
  rate,
) => {
  const bytes = await file.arrayBuffer();
  const probe = new OfflineAudioContext(1, 1, rate);
  const decoded = await probe.decodeAudioData(bytes);
  // Only the part the reference keeps is resampled.
  const seconds = Math.min(decoded.duration, ENGINE_REFERENCE_SECONDS);
  const length = Math.max(1, Math.ceil(seconds * rate));
  // An offline context mixes every channel down to its one and resamples.
  const context = new OfflineAudioContext(1, length, rate);
  const source = context.createBufferSource();
  source.buffer = decoded;
  source.connect(context.destination);
  source.start();
  const rendered = await context.startRendering();
  return rendered.getChannelData(0);
};

/**
 * The reference the server clones from: the recording as mono 16-bit PCM at
 * 24 kHz, trimmed to 15 s. Refuses a recording with no audio.
 */
export async function engineReferenceWav(
  file: Blob,
  decode: ReferenceDecoder = webAudioReferenceDecoder,
): Promise<Blob> {
  const t = getI18n().getFixedT(null, "voice");
  let samples: Float32Array;
  try {
    samples = await decode(file, ENGINE_REFERENCE_RATE);
  } catch {
    throw contentSaveFieldError(t("audiocpp.clones.unreadable"), "files");
  }
  const trimmed = samples.subarray(
    0,
    Math.min(samples.length, ENGINE_REFERENCE_SECONDS * ENGINE_REFERENCE_RATE),
  );
  if (!trimmed.some((sample) => Math.abs(sample) > 1e-4)) {
    throw contentSaveFieldError(t("audiocpp.clones.silent"), "files");
  }
  const wav = encodeWavPcm16(trimmed, ENGINE_REFERENCE_RATE);
  if (wav.size > MAX_ENGINE_REFERENCE_BYTES) {
    throw contentSaveFieldError(t("audiocpp.clones.fileTooLarge"), "files");
  }
  return wav;
}
