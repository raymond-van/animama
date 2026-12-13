import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  shell,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";

import { writeLog } from "../logging.js";
import { linuxSessionType } from "../window/floating-window.js";
import {
  createGlobalInputHook,
  type GlobalInputHook,
  type GlobalInputHookState,
  type GlobalInputShortcut,
} from "./global-input-hook.js";

export const SHORTCUTS_CONFIGURE_CHANNEL = "anima:shortcuts:configure";
export const SHORTCUTS_SET_CONTEXT_CHANNEL = "anima:shortcuts:set-context";
export const SHORTCUTS_REQUEST_PERMISSIONS_CHANNEL =
  "anima:shortcuts:request-permissions";
export const SHORTCUTS_OPEN_PERMISSION_SETTINGS_CHANNEL =
  "anima:shortcuts:open-permission-settings";
export const SHORTCUTS_GET_STATUS_CHANNEL = "anima:shortcuts:get-status";
/**
 * System Settings > Privacy & Security > Input Monitoring. macOS asks for this
 * permission only once; after a denial this pane is the only way to grant it.
 */
export const MAC_INPUT_MONITORING_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent";
export const SHORTCUTS_EVENT_CHANNEL = "anima:shortcuts:event";
export const SHORTCUTS_STATUS_CHANGED_CHANNEL =
  "anima:shortcuts:status-changed";

type DesktopShortcutAction =
  | "press_to_talk"
  | "quick_chat"
  | "toggle_dictation"
  | "toggle_voice_mode"
  | "toggle_voice_mute"
  | "skip_tts"
  | "toggle_pip";

type DesktopKeyboardShortcut = {
  type?: "keyboard";
  code: string;
  key?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
};

type DesktopMouseShortcut = {
  type: "mouse";
  button: number;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
};

type DesktopShortcut = DesktopKeyboardShortcut | DesktopMouseShortcut;

type DesktopOneShotShortcutAction = Exclude<
  DesktopShortcutAction,
  "press_to_talk"
>;

type DesktopShortcutsConfig = {
  shortcuts: Record<DesktopShortcutAction, DesktopShortcut>;
};

type DesktopShortcutsContext = {
  quickChatAvailable: boolean;
  pipAvailable: boolean;
  voiceModeAvailable: boolean;
  voiceModeActive: boolean;
  ttsAudioActive: boolean;
  shortcutCaptureActive: boolean;
};

type DesktopShortcutEvent = {
  action: DesktopShortcutAction;
  phase: "down" | "up";
};

/** Why global Press to talk cannot work here; the renderer words each one. */
export const PRESS_TO_TALK_UNAVAILABLE_REASONS = [
  "unsupported_system",
  // Wayland, and no desktop portal that offers global shortcuts.
  "wayland_no_portal",
  // Wayland, where the portal binds keys only.
  "wayland_mouse_binding",
  // Wayland, and the desktop bound nothing or withdrew the binding.
  "wayland_not_bound",
  // Wayland, and the desktop would not take the app's ID: it knows an app by
  // its desktop entry, which the application-menu setting installs.
  "wayland_needs_menu_entry",
] as const;

type PressToTalkUnavailableReason =
  (typeof PRESS_TO_TALK_UNAVAILABLE_REASONS)[number];

/**
 * Global Press to talk on its own, because being unavailable is not an
 * error: `error` is raised to the person, and this is shown where the
 * shortcut is set.
 */
type PressToTalkStatus = {
  /** `pending`: a Wayland desktop has not yet answered the binding. */
  state: "inactive" | "listening" | "pending" | "unavailable";
  reason: PressToTalkUnavailableReason | null;
  /** The key a Wayland desktop bound, in its own words; it may differ. */
  trigger: string | null;
};

type DesktopShortcutsStatus = {
  platform: NodeJS.Platform;
  supported: boolean;
  enabled: boolean;
  requiresPermission: boolean;
  reason: string | null;
  error: string | null;
  pressToTalk: PressToTalkStatus;
};

/** On Wayland the desktop portal owns the binding and answers in its own time. */
type PortalAnswer =
  | { state: "pending" }
  | { state: "bound"; trigger: string }
  | { state: "unavailable"; reason: PressToTalkUnavailableReason }
  /** The portal could not be asked; `pressToTalkError` says why. */
  | { state: "failed" };

function waylandSession(): boolean {
  return (
    process.platform === "linux" && linuxSessionType(process.env) === "wayland"
  );
}

