import type { RuntimeCapabilities } from "@animama/runtime-contracts/api-types";
import { getI18n } from "react-i18next";

import type { TtsProviderPreference } from "@/lib/settings/preferences";
import {
  getRuntimePlatformSnapshot,
  type RuntimePlatform,
} from "@/platform/runtime-platform";

export type TtsProvider = TtsProviderPreference;

export const TTS_PROVIDERS = [
  "browser",
  "pocket_tts",
  "elevenlabs",
  "gemini",
  "audiocpp",
] as const satisfies readonly TtsProvider[];

type TtsProviderSet = Record<TtsProvider, true>;

const TTS_PROVIDER_SET: TtsProviderSet = {
  browser: true,
  pocket_tts: true,
  elevenlabs: true,
  gemini: true,
  audiocpp: true,
};

/** A provider choice; its text is worded in the UI Locale when it is listed. */
export type TtsProviderOption = {
  id: TtsProvider;
  label: string;
  description: string;
  disabled: boolean;
  reason?: string;
};

export type ResolveTtsProviderResult = {
  provider: TtsProvider | null;
  hasExplicitPreference: boolean;
};

/** Providers the backend composition offers beyond the browser-only ones. */
export type TtsProviderOffers = {
  /** Gemini voice, present when runtime capabilities report `gemini_tts`. */
  gemini?: boolean;
  /**
   * audio.cpp voice, wherever the composition reports `audiocpp_tts`, server
   * set or not. App Settings lists it so its server can be set there, and a
   * reply with no server set, or a stopped one, says why it is silent instead
   * of another voice speaking (spec R7, D6). An Anima chooses it only while a
   * server is set (R3).
   */
  audiocpp?: boolean;
  /**
   * The owner's server speaks Pocket TTS (`audiocpp_tts.pocket_ready`), so
   * Pocket is available even where the browser cannot run its engine (R2).
   */
  pocketServer?: boolean;
};

/** The providers a composition's runtime capabilities offer. */
export function ttsProviderOffers(
  capabilities:
    | Pick<RuntimeCapabilities, "gemini_tts" | "audiocpp_tts">
    | null
    | undefined,
): TtsProviderOffers {
  return {
    gemini: capabilities?.gemini_tts != null,
    audiocpp: capabilities?.audiocpp_tts != null,
    pocketServer: capabilities?.audiocpp_tts?.pocket_ready === true,
  };
}

type ResolveTtsProviderInput = {
  savedProvider?: TtsProvider | null;
  platform?: RuntimePlatform;
  /** Without an offer, a saved Gemini or audio.cpp choice falls back like an unsupported provider. */
  offers?: TtsProviderOffers;
};

type SpeechSynthesisWindow = Window &
  typeof globalThis & {
    speechSynthesis?: SpeechSynthesis;
    SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };

function asSpeechSynthesisWindow(): SpeechSynthesisWindow | null {
  if (typeof window === "undefined") return null;
  return window as SpeechSynthesisWindow;
}

export function toTtsProvider(value: unknown): TtsProvider | null {
  if (typeof value !== "string") return null;
  if (value in TTS_PROVIDER_SET) return value as TtsProvider;
  return null;
}

/**
 * Whether to warm up and preload Pocket TTS from the effective preferences.
 *
 * Until the owner's settings are read (and if reading them fails), preferences
 * resolve from the defaults, which turn Pocket TTS on. Preparing it then would
 * download and run Pocket TTS for owners who turned speech off or chose another
 * provider; a reply that needs Pocket still starts it on demand.
 */
export function shouldPreparePocketTts(
  settingsLoaded: boolean,
  ttsEnabled: boolean | undefined,
  ttsProvider: unknown,
  supported: () => boolean = isPocketTtsSupported,
): boolean {
  return (
    settingsLoaded &&
    ttsEnabled === true &&
    toTtsProvider(ttsProvider) === "pocket_tts" &&
    supported()
  );
}

/**
 * Whether a run whose ElevenLabs speech the server declined (an exhausted voice
 * allowance) can speak with Pocket TTS instead. Only an ElevenLabs run that has
 * neither started nor ended audio switches, so a reply is never spoken twice or
 * after its speech ended, and only where Pocket TTS runs.
 */
