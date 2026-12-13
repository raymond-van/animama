import { useCallback, useMemo } from "react";
import {
  useProductChatSession,
  type UseProductChatSessionArgs,
  type ChatSessionEffects,
  type ChatSpeechPolicy,
} from "@animama/product-ui/chat";
import { useAnima } from "@/query/hooks/useAnima";
import { useModelProviders } from "@/query/hooks/useModelProviders";
import { useRuntimeCapabilities } from "@/query/hooks/useRuntimeCapabilities";
import { useSettings } from "@/ui/settings/SettingsProvider";
import { useRuntimePlatform } from "@/platform/RuntimePlatformProvider";
import { useMountedAnimaRuntimeContent } from "@/ui/app/AnimaRouteProviders";
import { useAvatarRuntimeStore } from "@/stores/avatar-runtime-store";
import { useAvatarLipSyncBridgeStore } from "@/stores/avatar-lipsync-bridge-store";
import { useTtsPlayback, type TtsRunPlayback } from "@/hooks/useTtsPlayback";
import { createLogger } from "@/lib/logger";
import {
  isFinalizedServerProvider,
  resolvePreferredTtsProvider,
  toTtsProvider,
  ttsProviderOffers,
} from "@/lib/speech/tts-provider";
import {
  DEFAULT_ELEVENLABS_TTS_MODEL_ID,
  DEFAULT_GEMINI_TTS_MODEL_ID,
  toElevenLabsTtsModelId,
  toGeminiTtsModelId,
} from "@/lib/settings/preferences";
import { chatRequestOptions } from "@/lib/chat/chat-request-options";
import { chatTtsDispatchOptions } from "@/lib/chat/chat-tts-dispatch";
import type { PocketAnimaVoiceSelectionContext } from "@/lib/speech/pocket/anima-voice-selection";
import {
  resolvePocketServerVoice,
  usePocketServerVoicesStore,
} from "@/lib/speech/pocket/pocket-server-voice";
import { resolvePocketVoicePreference } from "@/lib/speech/pocket/voice-preferences";
import { DEFAULT_POCKET_VOICE } from "@/lib/speech/pocket/voice-catalog";
export {
  chatSessionCanChat,
  type ChatMessage,
  type PendingModelSwitch,
} from "@animama/product-ui/chat";

/**
 * Providers whose replies the lip-sync planner plans: from the played audio,
 * or (browser speech) from the text on the performance clock.
 */
const VISEME_SYNC_PROVIDERS = new Set([
  "pocket_tts",
  "elevenlabs",
  "gemini",
  "audiocpp",
  "browser",
]);

function syncsVisemes(provider: string | null): boolean {
  return provider !== null && VISEME_SYNC_PROVIDERS.has(provider);
}

type UseChatSessionArgs = Omit<
  UseProductChatSessionArgs,
  "runtime" | "effects" | "speech" | "dispatchOptions"
>;

