import type { PyAnimaDispatchOptions } from "@animama/runtime-contracts/api-types";

export type InputMode = "typed" | "dictation" | "voice";
export type VoiceSubmitReason =
  | "manual"
  | "semantic_end_turn"
  | "silence_timeout";

/**
 * Whether a turn's attachments let it be sent: `none`; `waiting` while one is
 * still uploading or processing; `blocked` while one cannot be read and must
 * be removed first.
 */
export type ChatAttachmentHold = "none" | "waiting" | "blocked";

/** The issued server fence is required even when visual playback is unavailable. */
export type ChatRuntimeFence = {
  runtimeRevision: string | null;
  canChat: boolean;
  remountLatest: () => Promise<unknown>;
};

type ClearOptions = { clearAvatarLipSync?: boolean };
type TtsError = {
  error?: string | null;
  code?: string | null;
  status_code?: number | null;
  details?: unknown;
  /** The reply's speech part whose pushed audio failed; earlier parts were spoken. */
  part_index?: number | null;
};

/** Playback adapters own browser/native audio and avatar instances; the session owns lifecycle order. */
export type ChatSessionEffects = {
  resetAvatarRuntime: (animaId: string | null) => void;
  setAnimaEmotionSnapshot: (snapshot: unknown) => void;
  startAvatarRun: (
    runId: string,
    options?: { inputText?: string | null },
  ) => void;
  markNonTtsResponseStarted: (runId: string) => void;
  requestNonTtsResponseCompletion: (runId: string) => void;
  markAvatarSpeechEnded: (runId: string) => void;
  finishAvatarRun: (runId?: string | null) => void;
  abortAvatarRun: (runId?: string | null) => void;
  applyAvatarEmotionUpdate: (update: {
    eventId?: string | null;
    runId?: string | null;
    emotions?: unknown;
    emotionalTone?: string | null;
    emotionalIntensity?: number | null;
  }) => void;
  requestAvatarGesture: (request: {
    eventId?: string | null;
    runId?: string | null;
    gesture?: string | null;
  }) => void;
  clearAvatarVisemeBridgeRun: (
    runId?: string | null,
    options?: ClearOptions,
  ) => void;
  clearAvatarVisemeBridgeAll: (options?: ClearOptions) => void;
  /**
   * Starts the run's speech. `runPlayback` is the speech policy's value from
   * the request's own snapshot, so playback follows the options the request
   * was sent with.
   */
  startTtsRun: (runId: string, runPlayback?: unknown) => void;
  /**
   * The run's response delivered its first event. A realtime voice times its
   * session wait from here rather than from `startTtsRun`, because a server
   * may hold the turn before its stream starts.
   */
  markTtsStreamStarted?: (runId: string) => void;
  /**
   * `speechToneTag` comes from the reply's first speech frame (ElevenLabs
   * only); `partIndex` is the speech part the text belongs to, so a voice that
   * takes over mid-reply knows which parts were already spoken.
   */
  appendTtsToken: (
    runId: string,
    token: string,
    options?: { speechToneTag?: string | null; partIndex?: number | null },
  ) => void;
  completeTtsRun: (runId: string) => void;
  acceptElevenLabsSession: (
    runId: string,
    session: {
      voice_id: string;
      model_id: string;
      output_format: string;
      sync_alignment: boolean;
      language_code?: string | null;
      token?: string | null;
      websocket_base_url?: string | null;
      /** Server transport is cookie-authorized at the admitted application origin. */
      transport?: "direct" | "server";
      websocket_url?: string | null;
    },
  ) => void;
  markElevenLabsSessionFailed: (
    runId: string,
    error: TtsError | string,
  ) => void;
  acceptFinalizedAudio: (
    runId: string,
    payload: {
      run_id?: string | null;
      model_id?: string | null;
      output_format?: string | null;
      audio_base64?: string | null;
      part_text?: string | null;
    },
  ) => void;
  completeFinalizedAudio: (runId: string) => void;
  markFinalizedAudioFailed: (runId: string, error: TtsError | string) => void;
  /**
   * Speak a run with Pocket TTS after the server declined its ElevenLabs speech
   * because the owner's voice allowance is exhausted, for that run only.
   * Returns whether the run switched; when it did not (or without this
   * adapter), the run's speech ends as for any other speech error.
   */
  fallBackToPocketTts?: (runId: string) => boolean;
  /**
   * Speak the rest of a run in the browser after the owner's audio.cpp server
   * failed to speak its Pocket TTS (an error frame, before or after audio),
   * from the part the error names. Returns whether the run switched; when it
   * did not, the run's speech ends as for any other speech error.
   */
  fallBackFromPocketServer?: (runId: string, error: TtsError) => boolean;
  cancelTts: () => void;
  isTtsAudioActive: boolean;
};

/** Explicit text-only playback adapter, usable when the host supplies no speech/avatar capability. */
const ignore = () => undefined;
export const textOnlyChatEffects: ChatSessionEffects = {
  resetAvatarRuntime: ignore,
  setAnimaEmotionSnapshot: ignore,
  startAvatarRun: ignore,
  markNonTtsResponseStarted: ignore,
  requestNonTtsResponseCompletion: ignore,
  markAvatarSpeechEnded: ignore,
  finishAvatarRun: ignore,
  abortAvatarRun: ignore,
  applyAvatarEmotionUpdate: ignore,
  requestAvatarGesture: ignore,
  clearAvatarVisemeBridgeRun: ignore,
  clearAvatarVisemeBridgeAll: ignore,
  startTtsRun: ignore,
  markTtsStreamStarted: ignore,
  appendTtsToken: ignore,
  completeTtsRun: ignore,
  acceptElevenLabsSession: ignore,
  markElevenLabsSessionFailed: ignore,
  acceptFinalizedAudio: ignore,
  completeFinalizedAudio: ignore,
  markFinalizedAudioFailed: ignore,
  fallBackToPocketTts: () => false,
  fallBackFromPocketServer: () => false,
  cancelTts: ignore,
  isTtsAudioActive: false,
};

export type ChatSpeechPolicy = {
  enabled: boolean;
  provider:
    | "browser"
    | "pocket_tts"
    | "elevenlabs"
    | "gemini"
    | "audiocpp"
    | null;
  elevenLabsModelId: string | null;
  /** The server pushes the reply's audio as `tts.audio` frames (Gemini, audio.cpp). */
  finalizedServerAudio: boolean;
  dispatchOptions?: PyAnimaDispatchOptions;
  /**
   * The host's playback choice made with `dispatchOptions` (opaque here),
   * handed back to `startTtsRun` even if the host's state changes while the
   * turn starts, for example while a new chat is created.
   */
  runPlayback?: unknown;
};

export const textOnlySpeechPolicy: ChatSpeechPolicy = {
  enabled: false,
  provider: null,
  elevenLabsModelId: null,
  finalizedServerAudio: false,
};
