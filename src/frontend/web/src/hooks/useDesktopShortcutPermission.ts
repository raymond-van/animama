import { useCallback, useEffect, useRef, useState } from "react";

import { useRuntimePlatform } from "@/platform/RuntimePlatformProvider";

/**
 * Set once Animama has asked macOS for Input Monitoring, from Voice Mode or
 * from Settings. macOS shows its own prompt at most once, so the Voice Mode
 * request is not repeated and Settings > Shortcuts offers the way to grant it.
 */
export const INPUT_MONITORING_REQUESTED_KEY =
  "animama.desktop.inputMonitoringRequested";

export function inputMonitoringRequested(): boolean {
  try {
    return localStorage.getItem(INPUT_MONITORING_REQUESTED_KEY) === "1";
  } catch {
    return false;
  }
}

export function markInputMonitoringRequested(): void {
  try {
    localStorage.setItem(INPUT_MONITORING_REQUESTED_KEY, "1");
  } catch {
    // Without storage, Voice Mode asks again on its next start. macOS still
    // shows its prompt at most once.
  }
}

/**
 * Whether Press to talk is waiting for macOS Input Monitoring, with the two
 * ways to grant it, and whether global Press to talk works at all here. Other
 * shortcuts never need the permission.
 *
 * `shown` is whether the setting is on screen: only then is the status read,
 * and read again whenever the window regains focus, because the permission is
 * granted in System Settings, outside the app. The status is known once a chat
 * has set up the shortcuts in this session.
 */
export function useDesktopShortcutPermission(shown = true) {
  const platform = useRuntimePlatform();
  const bridge = platform.isDesktop
    ? platform.desktopBridge.shortcuts
    : undefined;
  const [requiresPermission, setRequiresPermission] = useState(false);
  const [pressToTalk, setPressToTalk] =
    useState<DesktopPressToTalkStatus | null>(null);
  const requiredRef = useRef(false);

  useEffect(() => {
    if (!bridge || !shown) return;
    let active = true;
    const apply = (status: DesktopShortcutsStatus) => {
      if (!active) return;
      const granted = requiredRef.current && !status.requiresPermission;
      requiredRef.current = status.requiresPermission;
      setRequiresPermission(status.requiresPermission);
      setPressToTalk(status.pressToTalk);
      // Granted in System Settings: reading the status does not start Press
      // to talk's hook, but a request does, without a prompt once allowed.
      if (granted) void bridge.requestPermissions().catch(() => undefined);
    };
    const refresh = () => {
      void bridge.getStatus().then(apply, () => undefined);
    };
    refresh();
    const unsubscribe = bridge.onStatusChange(apply);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener("focus", refresh);
    };
  }, [bridge, shown]);

  /** Shows macOS's prompt if it was never answered, and starts the hook if allowed. */
  const request = useCallback(async () => {
    if (!bridge) return;
    markInputMonitoringRequested();
    try {
      const status = await bridge.requestPermissions();
      requiredRef.current = status.requiresPermission;
      setRequiresPermission(status.requiresPermission);
    } catch {
      // The status stays as it was; the note keeps offering both ways.
    }
  }, [bridge]);

  /** After a denial macOS no longer prompts; its settings pane is the only way. */
  const openSettings = useCallback(async () => {
    await bridge?.openPermissionSettings?.().catch(() => undefined);
  }, [bridge]);

  return {
    requiresPermission,
    /** Null until a chat has set up the shortcuts in this session. */
    pressToTalk,
    request,
    openSettings: bridge?.openPermissionSettings ? openSettings : undefined,
  };
}
