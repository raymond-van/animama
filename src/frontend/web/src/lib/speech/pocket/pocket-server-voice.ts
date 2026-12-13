import { create } from "zustand";

import type { MountedPocketVoice } from "@/lib/speech/pocket/anima-voice-selection";
import { POCKET_TTS_CUSTOM_VOICE } from "@/lib/speech/pocket/voice-preferences";

/**
 * The Pocket voice a reply asks the owner's audio.cpp server to speak with
 * (spec #962 R2): a voice installed on the server, by name, or the Anima's
 * equipped clone, whose reference the backend reads itself.
 */
export type PocketServerVoice =
  | { kind: "builtin"; id: string }
  | { kind: "clone" };

/** A server voice and the key the session remembers it by when the server lacks it. */
export type ResolvedPocketServerVoice = {
  voice: PocketServerVoice;
  key: string;
};

/**
 * The code a reply's speech failure carries when the owner's server lacks the
 * Pocket voice it asked for (#962 P13).
 */
export const POCKET_VOICE_NOT_ON_SERVER = "pocket_voice_not_on_server";

/** A voice name the server keeps in its Pocket package's `embeddings` folder. */
const POCKET_VOICE_NAME = /^[a-z0-9][a-z0-9_]{0,63}$/;

type PocketServerVoicesState = {
  /** Voices the server could not speak this session, by key; they speak in the browser. */
  missing: ReadonlySet<string>;
  markMissing: (key: string) => void;
};

/**
 * Voices the owner's server lacked during this app session (P13). The server
 * cannot list installed Pocket voices, so a reply learns it by failing once;
 * later replies with the voice go straight to the browser engine. A reload,
 * as after installing voices on the server, forgets them.
 */
export const usePocketServerVoicesStore = create<PocketServerVoicesState>(
  (set) => ({
    missing: new Set(),
    markMissing: (key) =>
      set((state) =>
        state.missing.has(key)
          ? state
          : { missing: new Set([...state.missing, key]) },
      ),
  }),
);

/**
 * The voice a Pocket reply asks the server for, or `null` when the browser
 * engine speaks it: no ready server Pocket model, an equipped clone saved
 * without a server reference, a legacy per-Anima catalog (its emotion voices
 * are browser-only), the custom voice slot, or a voice the server lacked.
 */
export function resolvePocketServerVoice({
  serverReady,
  mountedVoice,
  legacyCatalogUrl,
  savedVoice,
  missing,
}: {
  /** `audiocpp_tts.pocket_ready`: a server with a usable Pocket model. */
  serverReady: boolean;
  /** The Anima's equipped Voice content, if any. */
  mountedVoice: MountedPocketVoice | null | undefined;
  /** A legacy per-Anima voice catalog, which only the browser can speak. */
  legacyCatalogUrl: string | null | undefined;
  /** The saved Pocket voice for an Anima without equipped Voice content. */
  savedVoice: string;
  missing: ReadonlySet<string>;
}): ResolvedPocketServerVoice | null {
  if (!serverReady) return null;
  let resolved: ResolvedPocketServerVoice | null = null;
  if (mountedVoice) {
    if (mountedVoice.serverClone) {
      resolved = {
        voice: { kind: "clone" },
        key: `clone:${mountedVoice.serverClone}`,
      };
    }
  } else if (!legacyCatalogUrl?.trim()) {
    if (
      savedVoice !== POCKET_TTS_CUSTOM_VOICE &&
      POCKET_VOICE_NAME.test(savedVoice)
    ) {
      resolved = {
        voice: { kind: "builtin", id: savedVoice },
        key: `builtin:${savedVoice}`,
      };
    }
  }
  return resolved && !missing.has(resolved.key) ? resolved : null;
}
