import type { Client } from "@animama/runtime-contracts/sdk";
import type {
  PyTypedContentFile,
  PyVoiceContent,
} from "@animama/runtime-contracts/api-types";
import { streamContentFileV1ContentFilesFileRefGet } from "@animama/runtime-contracts/sdk";
import { getI18n } from "react-i18next";
import { contentSaveFieldError } from "@/lib/content/contentSaveErrors";
import {
  engineReferenceWav,
  type ReferenceDecoder,
} from "@/lib/speech/engine-reference";
import { buildPocketVoiceCatalogFile } from "./catalog-builder";
import type { PocketVoiceEncoderOptions } from "./voice-cloning-encoder";
import { PocketVoiceCloningError } from "./voice-cloning-error";
import type { VoiceSampleSource } from "./voice-sample-player";

export const POCKET_VOICE_CLONE_CODEC = "pocket-tts-catalog-v1";
export const MAX_VOICE_CLONE_FILE_BYTES = 25 * 1024 * 1024;

export type VoiceCloneDescriptor = Record<string, unknown> & {
  files: { path: string; role: string }[];
};

/** Retain this value across Save retries so encoding and save identity stay stable. */
export type PreparedVoiceClone = {
  entryName: string;
  operationId: string;
  descriptor: VoiceCloneDescriptor;
  files: File[];
  catalogItemId?: string;
  expectedRevision?: string;
};

export function voiceCloneName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 120) {
    const t = getI18n().getFixedT(null, "voice");
    throw contentSaveFieldError(t("pocket.clones.nameLength"), "name");
  }
  return trimmed;
}

/** Use the recording name when no display name is supplied; only strip its final extension. */
export function voiceCloneNameFromFile(filename: string): string {
  const t = getI18n().getFixedT(null, "voice");
  return (
    filename
      .replace(/\.[^.]*$/, "")
      .trim()
      .slice(0, 120)
      .trim() || t("pocket.clones.defaultName")
  );
}

function validateSize(file: Blob) {
  const t = getI18n().getFixedT(null, "voice");
  if (!file.size) {
    throw contentSaveFieldError(t("pocket.clones.emptyFile"), "files");
  }
  if (file.size > MAX_VOICE_CLONE_FILE_BYTES) {
    throw contentSaveFieldError(t("pocket.clones.fileTooLarge"), "files");
  }
}

/** A new clone's name, identity and the stored name of its original recording. */
export type VoiceCloneIdentity = {
  displayName: string;
  id: string;
  entryName: string;
  /** `original.<extension>`, the recording kept as the clone's `source_sample`. */
  originalPath: string;
};

/**
 * Name and identify a new clone of any codec, after checking that its
 * recording is a WAV, MP3 or Ogg file within the size limit. A blank name
 * takes the recording's.
 */
export function voiceCloneIdentity(
  name: string,
  file: File,
): VoiceCloneIdentity {
  const displayName = name.trim()
    ? voiceCloneName(name)
    : voiceCloneNameFromFile(file.name);
  validateSize(file);
  const extension = file.name.split(".").at(-1)?.toLowerCase();
  if (!extension || !["wav", "mp3", "ogg"].includes(extension)) {
    const t = getI18n().getFixedT(null, "voice");
    throw contentSaveFieldError(t("pocket.clones.unsupportedType"), "files");
  }
  const id = crypto.randomUUID();
  const stem =
    displayName
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 72) || "voice";
  return {
    displayName,
    id,
    entryName: `${stem}-${id}`,
    originalPath: `original.${extension}`,
  };
}

/**
 * Encode once while retaining the full original, including audio beyond
 * encoder trimming. The clone also keeps a WAV reference, so the owner's
 * audio.cpp server can speak it (#962 P12); a recording Web Audio cannot turn
 * into one still saves, and only the browser engine speaks it.
 */
