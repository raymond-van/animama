// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AudiocppFolderScan,
  AudiocppServerBridge,
  AudiocppServerStatus,
} from "../../../../../shared/desktop-runtime";

import { AudiocppServerRunner } from "./AudiocppServerRunner";

type Status = Extract<AudiocppServerStatus, { available: true }>;

// The confirmation is its own tested component; here it is its title and button.
vi.mock("@/ui/components/confirm-delete-dialog", () => ({
  ConfirmDeleteDialog: ({
    open,
    title,
    confirmLabel,
    onConfirm,
  }: {
    open: boolean;
    title: string;
    confirmLabel: string;
    onConfirm: () => void;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <button type="button" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));
// A native stand-in for the Radix select, which happy-dom cannot open.
vi.mock("@/ui/components/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) => (
    <select
      aria-label="Backend"
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SCAN: AudiocppFolderScan = {
  folderName: "models",
  config: "absent",
  configMatches: false,
  configSafe: true,
  models: [
    {
      id: "qwen3-1.7b-customvoice",
      file: "Qwen3/qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf",
      name: "Qwen3-TTS",
      variant: "1.7B CustomVoice",
    },
  ],
  skipped: [],
  truncated: false,
  pocketPackages: [],
};

function status(overrides: Partial<Status> = {}): Status {
  return {
    available: true,
    state: "stopped",
    port: null,
    code: null,
    program: { source: "homebrew", folder: "/opt/homebrew/bin" },
    models: "models",
    autostart: true,
    defaultBackend: "metal",
    backend: null,
    tokenRequired: false,
    ...overrides,
  };
}

function bridge(overrides: Partial<AudiocppServerBridge> = {}) {
  const stopped = status();
  return {
    status: vi.fn(async () => stopped),
    chooseProgram: vi.fn(async () => stopped),
    chooseModels: vi.fn(async () => ({ status: stopped, scan: SCAN })),
    scan: vi.fn(async () => SCAN),
    installVoices: vi.fn(async () => ({ pocketPackages: [] })),
    start: vi.fn(async () => ({
      outcome: "started" as const,
      status: status({ state: "running", port: 8091 }),
    })),
    stop: vi.fn(async () => stopped),
    setAutostart: vi.fn(async () => stopped),
    onStatus: vi.fn(() => () => undefined),
    ...overrides,
  } satisfies AudiocppServerBridge;
}

let root: Root | null = null;
let server = bridge();

async function render(current: Status, disabled = false) {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    root = createRoot(host);
    root.render(
      <AudiocppServerRunner
        server={server}
        status={current}
        disabled={disabled}
      />,
    );
  });
}
const text = () => document.body.textContent ?? "";
const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (item) =>
      item.textContent === name || item.getAttribute("aria-label") === name,
  );
async function click(name: string) {
  const target = button(name);
  expect(target, name).toBeDefined();
  await act(async () => target!.click());
}

beforeEach(() => {
  server = bridge();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

describe("Start server (D23)", () => {
  it("shows Homebrew's audio.cpp and scans the folder, then starts with Metal", async () => {
    await render(status());

    expect(text()).toContain("/opt/homebrew/bin (Homebrew)");
    expect(server.scan).toHaveBeenCalledOnce();
    await click("Start server");

    expect(server.start).toHaveBeenCalledWith({
      backend: "metal",
      replace: false,
    });
  });

  it("asks before replacing a config that names other models", async () => {
    server = bridge({
      start: vi
        .fn<AudiocppServerBridge["start"]>()
        .mockResolvedValueOnce({ outcome: "config_outdated" })
        .mockResolvedValueOnce({
          outcome: "started",
          status: status({ state: "running", port: 8091 }),
        }),
    });
    await render(status());
    await click("Start server");
    await click("Replace");

    expect(server.start).toHaveBeenLastCalledWith({
      backend: "metal",
      replace: true,
    });
  });

  it("says it is running and stops", async () => {
    await render(status({ state: "running", port: 8091 }));

    expect(text()).toContain("Running on port 8091 while Animama is open.");
    await click("Stop server");
    expect(server.stop).toHaveBeenCalledOnce();
  });

  it("lets Stop end a start that is still waiting for the server", async () => {
    server = bridge({
      start: vi.fn(() => new Promise<never>(() => undefined)),
    });
    await render(status());
    await click("Start server");
    // Main reports the start; the panel's own step is still pending.
    await act(async () =>
      root?.render(
        <AudiocppServerRunner
          server={server}
          status={status({ state: "starting" })}
          disabled={false}
        />,
      ),
    );

    expect(button("Stop server")?.disabled).toBe(false);
    await click("Stop server");
    expect(server.stop).toHaveBeenCalledOnce();
  });

  it("keeps Stop usable while the rest of the panel is disabled", async () => {
    await render(status({ state: "running", port: 8091 }), true);
    expect(button("Stop server")?.disabled).toBe(false);
    expect(button("audio.cpp: Choose…")?.disabled).toBe(true);
  });

  it("asks for the backend off macOS, starting from the last one used", async () => {
    await render(status({ defaultBackend: null, backend: "vulkan" }));
    const select = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Backend"]',
    )!;
    expect(select.value).toBe("vulkan");
    await act(async () => {
      select.value = "cuda";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("Start server");

    expect(server.start).toHaveBeenCalledWith({
      backend: "cuda",
      replace: false,
    });
  });

  it("words a failure from its code and needs a program and models to start", async () => {
    await render(status({ state: "failed", code: "audiocpp_program_blocked" }));
    expect(text()).toContain("macOS blocked audiocpp_server");
    act(() => root?.unmount());

    server = bridge();
    await render(status({ program: null, models: null }));
    expect(text()).toContain("Not found. Install it with Homebrew");
    expect(text()).toContain("Not chosen.");
    expect(button("Start server")?.disabled).toBe(true);
    expect(server.scan).not.toHaveBeenCalled();
  });

  it("chooses the models folder and Start with Animama", async () => {
    await render(status({ models: null }));
    await click("Models folder: Choose…");
    expect(server.chooseModels).toHaveBeenCalledOnce();

    const autostart = document.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )!;
    await act(async () => autostart.click());
    expect(server.setAutostart).toHaveBeenCalledWith(false);
  });
});