export function canFallBackToPocketTts(run: {
  provider: TtsProvider | null;
  audioStarted: boolean;
  audioEnded: boolean;
  pocketSupported: boolean;
}): boolean {
  return (
    run.provider === "elevenlabs" &&
    !run.audioStarted &&
    !run.audioEnded &&
    run.pocketSupported
  );
}

export function isBrowserSpeechSynthesisSupported(
  platform: RuntimePlatform = getRuntimePlatformSnapshot(),
): boolean {
  if (platform.isDesktop) return false;
  const speechWindow = asSpeechSynthesisWindow();
  if (!speechWindow) return false;
  return (
    typeof speechWindow.speechSynthesis !== "undefined" &&
    typeof speechWindow.SpeechSynthesisUtterance !== "undefined"
  );
}

export function isPocketTtsSupported(): boolean {
  const speechWindow = asSpeechSynthesisWindow();
  if (!speechWindow) return false;
  if (!speechWindow.isSecureContext) return false;
  if (typeof speechWindow.Worker === "undefined") return false;

  const AudioContextCtor =
    speechWindow.AudioContext ?? speechWindow.webkitAudioContext;
  if (!AudioContextCtor || !AudioContextCtor.prototype) return false;

  return "audioWorklet" in AudioContextCtor.prototype;
}

export function isElevenLabsTtsSupported(): boolean {
  const speechWindow = asSpeechSynthesisWindow();
  if (!speechWindow) return false;
  if (!speechWindow.isSecureContext) return false;
  if (typeof speechWindow.WebSocket === "undefined") return false;

  const AudioContextCtor =
    speechWindow.AudioContext ?? speechWindow.webkitAudioContext;
  if (!AudioContextCtor || !AudioContextCtor.prototype) return false;

  return "audioWorklet" in AudioContextCtor.prototype;
}

/** Gemini audio is pushed by the server as PCM, so playback needs only Web Audio. */
export function isGeminiTtsSupported(): boolean {
  const speechWindow = asSpeechSynthesisWindow();
  if (!speechWindow) return false;
  const AudioContextCtor =
    speechWindow.AudioContext ?? speechWindow.webkitAudioContext;
  return Boolean(AudioContextCtor);
}

/** audio.cpp audio is pushed by the server as PCM too, so it needs only Web Audio. */
export function isAudiocppTtsSupported(): boolean {
  return isGeminiTtsSupported();
}

/** Whether the server speaks `provider` and pushes its audio in the chat stream. */
export function isFinalizedServerProvider(
  provider: TtsProvider | null,
): provider is "gemini" | "audiocpp" {
  return provider === "gemini" || provider === "audiocpp";
}

/**
 * Why this browser cannot run an audio-worklet TTS engine named `provider`
 * that needs `transport`, or undefined when it can.
 */
function audioWorkletTtsUnsupportedReason(
  provider: string,
  transport: "worker" | "webSocket",
): string | undefined {
  const t = getI18n().getFixedT(null, "voice");
  const speechWindow = asSpeechSynthesisWindow();
  if (!speechWindow) return t("providers.tts.browserOnly", { provider });
  if (!speechWindow.isSecureContext) {
    return t("providers.tts.secureContext", { provider });
  }
  if (transport === "worker" && typeof speechWindow.Worker === "undefined") {
    return t("providers.tts.workersUnsupported");
  }
  if (
    transport === "webSocket" &&
    typeof speechWindow.WebSocket === "undefined"
  ) {
    return t("providers.tts.webSocketUnsupported");
  }
  const AudioContextCtor =
    speechWindow.AudioContext ?? speechWindow.webkitAudioContext;
  if (!AudioContextCtor || !AudioContextCtor.prototype) {
    return t("providers.tts.webAudioUnsupported");
  }
  if (!("audioWorklet" in AudioContextCtor.prototype)) {
    return t("providers.tts.audioWorkletUnsupported");
  }
  return undefined;
}

function getPocketTtsUnsupportedReason(): string | undefined {
  return audioWorkletTtsUnsupportedReason("PocketTTS", "worker");
}

function getElevenLabsTtsUnsupportedReason(): string | undefined {
  return audioWorkletTtsUnsupportedReason("ElevenLabs TTS", "webSocket");
}

