import { describe, expect, it } from "vitest";

import type {
  PyAudiocppModel,
  PyAudiocppStatus,
} from "@animama/runtime-contracts/api-types";
import {
  audiocppModelName,
  audiocppRequest,
  audiocppStatusLine,
  audiocppTokenText,
  draftFromStatus,
  modelMissesLanguage,
  speechLanguageCode,
  tokenOrigin,
  warnsWithoutToken,
} from "./audiocpp-state";

const KEY = "ANIMAMA_CONNECTION_AUDIOCPP_API_KEY";
const ORIGIN = "ANIMAMA_CONNECTION_AUDIOCPP_ORIGIN";

/** A saved server that answers, with no token for it. */
function status(patch: Partial<PyAudiocppStatus> = {}): PyAudiocppStatus {
  return {
    configured: true,
    base_url: "http://127.0.0.1:8080",
    reachable: true,
    version: "0.9.6",
    reason: null,
    token: "not_set",
    pocket_model_id: null,
    managed_credential_env: KEY,
    origin_credential_env: ORIGIN,
    ...patch,
  };
}

function model(patch: Partial<PyAudiocppModel> = {}): PyAudiocppModel {
  return {
    id: "qwen3",
    family: "qwen3_tts",
    display_name: "Qwen3-TTS",
    streaming: true,
    ...patch,
  };
}

describe("the audio.cpp server form", () => {
  it("starts from the saved address, never a token", () => {
    expect(draftFromStatus(status())).toEqual({
      baseUrl: "http://127.0.0.1:8080",
      token: "",
    });
    expect(
      draftFromStatus(status({ configured: false, base_url: null })),
    ).toEqual({ baseUrl: "", token: "" });
  });

  it("saves the trimmed address and keeps the chosen Pocket model", () => {
    expect(
      audiocppRequest(
        { baseUrl: "  http://localhost:8081  ", token: "secret" },
        status({ pocket_model_id: "pocket" }),
      ),
    ).toEqual({ base_url: "http://localhost:8081", pocket_model_id: "pocket" });
    expect(audiocppRequest({ baseUrl: "   ", token: "" }, status())).toBeNull();
  });

  it("sends a token only to the origin of the saved address", () => {
    expect(tokenOrigin("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
    expect(tokenOrigin("http://host.docker.internal:8080/v1")).toBe(
      "http://host.docker.internal:8080",
    );
    expect(tokenOrigin("")).toBeNull();
    expect(tokenOrigin(null)).toBeNull();
    expect(tokenOrigin("not an address")).toBeNull();
  });
});

describe("the audio.cpp server status", () => {
  it("says nothing before a server is saved", () => {
    expect(
      audiocppStatusLine(status({ configured: false, reachable: false })),
    ).toBeNull();
  });

  it("names the version of a server that answers", () => {
    expect(audiocppStatusLine(status())).toEqual({
      text: "Connected to audio.cpp 0.9.6.",
      tone: "ok",
    });
    expect(audiocppStatusLine(status({ version: null }))).toEqual({
      text: "Connected.",
      tone: "ok",
    });
  });

  it("words a failure from its code", () => {
    expect(
      audiocppStatusLine(status({ reason: "audiocpp_unauthorized" })),
    ).toEqual({
      text: "The audio.cpp server requires a token that matches its own. Check it in App Settings → Voice.",
      tone: "error",
    });
    expect(
      audiocppStatusLine(status({ reachable: false, version: null })),
    ).toEqual({ text: "The server is not answering.", tone: "error" });
  });

  it("points at the token field on desktop and the variables elsewhere", () => {
    expect(audiocppTokenText(status(), true)).toBe("No token is saved.");
    expect(audiocppTokenText(status(), false)).toBe(
      `No token is set. To use one, set ${KEY} and ${ORIGIN} for the backend.`,
    );
    expect(audiocppTokenText(status({ token: "configured" }), false)).toBe(
      "A token is saved for this address.",
    );
    expect(audiocppTokenText(status({ token: "other_address" }), true)).toBe(
      "The saved token is for another address, so it is not sent here. Enter it again.",
    );
    expect(audiocppTokenText(status({ token: "no_origin" }), false)).toBe(
      `A token is set without ${ORIGIN}, so it is not sent.`,
    );
  });

  it("warns about an open server only when it answered without a token", () => {
    expect(warnsWithoutToken(status())).toBe(true);
    expect(warnsWithoutToken(status({ token: "other_address" }))).toBe(true);
    expect(warnsWithoutToken(status({ token: "configured" }))).toBe(false);
    // A bearer_auth server answers /health but refuses the model list.
    expect(warnsWithoutToken(status({ reason: "audiocpp_unauthorized" }))).toBe(
      false,
    );
    expect(warnsWithoutToken(status({ reachable: false }))).toBe(false);
    expect(warnsWithoutToken(status({ configured: false }))).toBe(false);
  });
});

describe("audio.cpp models", () => {
  it("names a model by its family and variant", () => {
    expect(audiocppModelName(model())).toBe("Qwen3-TTS");
    expect(audiocppModelName(model({ variant: "1.7B CustomVoice" }))).toBe(
      "Qwen3-TTS 1.7B CustomVoice",
    );
    expect(
      audiocppModelName(
        model({ display_name: "Ming 3.0 TTS 0.5B", variant: "0.5B" }),
      ),
    ).toBe("Ming 3.0 TTS 0.5B");
    expect(
      audiocppModelName(
        model({ display_name: "BreezeTTS 2", variant: "BreezeTTS 2" }),
      ),
    ).toBe("BreezeTTS 2");
  });

  it("warns only when a known family does not list the UI Locale's language", () => {
    expect(speechLanguageCode("zh-Hant")).toBe("zh");
    expect(speechLanguageCode(null)).toBe("en");
    const english = model({ languages: ["en"] });
    expect(modelMissesLanguage(english, "ja")).toBe(true);
    expect(modelMissesLanguage(english, "en")).toBe(false);
    expect(
      modelMissesLanguage(model({ languages: ["zh-CN"] }), "zh-Hans"),
    ).toBe(false);
    // A family Animama does not know lists no languages: no warning.
    expect(modelMissesLanguage(model({ languages: [] }), "ko")).toBe(false);
    // Lists that are not all language tags cannot be matched: no warning.
    for (const languages of [
      ["80+ languages"],
      ["auto"],
      ["multilingual"],
      ["Chinese", "English"],
      ["zh", "zh dialects"],
    ])
      expect(modelMissesLanguage(model({ languages }), "en")).toBe(false);
  });
});