export async function prepareVoiceClone(
  apiClient: Client,
  {
    name = "",
    file,
    operationId = crypto.randomUUID(),
    encoder,
    decode,
  }: {
    name?: string;
    file: File;
    operationId?: string;
    encoder?: PocketVoiceEncoderOptions;
    decode?: ReferenceDecoder;
  },
): Promise<PreparedVoiceClone> {
  const { displayName, id, entryName, originalPath } = voiceCloneIdentity(
    name,
    file,
  );
  const encoded = await buildPocketVoiceCatalogFile(apiClient, {
    animaName: displayName,
    sources: [{ voiceName: "neutral", file }],
    ...(encoder ? { encoder } : {}),
  });
  validateSize(encoded);
  const reference = await engineReferenceWav(file, decode).catch(() => null);
  return {
    entryName,
    operationId,
    descriptor: {
      schema_version: 1,
      content_type: "voice",
      content_id: `local:voice:${id}`,
      name: displayName,
      codec: POCKET_VOICE_CLONE_CODEC,
      sample_rate_hz: 24000,
      voices: ["neutral"],
      provenance: { encoder: "pocket-tts", format_version: 1 },
      files: [
        { path: originalPath, role: "source_sample" },
        { path: "voice.bin", role: "pocket_voice_catalog" },
        ...(reference
          ? [{ path: "reference.wav", role: "engine_reference" }]
          : []),
      ],
    },
    files: [
      new File([file], originalPath, { type: file.type }),
      new File([encoded], "voice.bin", { type: "application/octet-stream" }),
      ...(reference
        ? [new File([reference], "reference.wav", { type: "audio/wav" })]
        : []),
    ],
  };
}

/** Read admitted, registered bytes without exposing host paths or downloading a preset. */
export async function loadVoiceCloneFile(
  apiClient: Client,
  file: PyTypedContentFile,
  signal?: AbortSignal,
): Promise<Blob> {
  const result = await streamContentFileV1ContentFilesFileRefGet({
    client: apiClient,
    path: { file_ref: file.file_ref },
    signal,
    parseAs: "blob",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-cache",
    responseValidator: undefined,
    throwOnError: true,
  });
  const t = getI18n().getFixedT(null, "voice");
  if (!(result.data instanceof Blob)) {
    throw new PocketVoiceCloningError(t("pocket.clones.readFailed"));
  }
  validateSize(result.data);
  if (result.data.size !== file.size_bytes) {
    throw new PocketVoiceCloningError(t("pocket.clones.fileChanged"));
  }
  return result.data;
}

/** Imported voices remain selectable even when their original recording was excluded. */
export function voiceCloneSampleSource(
  apiClient: Client,
  clone: PyVoiceContent,
): VoiceSampleSource {
  const t = getI18n().getFixedT(null, "voice");
  const source = { id: `clone:${clone.item_id}`, name: clone.name };
  const samples =
    clone.files?.filter((file) => file.role === "source_sample") ?? [];
  return clone.codec === POCKET_VOICE_CLONE_CODEC && samples.length === 1
    ? {
        ...source,
        loadSample: (signal) => loadVoiceCloneSample(apiClient, clone, signal),
      }
    : {
        ...source,
        sampleUnavailable: t("pocket.clones.originalUnavailable"),
      };
}

/** Original sample for the library player; its AbortSignal belongs to that player. */
export async function loadVoiceCloneSample(
  apiClient: Client,
  clone: PyVoiceContent,
  signal?: AbortSignal,
): Promise<Blob> {
  const samples =
    clone.files?.filter((file) => file.role === "source_sample") ?? [];
  if (clone.codec !== POCKET_VOICE_CLONE_CODEC || samples.length !== 1) {
    const t = getI18n().getFixedT(null, "voice");
    throw new PocketVoiceCloningError(t("pocket.clones.noOriginal"));
  }
  return loadVoiceCloneFile(apiClient, samples[0], signal);
}
