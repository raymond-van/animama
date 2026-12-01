import { beforeEach, describe, expect, it } from "vitest";

import type { MountedPocketVoice } from "@/lib/speech/pocket/anima-voice-selection";
import { POCKET_TTS_CUSTOM_VOICE } from "@/lib/speech/pocket/voice-preferences";

import {
  resolvePocketServerVoice,
  usePocketServerVoicesStore,
} from "./pocket-server-voice";

function mounted(serverClone: string | null): MountedPocketVoice {
  return {
    catalogUrl: "blob:clone",
    assertActive: () => undefined,
    serverClone,
  };
}

const base = {
  serverReady: true,
  mountedVoice: null,
  legacyCatalogUrl: null,
  savedVoice: "eve",
  missing: new Set<string>(),
};

describe("the Pocket voice a reply asks the owner's server for", () => {
  beforeEach(() => usePocketServerVoicesStore.setState({ missing: new Set() }));

  it("names a built-in voice, or the equipped clone that keeps a reference", () => {
    expect(resolvePocketServerVoice(base)).toEqual({
      voice: { kind: "builtin", id: "eve" },
      key: "builtin:eve",
    });
    expect(
      resolvePocketServerVoice({ ...base, mountedVoice: mounted("binding-1") }),
    ).toEqual({ voice: { kind: "clone" }, key: "clone:binding-1" });
  });

  it.each([
    ["no ready Pocket model on the server", { serverReady: false }],
    ["a clone saved before references", { mountedVoice: mounted(null) }],
    ["a legacy per-Anima catalog", { legacyCatalogUrl: "/catalog.bin" }],
    ["the custom voice slot", { savedVoice: POCKET_TTS_CUSTOM_VOICE }],
    ["a name the server could not hold", { savedVoice: "../eve" }],
    ["a voice the server lacked", { missing: new Set(["builtin:eve"]) }],
  ])("leaves the browser engine to speak %s", (_case, patch) => {
    expect(resolvePocketServerVoice({ ...base, ...patch })).toBeNull();
  });

  it("remembers each voice the server lacked once, for this session", () => {
    const { markMissing } = usePocketServerVoicesStore.getState();
    markMissing("builtin:eve");
    const first = usePocketServerVoicesStore.getState().missing;
    markMissing("builtin:eve");
    markMissing("clone:binding-1");

    expect(first.has("builtin:eve")).toBe(true);
    expect([...usePocketServerVoicesStore.getState().missing]).toEqual([
      "builtin:eve",
      "clone:binding-1",
    ]);
  });
});
