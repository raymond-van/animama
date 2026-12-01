import type { PyAnimaDispatchOptions } from "@/lib/content/catalogTypes";
import {
  DEFAULT_ELEVENLABS_TTS_MODEL_ID,
  DEFAULT_GEMINI_TTS_MODEL_ID,
  type ElevenLabsTtsModelId,
  type GeminiTtsModelId,
  type TtsProviderPreference,
} from "@/lib/settings/preferences";

import type { PocketServerVoice } from "@/lib/speech/pocket/pocket-server-voice";

import { buildElevenLabsChatTtsDispatchOptions } from "./elevenlabs-chat-tts-dispatch";
import { buildGeminiChatTtsDispatchOptions } from "./gemini-chat-tts-dispatch";

/**
 * The chat request's TTS options for the voice that speaks the reply, or
 * `undefined` when speech is off (`provider` is `null`). The server speaks
 * ElevenLabs, Gemini and audio.cpp replies itself (audio.cpp with the model and
 * voice the Anima's settings name), and Pocket TTS with `pocketServerVoice`
 * when the owner's audio.cpp server speaks it. Pocket TTS in the browser and
 * browser speech only name themselves, so the prompt keeps their replies
 * speakable.
 */
export function chatTtsDispatchOptions({
  provider,
  elevenLabsModelId,
  geminiModelId,
  pocketServerVoice = null,
}: {
  provider: TtsProviderPreference | null;
  elevenLabsModelId: ElevenLabsTtsModelId | null;
  geminiModelId: GeminiTtsModelId | null;
  /** The voice the owner's server speaks a Pocket reply with, or `null` for the browser engine. */
  pocketServerVoice?: PocketServerVoice | null;
}): PyAnimaDispatchOptions | undefined {
  switch (provider) {
    case "elevenlabs":
      return {
        tts: buildElevenLabsChatTtsDispatchOptions({
          modelId: elevenLabsModelId ?? DEFAULT_ELEVENLABS_TTS_MODEL_ID,
        }),
      };
    case "gemini":
      return {
        tts: buildGeminiChatTtsDispatchOptions({
          modelId: geminiModelId ?? DEFAULT_GEMINI_TTS_MODEL_ID,
        }),
      };
    case "audiocpp":
      return {
        tts: {
          enabled: true,
          provider: "audiocpp",
          transport: "auto",
          language_code: null,
          finalized_chunking: "sentence",
        },
      };
    case "pocket_tts":
      // Pocket speaks English only, so no language is sent either way.
      return pocketServerVoice
        ? {
            tts: {
              enabled: true,
              provider,
              transport: "server",
              pocket_voice: pocketServerVoice,
              finalized_chunking: "sentence",
            },
          }
        : { tts: { enabled: true, provider } };
    case "browser":
      return { tts: { enabled: true, provider } };
    case null:
      return undefined;
  }
}
