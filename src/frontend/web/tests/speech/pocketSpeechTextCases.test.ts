import { describe, expect, it } from "vitest";
import pocketSpeechTextCases from "../../../../../tests/fixtures/pocket-speech-text-cases.json";
import { pocketSpeechText } from "@/lib/speech/pocket-speech-text";

/**
 * The backend's port runs the same file (tests/test_pocket_speech_text.py), so
 * Pocket on the owner's audio.cpp server speaks, and lip-syncs to, the text the
 * browser engine would. This implementation is the source of truth: when it
 * changes, regenerate the expected values by running it.
 */
describe("shared Pocket speech text cases", () => {
  it.each(pocketSpeechTextCases.cases)("$name", ({ input, expected }) => {
    expect(pocketSpeechText(input)).toBe(expected);
  });
});