const DEFAULT_CONTEXT: DesktopShortcutsContext = {
  quickChatAvailable: false,
  pipAvailable: false,
  voiceModeAvailable: false,
  voiceModeActive: false,
  ttsAudioActive: false,
  shortcutCaptureActive: false,
};

const MODIFIER_CODES = new Set([
  "AltLeft",
  "AltRight",
  "ControlLeft",
  "ControlRight",
  "MetaLeft",
  "MetaRight",
  "ShiftLeft",
  "ShiftRight",
]);

const ACTIONS: DesktopShortcutAction[] = [
  "press_to_talk",
  "quick_chat",
  "toggle_dictation",
  "toggle_voice_mode",
  "toggle_voice_mute",
  "skip_tts",
  "toggle_pip",
];

const ONE_SHOT_ACTIONS: DesktopOneShotShortcutAction[] = [
  "quick_chat",
  "toggle_dictation",
  "toggle_voice_mode",
  "toggle_voice_mute",
  "skip_tts",
  "toggle_pip",
];

const ONE_SHOT_SHORTCUT_COOLDOWN_MS = 100;

const CODE_TO_ACCELERATOR_KEY: Record<string, string> = {
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  Backquote: "`",
  Backslash: "\\",
  Backspace: "Backspace",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Delete: "Delete",
  End: "End",
  Enter: "Enter",
  Equal: "=",
  Escape: "Escape",
  Home: "Home",
  Insert: "Insert",
  Minus: "-",
  NumpadEnter: "Enter",
  PageDown: "PageDown",
  PageUp: "PageUp",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
  Space: "Space",
  Tab: "Tab",
};

let shortcutsIpcInstalled = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasShortcutModifier(shortcut: DesktopKeyboardShortcut): boolean {
  return (
    shortcut.ctrlKey === true ||
    shortcut.altKey === true ||
    shortcut.shiftKey === true ||
    shortcut.metaKey === true
  );
}

function isMouseShortcut(
  shortcut: DesktopShortcut,
): shortcut is DesktopMouseShortcut {
  return shortcut.type === "mouse";
}

function normalizeKeyboardShortcut(
  value: unknown,
): DesktopKeyboardShortcut | null {
  if (!isRecord(value) || typeof value.code !== "string") return null;
  const code = value.code.trim();
  const shortcut: DesktopKeyboardShortcut = {
    code,
    ...(typeof value.key === "string" && value.key ? { key: value.key } : {}),
    ...(value.ctrlKey === true ? { ctrlKey: true } : {}),
    ...(value.altKey === true ? { altKey: true } : {}),
    ...(value.shiftKey === true ? { shiftKey: true } : {}),
    ...(value.metaKey === true ? { metaKey: true } : {}),
  };
  if (!code || MODIFIER_CODES.has(code) || !hasShortcutModifier(shortcut)) {
    return null;
  }
  if (!keyToAccelerator(shortcut)) return null;
  return shortcut;
}

function normalizeMouseShortcut(value: unknown): DesktopMouseShortcut | null {
  if (!isRecord(value) || value.type !== "mouse") return null;
  if (
    typeof value.button !== "number" ||
    !Number.isSafeInteger(value.button) ||
    value.button <= 0 ||
    value.button > 32
  ) {
    return null;
  }
  return {
    type: "mouse",
    button: value.button,
    ...(value.ctrlKey === true ? { ctrlKey: true } : {}),
    ...(value.altKey === true ? { altKey: true } : {}),
    ...(value.shiftKey === true ? { shiftKey: true } : {}),
    ...(value.metaKey === true ? { metaKey: true } : {}),
  };
}

function normalizeShortcut(
  action: DesktopShortcutAction,
  value: unknown,
): DesktopShortcut | null {
  if (action === "press_to_talk") {
    return normalizeMouseShortcut(value) ?? normalizeKeyboardShortcut(value);
  }
  return normalizeKeyboardShortcut(value);
}

function normalizeConfig(value: unknown): DesktopShortcutsConfig {
  if (!isRecord(value)) {
    throw new Error("Expected desktop shortcuts config object");
  }
  const shortcutsValue = isRecord(value.shortcuts) ? value.shortcuts : {};
  const shortcuts: Partial<Record<DesktopShortcutAction, DesktopShortcut>> = {};

  for (const action of ACTIONS) {
    const shortcut = normalizeShortcut(action, shortcutsValue[action]);
    if (!shortcut) {
      throw new Error(`Missing shortcut for ${action}`);
    }
    shortcuts[action] = shortcut;
  }

  return {
    shortcuts: shortcuts as Record<DesktopShortcutAction, DesktopShortcut>,
  };
}

