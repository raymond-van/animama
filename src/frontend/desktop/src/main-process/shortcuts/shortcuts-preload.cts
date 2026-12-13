import { ipcRenderer, type IpcRendererEvent } from "electron";

const SHORTCUTS_CONFIGURE_CHANNEL = "anima:shortcuts:configure";
const SHORTCUTS_SET_CONTEXT_CHANNEL = "anima:shortcuts:set-context";
const SHORTCUTS_REQUEST_PERMISSIONS_CHANNEL =
  "anima:shortcuts:request-permissions";
const SHORTCUTS_OPEN_PERMISSION_SETTINGS_CHANNEL =
  "anima:shortcuts:open-permission-settings";
const SHORTCUTS_GET_STATUS_CHANNEL = "anima:shortcuts:get-status";
const SHORTCUTS_EVENT_CHANNEL = "anima:shortcuts:event";
const SHORTCUTS_STATUS_CHANGED_CHANNEL = "anima:shortcuts:status-changed";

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

const PRESS_TO_TALK_STATES = [
  "inactive",
  "listening",
  "pending",
  "unavailable",
] as const;
const PRESS_TO_TALK_REASONS = [
  "unsupported_system",
  "wayland_no_portal",
  "wayland_mouse_binding",
  "wayland_not_bound",
  "wayland_needs_menu_entry",
] as const;

type PressToTalkStatus = {
  state: (typeof PRESS_TO_TALK_STATES)[number];
  reason: (typeof PRESS_TO_TALK_REASONS)[number] | null;
  trigger: string | null;
};

type DesktopShortcutsStatus = {
  platform: string;
  supported: boolean;
  enabled: boolean;
  requiresPermission: boolean;
  reason: string | null;
  error: string | null;
  pressToTalk: PressToTalkStatus;
};

type ShortcutEventCallback = (event: DesktopShortcutEvent) => void;
type ShortcutStatusCallback = (status: DesktopShortcutsStatus) => void;

const DEFAULT_STATUS: DesktopShortcutsStatus = {
  platform: process.platform,
  supported: false,
  enabled: false,
  requiresPermission: false,
  reason: "Desktop shortcuts are unavailable.",
  error: null,
  pressToTalk: { state: "inactive", reason: null, trigger: null },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizePressToTalk(value: unknown): PressToTalkStatus {
  if (!isRecord(value)) return DEFAULT_STATUS.pressToTalk;
  return {
    state:
      PRESS_TO_TALK_STATES.find((state) => state === value.state) ?? "inactive",
    reason:
      PRESS_TO_TALK_REASONS.find((reason) => reason === value.reason) ?? null,
    // The desktop's own text for the key it bound: shown as text, and bounded.
    trigger:
      typeof value.trigger === "string" ? value.trigger.slice(0, 120) : null,
  };
}

function normalizeStatus(value: unknown): DesktopShortcutsStatus {
  if (!isRecord(value)) return DEFAULT_STATUS;
  return {
    platform:
      typeof value.platform === "string" && value.platform
        ? value.platform
        : process.platform,
    supported: value.supported === true,
    enabled: value.enabled === true,
    requiresPermission: value.requiresPermission === true,
    reason: typeof value.reason === "string" ? value.reason : null,
    error: typeof value.error === "string" ? value.error : null,
    pressToTalk: normalizePressToTalk(value.pressToTalk),
  };
}

function normalizeShortcutEvent(value: unknown): DesktopShortcutEvent | null {
  if (!isRecord(value)) return null;
  if (
    value.action !== "press_to_talk" &&
    value.action !== "quick_chat" &&
    value.action !== "toggle_dictation" &&
    value.action !== "toggle_voice_mode" &&
    value.action !== "toggle_voice_mute" &&
    value.action !== "skip_tts" &&
    value.action !== "toggle_pip"
  ) {
    return null;
  }
  if (value.phase !== "down" && value.phase !== "up") {
    return null;
  }
  return {
    action: value.action,
    phase: value.phase,
  };
}

async function invokeStatus(
  channel: string,
  value?: unknown,
): Promise<DesktopShortcutsStatus> {
  const result =
    arguments.length === 2
      ? await ipcRenderer.invoke(channel, value)
      : await ipcRenderer.invoke(channel);
  return normalizeStatus(result);
}

export function createShortcutsBridge() {
  return {
    configure: (config: DesktopShortcutsConfig) =>
      invokeStatus(SHORTCUTS_CONFIGURE_CHANNEL, config),
    setContext: (context: Partial<DesktopShortcutsContext>) =>
      invokeStatus(SHORTCUTS_SET_CONTEXT_CHANNEL, context),
    requestPermissions: () =>
      invokeStatus(SHORTCUTS_REQUEST_PERMISSIONS_CHANNEL),
    openPermissionSettings: async (): Promise<void> => {
      await ipcRenderer.invoke(SHORTCUTS_OPEN_PERMISSION_SETTINGS_CHANNEL);
    },
    getStatus: () => invokeStatus(SHORTCUTS_GET_STATUS_CHANNEL),
    onEvent: (callback: ShortcutEventCallback) => {
      const listener = (_event: IpcRendererEvent, value: unknown) => {
        const shortcutEvent = normalizeShortcutEvent(value);
        if (shortcutEvent) {
          callback(shortcutEvent);
        }
      };

      ipcRenderer.on(SHORTCUTS_EVENT_CHANNEL, listener);
      return () => {
        ipcRenderer.removeListener(SHORTCUTS_EVENT_CHANNEL, listener);
      };
    },
    onStatusChange: (callback: ShortcutStatusCallback) => {
      const listener = (_event: IpcRendererEvent, value: unknown) => {
        callback(normalizeStatus(value));
      };

      ipcRenderer.on(SHORTCUTS_STATUS_CHANGED_CHANNEL, listener);
      return () => {
        ipcRenderer.removeListener(SHORTCUTS_STATUS_CHANGED_CHANNEL, listener);
      };
    },
  };
}
