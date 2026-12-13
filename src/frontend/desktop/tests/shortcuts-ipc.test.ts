import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { readFileSync } from "node:fs";
import type { IpcMainInvokeEvent } from "electron";

const { handlers, registered, openExternal } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  registered: new Map<string, () => void>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(() => Promise.resolve()),
}));

vi.mock("electron", () => ({
  app: { on: vi.fn() },
  BrowserWindow: {
    fromWebContents: () => ({ isDestroyed: () => false }),
  },
  globalShortcut: {
    register: (accelerator: string, callback: () => void) => {
      registered.set(accelerator, callback);
      return true;
    },
    unregister: (accelerator: string) => {
      registered.delete(accelerator);
    },
  },
  ipcMain: {
    handle: (channel: string, callback: (...args: unknown[]) => unknown) => {
      handlers.set(channel, callback);
    },
  },
  shell: { openExternal },
}));
vi.mock("../src/main-process/logging.js", () => ({
  writeLog: () => undefined,
}));
const hook = vi.hoisted(() => ({
  supported: false,
  start: vi.fn<(...args: unknown[]) => boolean>(() => true),
  stop: vi.fn(),
}));
vi.mock("../src/main-process/shortcuts/global-input-hook.js", () => ({
  createGlobalInputHook: () => ({
    get supported() {
      return hook.supported;
    },
    requiresPermission: false,
    start: hook.start,
    stop: hook.stop,
    requestPermission: () => false,
  }),
}));

import {
  installShortcutsIpc,
  PRESS_TO_TALK_UNAVAILABLE_REASONS,
  retryPressToTalk,
  MAC_INPUT_MONITORING_SETTINGS_URL,
  SHORTCUTS_CONFIGURE_CHANNEL,
  SHORTCUTS_OPEN_PERMISSION_SETTINGS_CHANNEL,
  SHORTCUTS_EVENT_CHANNEL,
  SHORTCUTS_SET_CONTEXT_CHANNEL,
  SHORTCUTS_STATUS_CHANGED_CHANNEL,
} from "../src/main-process/shortcuts/shortcuts-ipc.js";

const SHORTCUTS = {
  press_to_talk: { code: "Backquote", ctrlKey: true },
  quick_chat: { code: "Slash", ctrlKey: true },
  toggle_dictation: { code: "Period", ctrlKey: true },
  toggle_voice_mode: { code: "Semicolon", ctrlKey: true },
  toggle_voice_mute: { code: "Quote", ctrlKey: true },
  skip_tts: { code: "BracketRight", ctrlKey: true },
  toggle_pip: { code: "Comma", ctrlKey: true },
};

const mainWindow = {
  isDestroyed: () => false,
  getURL: () => "http://127.0.0.1:41234/anima-1",
  once: vi.fn(),
  send: vi.fn(),
};
const event = { sender: mainWindow } as unknown as IpcMainInvokeEvent;

function invoke(channel: string, value: unknown) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return handler(event, value);
}

describe("desktop PiP shortcut", () => {
  beforeAll(async () => {
    installShortcutsIpc();
    await invoke(SHORTCUTS_CONFIGURE_CHANNEL, { shortcuts: SHORTCUTS });
  });

  it("is registered only while the main window reports PiP available", async () => {
    expect(registered.has("Ctrl+,")).toBe(false);

    await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, { pipAvailable: true });
    expect(registered.has("Ctrl+,")).toBe(true);

    await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, { pipAvailable: false });
    expect(registered.has("Ctrl+,")).toBe(false);
  });

  it("sends a toggle_pip event to the main window when pressed", async () => {
    await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, { pipAvailable: true });
    mainWindow.send.mockClear();

    registered.get("Ctrl+,")?.();

    expect(mainWindow.send).toHaveBeenCalledWith(SHORTCUTS_EVENT_CHANNEL, {
      action: "toggle_pip",
      phase: "down",
    });
  });

  it("keeps PiP availability when chat updates its own context", async () => {
    await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, { pipAvailable: true });
    await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, {
      quickChatAvailable: false,
      voiceModeAvailable: false,
    });

    expect(registered.has("Ctrl+,")).toBe(true);
  });
});