function keyToAccelerator(shortcut: DesktopKeyboardShortcut): string | null {
  if (/^Key[A-Z]$/.test(shortcut.code)) return shortcut.code.slice(3);
  if (/^Digit[0-9]$/.test(shortcut.code)) return shortcut.code.slice(5);
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(shortcut.code)) return shortcut.code;
  return CODE_TO_ACCELERATOR_KEY[shortcut.code] ?? null;
}

function toAccelerator(shortcut: DesktopKeyboardShortcut): string | null {
  const key = keyToAccelerator(shortcut);
  if (!key) return null;

  return [
    shortcut.ctrlKey === true ? "Ctrl" : "",
    shortcut.altKey === true ? "Alt" : "",
    shortcut.shiftKey === true ? "Shift" : "",
    shortcut.metaKey === true ? "Meta" : "",
    key,
  ]
    .filter(Boolean)
    .join("+");
}

function toGlobalInputShortcut(shortcut: DesktopShortcut): GlobalInputShortcut {
  const modifiers = {
    ctrlKey: shortcut.ctrlKey === true,
    altKey: shortcut.altKey === true,
    shiftKey: shortcut.shiftKey === true,
    metaKey: shortcut.metaKey === true,
  };
  return isMouseShortcut(shortcut)
    ? { type: "mouse", button: shortcut.button, ...modifiers }
    : { type: "keyboard", code: shortcut.code, ...modifiers };
}

function assertMainWindowSender(event: IpcMainInvokeEvent): WebContents {
  if (event.sender.isDestroyed()) {
    throw new Error("Shortcut IPC request did not come from a live renderer");
  }
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window.isDestroyed()) {
    throw new Error("Shortcut IPC request did not come from a live window");
  }
  const url = event.sender.getURL();
  if (url.includes("/desktop/pip/")) {
    throw new Error("PiP windows cannot configure desktop shortcuts");
  }
  if (url.includes("/desktop/quick-chat/")) {
    throw new Error("Quick Chat windows cannot configure desktop shortcuts");
  }
  return event.sender;
}

class DesktopShortcutManager {
  private config: DesktopShortcutsConfig | null = null;
  private context: DesktopShortcutsContext = DEFAULT_CONTEXT;
  private owner: WebContents | null = null;
  private registeredAccelerators = new Map<
    DesktopOneShotShortcutAction,
    string
  >();
  private oneShotCooldownTimers = new Map<
    DesktopOneShotShortcutAction,
    ReturnType<typeof setTimeout>
  >();
  private registrationError: string | null = null;
  private pressToTalkError: string | null = null;
  private pressToTalkListening = false;
  private pressToTalkUnavailable: PressToTalkUnavailableReason | null = null;
  /** The desktop's answer for the registered binding; null off Wayland. */
  private portalAnswer: PortalAnswer | null = null;
  private globalInputHook: GlobalInputHook | null = null;
  private pressToTalkDown = false;
  private refreshSequence = 0;

  private readonly handleGlobalInput = (down: boolean) => {
    if (down) this.pressToTalkDownEvent();
    else this.releasePressToTalkIfHeld();
  };

  private readonly handlePortalState = (state: GlobalInputHookState) => {
    // The hook reports only for its current registration.
    if (!this.portalAnswer) return;
    if (state.state === "bound") {
      this.portalAnswer = state;
      this.pressToTalkError = null;
    } else {
      this.releasePressToTalkIfHeld();
      if (state.state === "unavailable") {
        if (state.reason === "unregistered")
          writeLog(
            "info",
            `Press to talk: the desktop did not take the app's ID (${state.detail})`,
          );
        this.portalAnswer = {
          state: "unavailable",
          reason:
            state.reason === "no_portal"
              ? "wayland_no_portal"
              : state.reason === "unregistered"
                ? "wayland_needs_menu_entry"
                : "wayland_not_bound",
        };
      } else {
        this.portalAnswer = { state: "failed" };
        this.pressToTalkError = `Failed to start Press to talk shortcut hook: ${state.detail}`;
        writeLog("error", this.pressToTalkError);
      }
    }
    this.pressToTalkListening = this.portalAnswer?.state === "bound";
    this.broadcastStatus();
  };