/** Local composition supplies settings, playback and mounted-content effects to the shared session. */
export function useChatSession(args: UseChatSessionArgs) {
  const { animaId } = args;
  const logger = useMemo(() => createLogger("ChatInterface"), []);
  const { data: anima } = useAnima(animaId);
  const { chatFeatureChoice, effectivePreferences } = useSettings();
  const runtimeCapabilities = useRuntimeCapabilities();
  const { data: modelProviders } = useModelProviders();
  const activeModelProviderId =
    anima?.chat_profile?.default_model_provider_id ?? null;
  const savedReasoningEffort = anima?.chat_profile?.reasoning_effort;
  const webSearch = runtimeCapabilities.data?.web_search;
  // Worked out from the saved profile, so turns carry the Anima's effort
  // whether or not the composer is mounted.
  const dispatchOptions = useMemo(
    () =>
      chatRequestOptions({
        animaId,
        item: modelProviders?.find((item) => item.id === activeModelProviderId),
        savedEffort: savedReasoningEffort,
        webSearch,
        featureChoice: chatFeatureChoice,
      }),
    [
      activeModelProviderId,
      animaId,
      chatFeatureChoice,
      modelProviders,
      savedReasoningEffort,
      webSearch,
    ],
  );
  const platform = useRuntimePlatform();
  const mountedRuntimeContent = useMountedAnimaRuntimeContent();
  const resetAvatarRuntime = useAvatarRuntimeStore(
    (state) => state.resetForAnima,
  );
  const setAnimaEmotionSnapshot = useAvatarRuntimeStore(
    (state) => state.setAnimaEmotionSnapshot,
  );
  const startAvatarRun = useAvatarRuntimeStore((state) => state.startRun);
  const markNonTtsResponseStarted = useAvatarRuntimeStore(
    (state) => state.markNonTtsResponseStarted,
  );
  const requestNonTtsResponseCompletion = useAvatarRuntimeStore(
    (state) => state.requestNonTtsResponseCompletion,
  );
  const markAvatarSpeechStarted = useAvatarRuntimeStore(
    (state) => state.markSpeechStarted,
  );
  const markAvatarSpeechEnded = useAvatarRuntimeStore(
    (state) => state.markSpeechEnded,
  );
  const finishAvatarRun = useAvatarRuntimeStore((state) => state.finishRun);
  const abortAvatarRun = useAvatarRuntimeStore((state) => state.abortRun);
  const applyAvatarEmotionUpdate = useAvatarRuntimeStore(
    (state) => state.applyEmotionUpdate,
  );
  const requestAvatarGesture = useAvatarRuntimeStore(
    (state) => state.requestGesture,
  );
  const markAvatarSpeechAudioStarted = useAvatarLipSyncBridgeStore(
    (state) => state.markSpeechAudioStarted,
  );
  const markAvatarSpeechAudioDurationResolved = useAvatarLipSyncBridgeStore(
    (state) => state.markSpeechAudioDurationResolved,
  );
  const queueAvatarTtsChunksForRun = useAvatarLipSyncBridgeStore(
    (state) => state.queueTtsChunksForRun,
  );
  const appendProviderSpeechTiming = useAvatarLipSyncBridgeStore(
    (state) => state.appendProviderSpeechTiming,
  );
  const setAvatarSpeechText = useAvatarLipSyncBridgeStore(
    (state) => state.setSpeechText,
  );
  const clearAvatarVisemeBridgeRun = useAvatarLipSyncBridgeStore(
    (state) => state.clearRun,
  );
  const clearAvatarVisemeBridgeAll = useAvatarLipSyncBridgeStore(
    (state) => state.clearAll,
  );
  const handleTtsAudioStarted = useCallback(
    ({
      runId,
      provider,
      audioStartSec,
      audioContext,
      generationId,
    }: {
      runId: string;
      provider: string | null;
      audioStartSec?: number | null;
      audioContext?: AudioContext | null;
      generationId?: string | null;
    }) => {
      logger.info("TTS", "Audio started", {
        runId,
        provider,
        audioStartSec: audioStartSec ?? null,
        generationId: generationId ?? null,
      });
      markAvatarSpeechStarted(runId);
      if (!syncsVisemes(provider)) {
        logger.info(
          "TTS",
          "Skipped viseme sync audio-start hook for provider",
          {
            runId,
            provider,
          },
        );
        return;
      }
      if (!audioContext || typeof audioStartSec !== "number") {
        logger.warn("TTS", "Speech audio start missing viseme sync timing", {
          runId,
          provider,
          hasAudioContext: Boolean(audioContext),
          audioStartSec: audioStartSec ?? null,
        });
        return;
      }
      markAvatarSpeechAudioStarted({
        runId,
        audioStartSec,
        audioContext,
        generationId: generationId ?? null,
      });
    },
    [logger, markAvatarSpeechAudioStarted, markAvatarSpeechStarted],
  );
  const handleTtsAudioEnded = useCallback(
    ({
      runId,
      provider,
      reason,
    }: {
      runId: string;
      provider: string | null;
      reason: "natural" | "error";
    }) => {
      logger.info("TTS", "Audio ended", { runId, provider, reason });
      markAvatarSpeechEnded(runId);
      finishAvatarRun(runId);
      clearAvatarVisemeBridgeRun(runId, { clearAvatarLipSync: true });
    },
    [
      clearAvatarVisemeBridgeRun,
      finishAvatarRun,
      logger,
      markAvatarSpeechEnded,
    ],
  );
  const handleTtsPlaybackEndedSignal = useCallback(
    ({
      runId,
      provider,
      generationId,
    }: {
      runId: string;
      provider: string | null;
      generationId?: string | null;
    }) => {
      logger.info("TTS", "Playback ended signal received", {
        runId,
        provider,
        generationId: generationId ?? null,
      });
      if (!syncsVisemes(provider)) {
        logger.info(
          "TTS",
          "Skipped viseme hard-stop for playback-ended signal provider",
          {
            runId,
            provider,
          },
        );
        return;
      }
      logger.info(
        "TTS",
        "Hard-stopping avatar lip-sync on speech playback end",
        {
          runId,
          generationId: generationId ?? null,
        },
      );
      clearAvatarVisemeBridgeRun(runId, { clearAvatarLipSync: true });
    },
    [clearAvatarVisemeBridgeRun, logger],
  );
  const handleTtsAudioDurationResolved = useCallback(
    ({
      runId,
      provider,
      audioDurationSec,
      generationId,
    }: {
      runId: string;
      provider: string | null;
      audioDurationSec: number;
      generationId?: string | null;
    }) => {
      logger.info("TTS", "Audio duration resolved", {
        runId,
        provider,
        audioDurationSec,
        generationId: generationId ?? null,
      });
      if (!syncsVisemes(provider)) {
        logger.info("TTS", "Skipped viseme duration hook for provider", {
          runId,
          provider,
        });
        return;
      }
      markAvatarSpeechAudioDurationResolved({
        runId,
        audioDurationSec,
        generationId: generationId ?? null,
      });
    },
    [logger, markAvatarSpeechAudioDurationResolved],
  );
  const handleTtsSpeechText = useCallback(
    (event: {
      runId: string;
      provider: string;
      text: string;
      final: boolean;
    }) => {
      if (!syncsVisemes(event.provider)) return;
      setAvatarSpeechText(event);
    },
    [setAvatarSpeechText],
  );
  const handleTtsChunksQueued = useCallback(
    (event: Parameters<typeof queueAvatarTtsChunksForRun>[0]) => {
      queueAvatarTtsChunksForRun(event);
    },
    [queueAvatarTtsChunksForRun],
  );
  const getPocketVoiceSelectionContext = useCallback(
    (runId: string): PocketAnimaVoiceSelectionContext | null => {
      void runId;
      if (!animaId || anima?.id !== animaId) return null;

      const runtimeState = useAvatarRuntimeStore.getState();
      const dominantEmotion = runtimeState.emotionalState.dominantEmotion;

      return {
        animaId,
        emotionLabel: dominantEmotion?.group ?? "neutral",
        emotionIntensity: dominantEmotion?.intensity ?? 1,
        animaVoiceCatalogUrl: anima?.pocket_voice_catalog_url ?? null,
        mountedVoice: mountedRuntimeContent.pocketVoice,
      };
    },
    [
      anima?.id,
      anima?.pocket_voice_catalog_url,
      animaId,
      mountedRuntimeContent.pocketVoice,
    ],
  );
  const ttsEnabled = effectivePreferences.speech?.tts_enabled === true;
  // Gemini and audio.cpp speak only where the composition offers them.
  const ttsOffers = ttsProviderOffers(runtimeCapabilities.data);
  const ttsProvider = ttsEnabled
    ? resolvePreferredTtsProvider({
        savedProvider: toTtsProvider(effectivePreferences.speech?.tts_provider),
        platform,
        offers: ttsOffers,
      }).provider
    : null;
  const elevenLabsModelId =
    ttsProvider === "elevenlabs"
      ? (toElevenLabsTtsModelId(
          effectivePreferences.speech?.tts_elevenlabs_model_id,
        ) ?? DEFAULT_ELEVENLABS_TTS_MODEL_ID)
      : null;
  const geminiModelId =
    ttsProvider === "gemini"
      ? (toGeminiTtsModelId(effectivePreferences.speech?.tts_gemini_model_id) ??
        DEFAULT_GEMINI_TTS_MODEL_ID)
      : null;
  // Pocket speaks through the owner's audio.cpp server when it has a ready
  // Pocket model and can use the Anima's voice; the chat request and playback
  // both follow this choice.
  const missingPocketServerVoices = usePocketServerVoicesStore(
    (state) => state.missing,
  );
  const pocketServerVoice =
    ttsProvider === "pocket_tts"
      ? resolvePocketServerVoice({
          serverReady: ttsOffers.pocketServer === true,
          mountedVoice: mountedRuntimeContent.pocketVoice,
          legacyCatalogUrl: anima?.pocket_voice_catalog_url,
          savedVoice:
            resolvePocketVoicePreference(effectivePreferences.speech) ??
            DEFAULT_POCKET_VOICE,
          missing: missingPocketServerVoices,
        })
      : null;
  // Until the capabilities, the Anima and its equipped voice load, whether
  // the server speaks Pocket is unknown, so the browser engine waits. A mounted
  // voice with no catalog and no server reference is still being prepared (or
  // cannot be spoken at all).
  const mountedPocketVoice = mountedRuntimeContent.pocketVoice;
  const pocketServerPending =
    ttsProvider === "pocket_tts" &&
    (runtimeCapabilities.data == null ||
      (ttsOffers.pocketServer === true &&
        (mountedRuntimeContent.isPending ||
          anima == null ||
          (mountedPocketVoice != null &&
            mountedPocketVoice.catalogUrl == null &&
            mountedPocketVoice.serverClone == null))));
  const {
    startRun: startTtsRun,
    markStreamStarted: markTtsStreamStarted,
    appendToken: appendTtsToken,
    completeRun: completeTtsRun,
    acceptElevenLabsSession,
    markElevenLabsSessionFailed,
    acceptFinalizedAudio,
    completeFinalizedAudio,
    markFinalizedAudioFailed,
    fallBackToPocketTts,
    fallBackFromPocketServer,
    cancelAll: cancelTts,
    isAudioActive: isTtsAudioActive,
  } = useTtsPlayback({
    onAudioStarted: handleTtsAudioStarted,
    onAudioDurationResolved: handleTtsAudioDurationResolved,
    onPlaybackEndedSignal: handleTtsPlaybackEndedSignal,
    onAudioEnded: handleTtsAudioEnded,
    onChunksQueued: handleTtsChunksQueued,
    onSpeechText: handleTtsSpeechText,
    onSpeechTiming: appendProviderSpeechTiming,
    getPocketVoiceSelectionContext,
    geminiTtsOffered: ttsOffers.gemini === true,
    audiocppTtsOffered: ttsOffers.audiocpp === true,
    pocketServerOffered: ttsOffers.pocketServer === true,
    pocketServerVoice,
    pocketServerPending,
    getSpeechVoiceSelectionContext: (runId) => {
      const context = getPocketVoiceSelectionContext(runId);
      if (!context) return null;
      return {
        animaId: context.animaId,
        emotionLabel: context.emotionLabel,
        emotionIntensity: context.emotionIntensity,
        languageCode: null,
        modelId:
          geminiModelId ??
          toElevenLabsTtsModelId(
            effectivePreferences.speech?.tts_elevenlabs_model_id,
          ) ??
          DEFAULT_ELEVENLABS_TTS_MODEL_ID,
        animaVoiceCatalogUrl: context.animaVoiceCatalogUrl,
      };
    },
  });

  const effects: ChatSessionEffects = {
    resetAvatarRuntime,
    setAnimaEmotionSnapshot,
    startAvatarRun,
    markNonTtsResponseStarted,
    requestNonTtsResponseCompletion,
    markAvatarSpeechEnded,
    finishAvatarRun,
    abortAvatarRun,
    applyAvatarEmotionUpdate,
    requestAvatarGesture,
    clearAvatarVisemeBridgeRun,
    clearAvatarVisemeBridgeAll,
    // The run plays as the request its speech policy built asks (runPlayback).
    startTtsRun: (runId, runPlayback) =>
      startTtsRun(runId, runPlayback as TtsRunPlayback | undefined),
    markTtsStreamStarted,
    appendTtsToken,
    completeTtsRun,
    acceptElevenLabsSession,
    markElevenLabsSessionFailed,
    acceptFinalizedAudio,
    completeFinalizedAudio,
    markFinalizedAudioFailed,
    fallBackToPocketTts,
    fallBackFromPocketServer,
    cancelTts,
    isTtsAudioActive,
  };
  const speech: ChatSpeechPolicy = {
    enabled: ttsEnabled,
    provider: ttsProvider,
    elevenLabsModelId,
    // Gemini, audio.cpp and Pocket through the owner's server push finalized
    // audio; ElevenLabs speaks in realtime.
    finalizedServerAudio:
      isFinalizedServerProvider(ttsProvider) || pocketServerVoice !== null,
    dispatchOptions: chatTtsDispatchOptions({
      provider: ttsProvider,
      elevenLabsModelId,
      geminiModelId,
      pocketServerVoice: pocketServerVoice?.voice ?? null,
    }),
    runPlayback: { pocketServerVoice } satisfies TtsRunPlayback,
  };
  return useProductChatSession({
    ...args,
    runtime: mountedRuntimeContent,
    effects,
    speech,
    dispatchOptions,
    webSearch,
  });
}