export function isTtsProviderSupported(
  provider: TtsProvider,
  platform: RuntimePlatform = getRuntimePlatformSnapshot(),
  offers: TtsProviderOffers = {},
): boolean {
  if (provider === "browser")
    return isBrowserSpeechSynthesisSupported(platform);
  // The owner's server can speak Pocket where the browser engine cannot run.
  if (provider === "pocket_tts")
    return isPocketTtsSupported() || offers.pocketServer === true;
  if (provider === "elevenlabs") return isElevenLabsTtsSupported();
  if (provider === "gemini") return isGeminiTtsSupported();
  if (provider === "audiocpp") return isAudiocppTtsSupported();
  return false;
}

export function getTtsProviderOptions(
  platform: RuntimePlatform = getRuntimePlatformSnapshot(),
  offers: TtsProviderOffers = {},
): TtsProviderOption[] {
  const isDesktop = platform.isDesktop;
  const browserSupported = isBrowserSpeechSynthesisSupported(platform);
  const pocketSupported =
    isPocketTtsSupported() || offers.pocketServer === true;
  const pocketReason = pocketSupported
    ? undefined
    : getPocketTtsUnsupportedReason();
  const elevenlabsSupported = isElevenLabsTtsSupported();
  const elevenlabsReason = getElevenLabsTtsUnsupportedReason();

  const t = getI18n().getFixedT(null, "voice");

  const options: TtsProviderOption[] = [
    {
      id: "browser",
      label: t("providers.tts.browser.label"),
      description: t("providers.tts.browser.description"),
      disabled: !browserSupported,
      reason: browserSupported
        ? undefined
        : isDesktop
          ? t("providers.tts.browser.desktopUnavailable")
          : t("providers.tts.browser.unsupported"),
    },
    {
      id: "pocket_tts",
      label: "PocketTTS",
      description: t("providers.tts.pocket.description"),
      disabled: !pocketSupported,
      reason: pocketReason,
    },
    {
      id: "elevenlabs",
      label: "ElevenLabs",
      description: t("providers.tts.elevenLabs.description"),
      disabled: !elevenlabsSupported,
      reason: elevenlabsReason,
    },
  ];
  if (offers.gemini) {
    const geminiSupported = isGeminiTtsSupported();
    options.push({
      id: "gemini",
      label: "Gemini",
      description: t("providers.tts.gemini.description"),
      disabled: !geminiSupported,
      reason: geminiSupported
        ? undefined
        : t("providers.tts.webAudioUnsupported"),
    });
  }
  if (offers.audiocpp) {
    const audiocppSupported = isAudiocppTtsSupported();
    options.push({
      id: "audiocpp",
      label: "audio.cpp",
      description: t("providers.tts.audiocpp.description"),
      disabled: !audiocppSupported,
      reason: audiocppSupported
        ? undefined
        : t("providers.tts.webAudioUnsupported"),
    });
  }

  return isDesktop
    ? options.filter((option) => option.id !== "browser")
    : options;
}

export function resolvePreferredTtsProvider({
  savedProvider = null,
  platform = getRuntimePlatformSnapshot(),
  offers = {},
}: ResolveTtsProviderInput = {}): ResolveTtsProviderResult {
  if (
    savedProvider &&
    (savedProvider !== "gemini" || offers.gemini === true) &&
    (savedProvider !== "audiocpp" || offers.audiocpp === true) &&
    isTtsProviderSupported(savedProvider, platform, offers)
  ) {
    return {
      provider: savedProvider,
      hasExplicitPreference: true,
    };
  }

  if (isTtsProviderSupported("elevenlabs", platform)) {
    return {
      provider: "elevenlabs",
      hasExplicitPreference: false,
    };
  }

  // Gemini needs a key and audio.cpp the owner's server, so only an explicit
  // choice selects either; neither is chosen automatically.
  const firstSupported = TTS_PROVIDERS.find(
    (provider) =>
      !isFinalizedServerProvider(provider) &&
      isTtsProviderSupported(provider, platform),
  );

  return {
    provider: firstSupported ?? null,
    hasExplicitPreference: false,
  };
}