  async configure(
    owner: WebContents,
    value: unknown,
  ): Promise<DesktopShortcutsStatus> {
    this.setOwner(owner);
    this.config = normalizeConfig(value);
    this.releasePressToTalkIfHeld();
    await this.refreshRegistrations();
    return this.getStatus();
  }

  async setContext(
    owner: WebContents,
    value: unknown,
  ): Promise<DesktopShortcutsStatus> {
    this.setOwner(owner);
    if (!isRecord(value)) {
      throw new Error("Expected shortcut context object");
    }
    this.context = {
      ...this.context,
      ...(typeof value.voiceModeAvailable === "boolean"
        ? { voiceModeAvailable: value.voiceModeAvailable }
        : {}),
      ...(typeof value.quickChatAvailable === "boolean"
        ? { quickChatAvailable: value.quickChatAvailable }
        : {}),
      ...(typeof value.pipAvailable === "boolean"
        ? { pipAvailable: value.pipAvailable }
        : {}),
      ...(typeof value.voiceModeActive === "boolean"
        ? { voiceModeActive: value.voiceModeActive }
        : {}),
      ...(typeof value.ttsAudioActive === "boolean"
        ? { ttsAudioActive: value.ttsAudioActive }
        : {}),
      ...(typeof value.shortcutCaptureActive === "boolean"
        ? { shortcutCaptureActive: value.shortcutCaptureActive }
        : {}),
    };
    if (!this.actionApplicable("press_to_talk")) {
      this.releasePressToTalkIfHeld();
    }
    await this.refreshRegistrations();
    return this.getStatus();
  }

  async requestPermissions(): Promise<DesktopShortcutsStatus> {
    try {
      this.ensureGlobalInputHook().requestPermission();
      await this.refreshRegistrations();
    } catch (error) {
      this.pressToTalkError = `Failed to request global input permission: ${
        error instanceof Error ? error.message : "Unknown native input error."
      }`;
      writeLog("error", this.pressToTalkError);
    }
    return this.broadcastStatus();
  }

  /**
   * Ask the desktop again when its last answer was a refusal or a failure,
   * and leave a working binding alone. A Wayland desktop knows the app by its
   * desktop entry, so the application-menu setting changing is a reason to.
   */
  async retryPressToTalk(): Promise<void> {
    if (
      this.portalAnswer?.state !== "unavailable" &&
      this.portalAnswer?.state !== "failed"
    )
      return;
    this.stopPressToTalkHook();
    await this.refreshRegistrations();
  }

  getStatus(): DesktopShortcutsStatus {
    const enabled =
      this.registeredAccelerators.size > 0 ||
      (this.pressToTalkListening && this.actionApplicable("press_to_talk"));
    return {
      platform: process.platform,
      supported: true,
      enabled,
      requiresPermission: this.globalInputHook?.requiresPermission ?? false,
      reason: enabled ? null : this.statusReason(),
      error: this.statusError(),
      pressToTalk: this.pressToTalkStatus(),
    };
  }

  private pressToTalkStatus(): PressToTalkStatus {
    const status = (
      state: PressToTalkStatus["state"],
      reason: PressToTalkUnavailableReason | null = null,
      trigger: string | null = null,
    ): PressToTalkStatus => ({ state, reason, trigger });
    if (this.pressToTalkUnavailable)
      return status("unavailable", this.pressToTalkUnavailable);
    const answer = this.portalAnswer;
    if (answer?.state === "unavailable")
      return status("unavailable", answer.reason);
    if (answer?.state === "pending") return status("pending");
    if (!this.pressToTalkListening) return status("inactive");
    return status(
      "listening",
      null,
      answer?.state === "bound" ? answer.trigger : null,
    );
  }

  dispose(): void {
    this.releasePressToTalkIfHeld();
    this.clearOneShotCooldowns();
    this.unregisterOneShotAccelerators();
    this.stopPressToTalkHook();
  }

  private setOwner(owner: WebContents): void {
    if (this.owner === owner) return;
    this.owner = owner;
    owner.once("destroyed", () => {
      if (this.owner === owner) {
        this.owner = null;
        this.context = DEFAULT_CONTEXT;
        this.pressToTalkDown = false;
        this.clearOneShotCooldowns();
        this.unregisterOneShotAccelerators();
        this.stopPressToTalkHook();
      }
    });
  }

