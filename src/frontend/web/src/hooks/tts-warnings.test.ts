import { describe, expect, it } from "vitest";

import { ttsWarningText } from "./tts-warnings";

describe("speech warnings about Pocket through the owner's server", () => {
  it.each([
    ["pocket_voice_not_on_server", "does not have this PocketTTS voice"],
    [
      "pocket_server_stream_failed",
      "stopped partway through the PocketTTS reply",
    ],
    [
      "pocket_server_stream_setup_failed",
      "could not start speaking this PocketTTS reply",
    ],
    ["audiocpp_pocket_model_not_chosen", "more than one PocketTTS model"],
  ])("words %s instead of the server's message", (code, words) => {
    const text = ttsWarningText(code, "error at /models/pocket.gguf");
    expect(text).toContain(words);
    expect(text).not.toContain("/models");
  });
});
