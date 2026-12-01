import { afterEach, describe, expect, it, vi } from "vitest";

import {
  canFallBackToPocketTts,
  getTtsProviderOptions,
  isFinalizedServerProvider,
  isTtsProviderSupported,
  resolvePreferredTtsProvider,
  shouldPreparePocketTts,
  ttsProviderOffers,
} from "./tts-provider";

const supported = () => true;

describe("shouldPreparePocketTts", () => {
  it("waits for the owner's settings instead of preparing from the defaults", () => {
    // Unread (loading or failed) settings resolve from the defaults.
    expect(shouldPreparePocketTts(false, true, "pocket_tts", supported)).toBe(
      false,
    );
  });

  it("prepares Pocket TTS only when loaded settings turn it on", () => {
    expect(shouldPreparePocketTts(true, true, "pocket_tts", supported)).toBe(
      true,
    );
    expect(shouldPreparePocketTts(true, false, "pocket_tts", supported)).toBe(
      false,
    );
    expect(shouldPreparePocketTts(true, true, "elevenlabs", supported)).toBe(
      false,
    );
    expect(shouldPreparePocketTts(true, true, "pocket_tts", () => false)).toBe(
      false,
    );
  });
});

describe("canFallBackToPocketTts", () => {
  const declined = {
    provider: "elevenlabs" as const,
    audioStarted: false,
    audioEnded: false,
    pocketSupported: true,
  };

  it("moves a silent ElevenLabs run to Pocket TTS", () => {
    expect(canFallBackToPocketTts(declined)).toBe(true);
  });

  it("keeps the failure path where Pocket TTS cannot run", () => {
    expect(
      canFallBackToPocketTts({ ...declined, pocketSupported: false }),
    ).toBe(false);
  });

  it("never speaks a reply twice or after its speech ended", () => {
    expect(canFallBackToPocketTts({ ...declined, audioStarted: true })).toBe(
      false,
    );
    expect(canFallBackToPocketTts({ ...declined, audioEnded: true })).toBe(
      false,
    );
  });

  it("switches only runs that speak with ElevenLabs", () => {
    expect(canFallBackToPocketTts({ ...declined, provider: null })).toBe(false);
    expect(
      canFallBackToPocketTts({ ...declined, provider: "pocket_tts" }),
    ).toBe(false);
    expect(canFallBackToPocketTts({ ...declined, provider: "browser" })).toBe(
      false,
    );
  });
});

describe("Gemini voice", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Tests run under Node; only the Web Audio constructor matters here.
  function withWebAudio() {
    vi.stubGlobal("window", { AudioContext: class {} });
  }

  it("is offered only where the composition reports Gemini voice", () => {
    withWebAudio();
    expect(getTtsProviderOptions().map((option) => option.id)).not.toContain(
      "gemini",
    );
    const gemini = getTtsProviderOptions(undefined, { gemini: true }).find(
      (option) => option.id === "gemini",
    );
    expect(gemini).toMatchObject({ label: "Gemini", disabled: false });
  });

  it("needs only Web Audio, since the server pushes its audio", () => {
    withWebAudio();
    expect(isTtsProviderSupported("gemini")).toBe(true);
    vi.stubGlobal("window", {});
    expect(isTtsProviderSupported("gemini")).toBe(false);
  });

  it("is kept when saved and offered, but never chosen automatically", () => {
    withWebAudio();
    expect(
      resolvePreferredTtsProvider({
        savedProvider: "gemini",
        offers: { gemini: true },
      }).provider,
    ).toBe("gemini");
    // A composition without Gemini voice falls back as for any unsupported provider.
    expect(
      resolvePreferredTtsProvider({ savedProvider: "gemini" }).provider,
    ).not.toBe("gemini");
    expect(
      resolvePreferredTtsProvider({ savedProvider: null }).provider,
    ).not.toBe("gemini");
  });
});

describe("audio.cpp voice", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function withWebAudio() {
    vi.stubGlobal("window", { AudioContext: class {} });
  }

  it("is offered wherever the composition reports it, server set or not", () => {
    expect(ttsProviderOffers(undefined)).toEqual({
      gemini: false,
      audiocpp: false,
      pocketServer: false,
    });
    expect(ttsProviderOffers({})).toEqual({
      gemini: false,
      audiocpp: false,
      pocketServer: false,
    });
    for (const configured of [false, true])
      expect(
        ttsProviderOffers({
          audiocpp_tts: { configured, reachable: false, pocket_ready: false },
        }).audiocpp,
      ).toBe(true);
  });

  it("is listed only where it is offered", () => {
    withWebAudio();
    expect(getTtsProviderOptions().map((option) => option.id)).not.toContain(
      "audiocpp",
    );
    expect(
      getTtsProviderOptions(undefined, { audiocpp: true }).find(
        (option) => option.id === "audiocpp",
      ),
    ).toMatchObject({ label: "audio.cpp", disabled: false });
  });

  it("speaks audio the server pushes, like Gemini", () => {
    expect(isFinalizedServerProvider("audiocpp")).toBe(true);
    expect(isFinalizedServerProvider("gemini")).toBe(true);
    expect(isFinalizedServerProvider("pocket_tts")).toBe(false);
    expect(isFinalizedServerProvider(null)).toBe(false);
    withWebAudio();
    expect(isTtsProviderSupported("audiocpp")).toBe(true);
    vi.stubGlobal("window", {});
    expect(isTtsProviderSupported("audiocpp")).toBe(false);
  });

  it("is kept when saved and offered, but never chosen automatically", () => {
    withWebAudio();
    expect(
      resolvePreferredTtsProvider({
        savedProvider: "audiocpp",
        offers: { audiocpp: true },
      }).provider,
    ).toBe("audiocpp");
    expect(
      resolvePreferredTtsProvider({ savedProvider: "audiocpp" }).provider,
    ).not.toBe("audiocpp");
    expect(["gemini", "audiocpp"]).not.toContain(
      resolvePreferredTtsProvider({
        savedProvider: null,
        offers: { gemini: true, audiocpp: true },
      }).provider,
    );
  });

  it("offers Pocket where only the owner's server can speak it", () => {
    vi.stubGlobal("window", {});
    const offers = ttsProviderOffers({
      audiocpp_tts: { configured: true, reachable: true, pocket_ready: true },
    });
    expect(offers.pocketServer).toBe(true);
    expect(isTtsProviderSupported("pocket_tts")).toBe(false);
    expect(isTtsProviderSupported("pocket_tts", undefined, offers)).toBe(true);
    expect(
      getTtsProviderOptions(undefined, offers).find(
        (option) => option.id === "pocket_tts",
      ),
    ).toMatchObject({ disabled: false });
  });

  it("keeps a saved choice with no server set, so the reply says why instead of another voice speaking", () => {
    withWebAudio();
    const offers = ttsProviderOffers({
      audiocpp_tts: {
        configured: false,
        reachable: false,
        pocket_ready: false,
      },
    });
    // The real resolver, which would otherwise pick ElevenLabs or Pocket.
    expect(
      resolvePreferredTtsProvider({ savedProvider: "audiocpp", offers }),
    ).toEqual({ provider: "audiocpp", hasExplicitPreference: true });
  });
});