  private actionApplicable(action: DesktopShortcutAction): boolean {
    if (
      !this.owner ||
      this.owner.isDestroyed() ||
      !this.config ||
      this.context.shortcutCaptureActive
    ) {
      return false;
    }

    switch (action) {
      case "press_to_talk":
        return this.context.voiceModeActive;
      case "quick_chat":
        return this.context.quickChatAvailable;
      case "toggle_dictation":
        // Dictation and Voice Mode share the microphone; one runs at a time.
        return this.context.voiceModeAvailable && !this.context.voiceModeActive;
      case "toggle_voice_mode":
        return this.context.voiceModeAvailable;
      case "toggle_voice_mute":
        return this.context.voiceModeActive;
      case "skip_tts":
        return this.context.ttsAudioActive;
      case "toggle_pip":
        return this.context.pipAvailable;
    }
  }

  private statusReason(): string | null {
    if (!this.config) return "No desktop shortcuts are configured.";
    if (this.context.shortcutCaptureActive) {
      return "Desktop shortcuts are paused while recording a shortcut.";
    }
    if (!this.context.voiceModeAvailable) {
      return "Voice Mode is not available in the current chat.";
    }
    return null;
  }

  private statusError(): string | null {
    const errors = [this.registrationError, this.pressToTalkError].filter(
      (error): error is string => typeof error === "string" && error.length > 0,
    );
    return errors.length > 0 ? errors.join(" ") : null;
  }

  private sendEvent(
    action: DesktopShortcutAction,
    phase: DesktopShortcutEvent["phase"] = "down",
  ): void {
    if (!this.owner || this.owner.isDestroyed()) return;
    this.owner.send(SHORTCUTS_EVENT_CHANNEL, { action, phase });
  }

  private unregisterOneShotAccelerators(): void {
    for (const accelerator of this.registeredAccelerators.values()) {
      globalShortcut.unregister(accelerator);
    }
    this.registeredAccelerators.clear();
  }

  private clearOneShotCooldowns(): void {
    for (const timer of this.oneShotCooldownTimers.values()) {
      clearTimeout(timer);
    }
    this.oneShotCooldownTimers.clear();
  }

  private restartOneShotCooldown(action: DesktopOneShotShortcutAction): void {
    const existingTimer = this.oneShotCooldownTimers.get(action);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const timer = setTimeout(() => {
      this.oneShotCooldownTimers.delete(action);
    }, ONE_SHOT_SHORTCUT_COOLDOWN_MS);
    this.oneShotCooldownTimers.set(action, timer);
  }

  private handleOneShotShortcut(action: DesktopOneShotShortcutAction): void {
    if (this.oneShotCooldownTimers.has(action)) {
      this.restartOneShotCooldown(action);
      return;
    }
    if (!this.actionApplicable(action)) return;
    this.restartOneShotCooldown(action);
    this.sendEvent(action);
  }

  private async refreshRegistrations(): Promise<void> {
    const sequence = ++this.refreshSequence;
    this.unregisterOneShotAccelerators();
    this.registrationError = null;
    if (!this.config) return;

    const failures: string[] = [];
    for (const action of ONE_SHOT_ACTIONS) {
      if (!this.actionApplicable(action)) continue;
      const shortcut = this.config.shortcuts[action];
      if (isMouseShortcut(shortcut)) {
        failures.push(`${action}: mouse shortcuts are not supported`);
        continue;
      }
      const accelerator = toAccelerator(shortcut);
      if (!accelerator) {
        failures.push(`${action}: unsupported key ${shortcut.code}`);
        continue;
      }

      const registered = globalShortcut.register(accelerator, () => {
        this.handleOneShotShortcut(action);
      });

      if (registered) {
        this.registeredAccelerators.set(action, accelerator);
        continue;
      }
      failures.push(`${action}: ${accelerator}`);
    }

    this.registrationError =
      failures.length > 0
        ? `Failed to register desktop shortcuts: ${failures.join(", ")}`
        : null;
    if (this.registrationError) {
      writeLog("error", this.registrationError);
    }
    await this.refreshPressToTalkHook(sequence);
    if (sequence !== this.refreshSequence) return;
    this.broadcastStatus();
  }