describe("Press to talk status", () => {
  type Status = {
    error: string | null;
    pressToTalk: {
      state: string;
      reason: string | null;
      trigger: string | null;
    };
  };
  type HookState =
    | { state: "bound"; trigger: string }
    | { state: "unavailable"; reason: string; detail?: string }
    | { state: "failed"; detail: string };
  const platform = process.platform;
  const environment = { ...process.env };
  const session = (value: NodeJS.Platform, wayland = false) => {
    Object.defineProperty(process, "platform", { value, configurable: true });
    delete process.env.XDG_SESSION_TYPE;
    if (wayland) process.env.WAYLAND_DISPLAY = "wayland-0";
    else delete process.env.WAYLAND_DISPLAY;
  };
  const configure = async (pressToTalk: unknown = SHORTCUTS.press_to_talk) => {
    installShortcutsIpc();
    await invoke(SHORTCUTS_CONFIGURE_CHANNEL, {
      shortcuts: { ...SHORTCUTS, press_to_talk: pressToTalk },
    });
    return (await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, {
      voiceModeAvailable: true,
      shortcutCaptureActive: false,
    })) as Status;
  };
  /** The answer listener the manager last gave the hook. */
  const answer = (state: HookState) =>
    (hook.start.mock.lastCall?.[2] as (state: HookState) => void)(state);
  const lastBroadcast = () =>
    mainWindow.send.mock.calls
      .filter(([channel]) => channel === SHORTCUTS_STATUS_CHANGED_CHANNEL)
      .at(-1)?.[1] as Status;

  beforeEach(() => {
    hook.supported = true;
    hook.start.mockClear();
    hook.start.mockReturnValue(true);
    hook.stop.mockClear();
    mainWindow.send.mockClear();
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", {
      value: platform,
      configurable: true,
    });
    process.env = { ...environment };
  });

  it("is unavailable, and no error, where the system has no input hook", async () => {
    hook.supported = false;
    session("darwin");

    const status = await configure();

    expect(status.pressToTalk).toEqual({
      state: "unavailable",
      reason: "unsupported_system",
      trigger: null,
    });
    // An error is raised to the person each time a chat opens.
    expect(status.error).toBeNull();
    expect(hook.start).not.toHaveBeenCalled();
  });

  it.each(["darwin", "win32", "linux"] as const)(
    "listens as soon as the hook starts on %s without Wayland",
    async (name) => {
      session(name);

      const status = await configure();

      expect(status.pressToTalk).toEqual({
        state: "listening",
        reason: null,
        trigger: null,
      });
      expect(status.error).toBeNull();
    },
  );

  it("waits for the desktop on Wayland, then reports the key it bound", async () => {
    session("linux", true);

    const status = await configure();
    expect(status.pressToTalk).toEqual({
      state: "pending",
      reason: null,
      trigger: null,
    });

    answer({ state: "bound", trigger: "Ctrl+`" });
    expect(lastBroadcast().pressToTalk).toEqual({
      state: "listening",
      reason: null,
      trigger: "Ctrl+`",
    });
  });

  it("keeps the desktop's answer while the same binding stays registered", async () => {
    session("linux", true);
    await configure();
    answer({ state: "bound", trigger: "F8" });
    // The hook retains an unchanged registration and says so.
    hook.start.mockReturnValue(false);

    const status = (await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, {
      voiceModeActive: true,
    })) as Status;

    expect(status.pressToTalk).toEqual({
      state: "listening",
      reason: null,
      trigger: "F8",
    });
  });

  it.each([
    ["no_portal", "wayland_no_portal"],
    ["not_bound", "wayland_not_bound"],
  ])(
    "is unavailable, and no error, when the desktop answers %s",
    async (reason, expected) => {
      session("linux", true);
      await configure();

      answer({ state: "unavailable", reason });

      expect(lastBroadcast().pressToTalk).toEqual({
        state: "unavailable",
        reason: expected,
        trigger: null,
      });
      expect(lastBroadcast().error).toBeNull();
    },
  );

  it("asks for the application-menu entry when the desktop would not take the app's ID", async () => {
    session("linux", true);
    await configure();

    answer({
      state: "unavailable",
      reason: "unregistered",
      detail: "The desktop portal did not answer.",
    });

    expect(lastBroadcast().pressToTalk).toEqual({
      state: "unavailable",
      reason: "wayland_needs_menu_entry",
      trigger: null,
    });
    // Not an error: a fresh AppImage starts in this state on such a desktop.
    expect(lastBroadcast().error).toBeNull();
  });

  it("asks the desktop again once the application-menu entry changes", async () => {
    session("linux", true);
    await configure();
    answer({ state: "unavailable", reason: "unregistered", detail: "" });
    hook.stop.mockClear();
    hook.start.mockClear();

    await retryPressToTalk();

    expect(hook.stop).toHaveBeenCalled();
    expect(hook.start).toHaveBeenCalledTimes(1);
    expect(lastBroadcast().pressToTalk.state).toBe("pending");
  });

  it("leaves a working binding alone when the application-menu entry changes", async () => {
    session("linux", true);
    await configure();
    answer({ state: "bound", trigger: "F8" });
    hook.stop.mockClear();
    hook.start.mockClear();

    await retryPressToTalk();

    expect(hook.stop).not.toHaveBeenCalled();
    expect(hook.start).not.toHaveBeenCalled();
  });

  it("does not start a mouse binding on Wayland, which the portal cannot bind", async () => {
    session("linux", true);

    const status = await configure({ type: "mouse", button: 4 });

    expect(status.pressToTalk).toEqual({
      state: "unavailable",
      reason: "wayland_mouse_binding",
      trigger: null,
    });
    expect(status.error).toBeNull();
    expect(hook.start).not.toHaveBeenCalled();
    expect(hook.stop).toHaveBeenCalled();
  });

  it("reports a portal failure as an error", async () => {
    session("linux", true);
    await configure();

    answer({ state: "failed", detail: "The desktop portal did not answer." });

    expect(lastBroadcast().error).toContain(
      "The desktop portal did not answer.",
    );
    expect(lastBroadcast().pressToTalk.state).toBe("inactive");
  });

  it("asks the desktop again when the shortcut is recorded after a failure", async () => {
    session("linux", true);
    await configure();
    answer({ state: "failed", detail: "The desktop portal did not answer." });
    hook.stop.mockClear();
    hook.start.mockClear();

    await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, {
      shortcutCaptureActive: true,
    });
    expect(hook.stop).toHaveBeenCalled();
    const status = (await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, {
      shortcutCaptureActive: false,
    })) as Status;

    expect(hook.start).toHaveBeenCalledTimes(1);
    expect(status.pressToTalk.state).toBe("pending");
    expect(status.error).toBeNull();
  });

  it("asks the desktop again when the shortcut is recorded after a refusal", async () => {
    session("linux", true);
    await configure();
    answer({ state: "unavailable", reason: "not_bound" });
    hook.stop.mockClear();
    hook.start.mockClear();

    await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, {
      shortcutCaptureActive: true,
    });
    expect(hook.stop).toHaveBeenCalled();
    const status = (await invoke(SHORTCUTS_SET_CONTEXT_CHANNEL, {
      shortcutCaptureActive: false,
    })) as Status;

    expect(hook.start).toHaveBeenCalledTimes(1);
    expect(status.pressToTalk.state).toBe("pending");
  });
});

