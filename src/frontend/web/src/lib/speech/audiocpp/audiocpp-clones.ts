import { getI18n } from "react-i18next";

import { contentSaveFieldError } from "@/lib/content/contentSaveErrors";
import {
  ENGINE_REFERENCE_RATE,
  engineReferenceWav,
  type ReferenceDecoder,
} from "@/lib/speech/engine-reference";
import {
  voiceCloneIdentity,
  type PreparedVoiceClone,
} from "@/lib/speech/pocket/voice-clones";

/**
 * An audio.cpp clone (spec #962 P12): a short WAV reference the server clones
 * from, sent inline with each reply, with the owner's typed transcript of it.
 * The original recording stays beside it, as for Pocket clones; package
 * export leaves both out.
 */
export const AUDIOCPP_VOICE_CLONE_CODEC = "audiocpp-reference-v1";
/** The backend's limit for a transcript, in UTF-8 bytes. */
export const MAX_REFERENCE_TRANSCRIPT_BYTES = 8 * 1024;

/** The transcript as saved: trimmed, and at most 8 KiB of UTF-8. */
export function referenceTranscript(text: string): string {
  const transcript = text.trim();
  if (
    new TextEncoder().encode(transcript).length > MAX_REFERENCE_TRANSCRIPT_BYTES
  ) {
    const t = getI18n().getFixedT(null, "voice");
    throw contentSaveFieldError(
      t("audiocpp.clones.transcriptTooLong"),
      "transcript",
    );
  }
  return transcript;
}

/**
 * An audio.cpp clone ready to save: the original recording, the WAV reference
 * and, when the owner typed one, the transcript. Retain it across save retries
 * so its identity stays stable.
 */
export async function prepareAudiocppClone({
  name = "",
  file,
  transcript = "",
  operationId = crypto.randomUUID(),
  decode,
}: {
  name?: string;
  file: File;
  transcript?: string;
  operationId?: string;
  decode?: ReferenceDecoder;
}): Promise<PreparedVoiceClone> {
  const { displayName, id, entryName, originalPath } = voiceCloneIdentity(
    name,
    file,
  );
  const text = referenceTranscript(transcript);
  const reference = await engineReferenceWav(file, decode);
  const files = [
    { path: originalPath, role: "source_sample" },
    { path: "reference.wav", role: "engine_reference" },
    ...(text ? [{ path: "transcript.txt", role: "reference_transcript" }] : []),
  ];
  return {
    entryName,
    operationId,
    descriptor: {
      schema_version: 1,
      content_type: "voice",
      content_id: `local:voice:${id}`,
      name: displayName,
      codec: AUDIOCPP_VOICE_CLONE_CODEC,
      sample_rate_hz: ENGINE_REFERENCE_RATE,
      voices: ["neutral"],
      files,
    },
    files: [
      new File([file], originalPath, { type: file.type }),
      new File([reference], "reference.wav", { type: "audio/wav" }),
      ...(text
        ? [new File([text], "transcript.txt", { type: "text/plain" })]
        : []),
    ],
  };
}
