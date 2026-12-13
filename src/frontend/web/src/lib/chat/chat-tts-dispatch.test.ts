import { describe, expect, it } from "vitest";

import { chatTtsDispatchOptions } from "./chat-tts-dispatch";

describe("chatTtsDispatchOptions", () => {
  it.each(["pocket_tts", "browser"] as const)(
    "names the client voice %s so the prompt keeps the reply speakable",
    (provider) => {
      expect(
        chatTtsDispatchOptions({
          provider,
          elevenLabsModelId: null,
          geminiModelId: null,
        }),
      ).toEqual({ tts: { enabled: true, provider } });
    },
  );

  it("asks the owner's server to speak Pocket with the voice the browser resolved", () => {
    expect(
      chatTtsDispatchOptions({
        provider: "pocket_tts",
        elevenLabsModelId: null,
        geminiModelId: null,
        pocketServerVoice: { kind: "builtin", id: "eve" },
      }),
    ).toEqual({
      tts: {
        enabled: true,
        provider: "pocket_tts",
        transport: "server",
        pocket_voice: { kind: "builtin", id: "eve" },
        finalized_chunking: "sentence",
      },
    });
    // Only Pocket goes through the server this way.
    expect(
      chatTtsDispatchOptions({
        provider: "browser",
        elevenLabsModelId: null,
        geminiModelId: null,
        pocketServerVoice: { kind: "clone" },
      }),
    ).toEqual({ tts: { enabled: true, provider: "browser" } });
  });

  it("asks the server to speak ElevenLabs and Gemini replies", () => {
    expect(
      chatTtsDispatchOptions({
        provider: "elevenlabs",
        elevenLabsModelId: "eleven_v4_turbo",
        geminiModelId: null,
      })?.tts,
    ).toMatchObject({
      enabled: true,
      provider: "elevenlabs",
      model_id: "eleven_v4_turbo",
    });
    expect(
      chatTtsDispatchOptions({
        provider: "gemini",
        elevenLabsModelId: null,
        geminiModelId: "gemini-3.8-flash-tts",
      })?.tts,
    ).toMatchObject({
      enabled: true,
      provider: "gemini",
      model_id: "gemini-3.8-flash-tts",
    });
  });

  it("asks the server to speak audio.cpp replies sentence by sentence, with the Anima's own model", () => {
    expect(
      chatTtsDispatchOptions({
        provider: "audiocpp",
        elevenLabsModelId: "eleven_v4_turbo",
        geminiModelId: "gemini-3.8-flash-tts",
      }),
    ).toEqual({
      tts: {
        enabled: true,
        provider: "audiocpp",
        transport: "auto",
        language_code: null,
        finalized_chunking: "sentence",
      },
    });
  });

  it("sends nothing while speech is off", () => {
    expect(
      chatTtsDispatchOptions({
        provider: null,
        elevenLabsModelId: null,
        geminiModelId: null,
      }),
    ).toBeUndefined();
  });
});