describe("Input Monitoring settings", () => {
  const platform = process.platform;
  const setPlatform = (value: NodeJS.Platform) =>
    Object.defineProperty(process, "platform", {
      value,
      configurable: true,
    });

  beforeAll(() => {
    installShortcutsIpc();
  });
  afterEach(() => {
    setPlatform(platform);
    openExternal.mockClear();
  });

  it("opens the macOS Input Monitoring pane for the main window", async () => {
    setPlatform("darwin");

    await invoke(SHORTCUTS_OPEN_PERMISSION_SETTINGS_CHANNEL, undefined);

    expect(openExternal).toHaveBeenCalledWith(
      MAC_INPUT_MONITORING_SETTINGS_URL,
    );
  });

  it("does nothing on platforms without the permission", async () => {
    setPlatform("win32");

    await invoke(SHORTCUTS_OPEN_PERMISSION_SETTINGS_CHANNEL, undefined);

    expect(openExternal).not.toHaveBeenCalled();
  });

  it("refuses a PiP window", async () => {
    setPlatform("darwin");
    const pip = {
      sender: {
        ...mainWindow,
        getURL: () => "http://127.0.0.1:1/desktop/pip/a",
      },
    } as unknown as IpcMainInvokeEvent;
    const handler = handlers.get(SHORTCUTS_OPEN_PERMISSION_SETTINGS_CHANNEL)!;

    await expect(handler(pip)).rejects.toThrow("PiP windows");
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe("Press to talk status across the bridge", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

  it("passes every unavailable reason through the preload", () => {
    // The preload keeps its own copy: it cannot import main-process code.
    const preload = read("src/main-process/shortcuts/shortcuts-preload.cts");
    const list = /PRESS_TO_TALK_REASONS = \[([^\]]*)\]/u.exec(preload)?.[1];
    const reasons = [...(list ?? "").matchAll(/"([a-z_]+)"/gu)].map(
      (match) => match[1],
    );
    expect(reasons).toEqual([...PRESS_TO_TALK_UNAVAILABLE_REASONS]);
  });

  it("asks the desktop again whenever the application-menu entry changes", () => {
    // The reporter on Hyprland had to restart before this was wired.
    const main = read("src/main.ts");
    const setter = /setMenuEntry: \(enabled\) => \{([\s\S]*?)\n {4}\},/u.exec(
      main,
    )?.[1];
    expect(setter).toContain("linuxEntries.setMenuEntry(enabled)");
    expect(setter).toContain("void retryPressToTalk()");
  });
});
