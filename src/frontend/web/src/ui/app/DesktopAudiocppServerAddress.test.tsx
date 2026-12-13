// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudiocppServerStatus } from "../../../../shared/desktop-runtime";

import { DesktopAudiocppServerAddress } from "./DesktopAudiocppServerAddress";

const fixture = vi.hoisted(() => ({
  saved: { base_url: "http://127.0.0.1:8091", pocket_model_id: "pocket" } as {
    base_url: string | null;
    pocket_model_id: string | null;
  },
  initial: null as unknown,
  listener: null as ((status: unknown) => void) | null,
  release: null as (() => void) | null,
  mutateAsync: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
}));

vi.mock("@/platform/RuntimePlatformProvider", () => ({
  useRuntimePlatform: () => ({
    kind: "desktop",
    desktopBridge: {
      windowRole: "main",
      audiocppServer: {
        // The first read can answer after a newer event.
        status: () =>
          new Promise((resolve) => {
            fixture.release = () => resolve(fixture.initial);
          }),
        onStatus: (callback: (status: unknown) => void) => {
          fixture.listener = callback;
          return () => undefined;
        },
      },
    },
  }),
}));
vi.mock("@/query/hooks/useRuntimeCapabilities", () => ({
  useRuntimeCapabilities: () => ({ data: { audiocpp_tts: {} } }),
}));
vi.mock("@/query/hooks/useAudiocpp", () => ({
  useAudiocppStatus: () => ({ data: fixture.saved }),
}));
vi.mock("@/query/mutations/useAudiocppServer", () => ({
  useUpdateAudiocppServer: () => ({ mutateAsync: fixture.mutateAsync }),
  useInvalidateAudiocpp: () => fixture.invalidate,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function status(state: "stopped" | "running", port: number | null) {
  return {
    available: true,
    state,
    port,
    code: null,
    program: null,
    models: null,
    autostart: true,
    defaultBackend: "metal",
    backend: "metal",
    tokenRequired: false,
  } satisfies AudiocppServerStatus;
}

let root: Root | null = null;
async function render() {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    root = createRoot(host);
    root.render(<DesktopAudiocppServerAddress />);
  });
}
async function emit(next: unknown) {
  await act(async () => fixture.listener?.(next));
}
async function rerender() {
  await act(async () => root?.render(<DesktopAudiocppServerAddress />));
}

beforeEach(() => {
  fixture.saved = {
    base_url: "http://127.0.0.1:8091",
    pocket_model_id: "pocket",
  };
  fixture.initial = status("stopped", null);
  fixture.mutateAsync.mockClear();
  fixture.invalidate.mockClear();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

describe("the address of a server Animama started (D23)", () => {
  it("is saved once when the server runs on another port", async () => {
    await render();
    await emit(status("running", 8092));
    await rerender();
    await rerender();

    expect(fixture.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      base_url: "http://127.0.0.1:8092",
      pocket_model_id: "pocket",
    });
  });

  it("is only read again when it is already the saved address", async () => {
    await render();
    await emit(status("running", 8091));

    expect(fixture.mutateAsync).not.toHaveBeenCalled();
    expect(fixture.invalidate).toHaveBeenCalledOnce();
  });

  it("is left alone while the server is stopped", async () => {
    await render();
    await act(async () => fixture.release?.());
    expect(fixture.mutateAsync).not.toHaveBeenCalled();
    expect(fixture.invalidate).not.toHaveBeenCalled();
  });

  it("follows a status event that arrives before the first read answers", async () => {
    await render();
    await emit(status("running", 8093));
    // The older first read, now answering "stopped", must not win.
    await act(async () => fixture.release?.());

    expect(fixture.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      base_url: "http://127.0.0.1:8093",
      pocket_model_id: "pocket",
    });
  });
});