  private async refreshPressToTalkHook(sequence: number): Promise<void> {
    if (!this.config) {
      this.pressToTalkListening = false;
      this.pressToTalkError = null;
      this.pressToTalkUnavailable = null;
      return;
    }
    if (
      !this.owner ||
      this.owner.isDestroyed() ||
      this.context.shortcutCaptureActive
    ) {
      // Recording a shortcut again is how the person asks a desktop that
      // bound nothing, or could not be asked, to try once more, even for the
      // same key.
      if (
        this.portalAnswer?.state === "unavailable" ||
        this.portalAnswer?.state === "failed"
      )
        this.stopPressToTalkHook();
      this.pressToTalkListening = false;
      return;
    }

    try {
      const hook = this.ensureGlobalInputHook();
      this.pressToTalkUnavailable = null;
      if (!hook.supported) {
        this.pressToTalkListening = false;
        this.pressToTalkError = null;
        this.pressToTalkUnavailable = "unsupported_system";
        return;
      }
      if (hook.requiresPermission) {
        this.pressToTalkListening = false;
        this.pressToTalkError = null;
        return;
      }
      const shortcut = toGlobalInputShortcut(
        this.config.shortcuts.press_to_talk,
      );
      const wayland = waylandSession();
      if (wayland && shortcut.type === "mouse") {
        this.stopPressToTalkHook();
        this.pressToTalkError = null;
        this.pressToTalkUnavailable = "wayland_mouse_binding";
        return;
      }
      const started = hook.start(
        shortcut,
        this.handleGlobalInput,
        this.handlePortalState,
      );
      if (sequence !== this.refreshSequence) return;
      if (started) {
        this.pressToTalkError = null;
        this.portalAnswer = wayland ? { state: "pending" } : null;
      }
      // On Wayland the binding is live only once the desktop has bound it.
      this.pressToTalkListening = wayland
        ? this.portalAnswer?.state === "bound"
        : true;
    } catch (error) {
      if (sequence !== this.refreshSequence) return;
      const message =
        error instanceof Error
          ? error.message
          : "Unknown native input startup error.";
      this.pressToTalkListening = false;
      this.portalAnswer = null;
      this.pressToTalkError = `Failed to start Press to talk shortcut hook: ${message}`;
      writeLog("error", this.pressToTalkError);
    }
  }

  private ensureGlobalInputHook(): GlobalInputHook {
    this.globalInputHook ??= createGlobalInputHook();
    return this.globalInputHook;
  }

  private stopPressToTalkHook(): void {
    this.globalInputHook?.stop();
    this.pressToTalkListening = false;
    this.portalAnswer = null;
  }

  private pressToTalkDownEvent(): void {
    if (this.pressToTalkDown || !this.actionApplicable("press_to_talk")) {
      return;
    }
    this.pressToTalkDown = true;
    this.sendEvent("press_to_talk", "down");
  }

  private releasePressToTalkIfHeld(): void {
    if (!this.pressToTalkDown) return;
    this.pressToTalkDown = false;
    this.sendEvent("press_to_talk", "up");
  }

  private broadcastStatus(): DesktopShortcutsStatus {
    const status = this.getStatus();
    if (this.owner && !this.owner.isDestroyed()) {
      this.owner.send(SHORTCUTS_STATUS_CHANGED_CHANNEL, status);
    }
    return status;
  }
}

const manager = new DesktopShortcutManager();

/** See `DesktopShortcutManager.retryPressToTalk`. */
export function retryPressToTalk(): Promise<void> {
  return manager.retryPressToTalk();
}

export function installShortcutsIpc(): void {
  if (shortcutsIpcInstalled) return;
  shortcutsIpcInstalled = true;

  ipcMain.handle(
    SHORTCUTS_CONFIGURE_CHANNEL,
    (event: IpcMainInvokeEvent, config: unknown) =>
      manager.configure(assertMainWindowSender(event), config),
  );

  ipcMain.handle(
    SHORTCUTS_SET_CONTEXT_CHANNEL,
    (event: IpcMainInvokeEvent, context: unknown) =>
      manager.setContext(assertMainWindowSender(event), context),
  );

  ipcMain.handle(SHORTCUTS_REQUEST_PERMISSIONS_CHANNEL, () =>
    manager.requestPermissions(),
  );

  ipcMain.handle(
    SHORTCUTS_OPEN_PERMISSION_SETTINGS_CHANNEL,
    async (event: IpcMainInvokeEvent) => {
      assertMainWindowSender(event);
      // Only macOS gates Press to talk's input hook behind a permission.
      if (process.platform === "darwin") {
        await shell.openExternal(MAC_INPUT_MONITORING_SETTINGS_URL);
      }
    },
  );

  ipcMain.handle(SHORTCUTS_GET_STATUS_CHANNEL, () => manager.getStatus());

  app.on("will-quit", () => {
    manager.dispose();
  });
}
