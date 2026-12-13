import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type GlobalInputShortcut =
  | {
      type: "keyboard";
      code: string;
      ctrlKey: boolean;
      altKey: boolean;
      shiftKey: boolean;
      metaKey: boolean;
    }
  | {
      type: "mouse";
      button: number;
      ctrlKey: boolean;
      altKey: boolean;
      shiftKey: boolean;
      metaKey: boolean;
    };

/**
 * How the desktop answered a binding it decides itself. Only the Linux addon
 * on a Wayland session reports one: there the desktop portal binds the key,
 * possibly after asking the person, and may bind a different key.
 */
export type GlobalInputHookState =
  /** Bound; `trigger` is the desktop's own description of the key, if any. */
  | { state: "bound"; trigger: string }
  /** No portal offers global shortcuts, or the desktop bound nothing. */
  | { state: "unavailable"; reason: "no_portal" | "not_bound" }
  /**
   * The desktop would not take the app's ID, and the request then failed:
   * it knows an app by its installed desktop entry. `detail` is for the log.
   */
  | { state: "unavailable"; reason: "unregistered"; detail: string }
  | { state: "failed"; detail: string };

export type NativeGlobalInputBinding = {
  isSupported(): boolean;
  permissionGranted(): boolean;
  requestPermission(): boolean;
  /**
   * The callback receives `true` or `false` for the binding going down or up.
   * The Linux addon also calls it with two strings, a state and its detail,
   * for a binding the desktop decides.
   */
  start(
    shortcut: GlobalInputShortcut,
    callback: (event: boolean | string, detail?: string) => void,
  ): void;
  stop(): void;
};

export type GlobalInputHook = {
  readonly supported: boolean;
  readonly requiresPermission: boolean;
  /**
   * Returns whether this started a new native registration; an unchanged
   * binding keeps its registration and only replaces the listeners.
   */
  start(
    shortcut: GlobalInputShortcut,
    callback: (down: boolean) => void,
    onState?: (state: GlobalInputHookState) => void,
  ): boolean;
  stop(): void;
  requestPermission(): boolean;
};

/** Resolve the addon beside the bundled main process. It is first-party code,
 * and the path is fixed rather than supplied by a renderer or environment.
 */
export function nativeGlobalInputBindingPath(
  moduleUrl = import.meta.url,
): string {
  return path.join(
    path.dirname(fileURLToPath(moduleUrl)),
    "native/animama_input_hook.node",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateNativeGlobalInputBinding(
  value: unknown,
): NativeGlobalInputBinding {
  const methods = [
    "isSupported",
    "permissionGranted",
    "requestPermission",
    "start",
    "stop",
  ] as const;
  if (
    !isRecord(value) ||
    methods.some((method) => typeof value[method] !== "function")
  ) {
    throw new Error("The packaged global input hook has an invalid interface.");
  }
  return value as NativeGlobalInputBinding;
}

function loadBinding(): NativeGlobalInputBinding {
  const require = createRequire(import.meta.url);
  return validateNativeGlobalInputBinding(
    require(nativeGlobalInputBindingPath()),
  );
}

function hookState(state: string, detail: string): GlobalInputHookState {
  if (state === "bound") return { state, trigger: detail };
  if (state === "unregistered")
    return { state: "unavailable", reason: state, detail };
  if (
    state === "unavailable" &&
    (detail === "no_portal" || detail === "not_bound")
  )
    return { state, reason: detail };
  return {
    state: "failed",
    detail: state === "failed" ? detail : `${state}: ${detail}`,
  };
}

/** Keep the native surface narrow: it receives one validated binding and emits
 * only matched down/up transitions, never the user's general input stream. A
 * binding the desktop decides (Linux on Wayland) also reports its state: a
 * fixed code, a failure message, or the desktop's own text for the key.
 */
export function createGlobalInputHook(
  binding: NativeGlobalInputBinding = loadBinding(),
): GlobalInputHook {
  let activeSignature: string | null = null;
  let activeCallback: ((down: boolean) => void) | null = null;
  let activeStateCallback: ((state: GlobalInputHookState) => void) | null =
    null;
  return {
    get supported() {
      return binding.isSupported();
    },
    get requiresPermission() {
      return binding.isSupported() && !binding.permissionGranted();
    },
    start(shortcut, callback, onState) {
      const signature = JSON.stringify(shortcut);
      activeCallback = callback;
      activeStateCallback = onState ?? null;
      if (activeSignature === signature) return false;
      if (activeSignature !== null) {
        binding.stop();
        activeSignature = null;
      }
      binding.start(shortcut, (event, detail) => {
        // A replaced or stopped registration may still have an answer queued.
        if (activeSignature !== signature) return;
        if (typeof event === "boolean") activeCallback?.(event);
        else activeStateCallback?.(hookState(event, detail ?? ""));
      });
      activeSignature = signature;
      return true;
    },
    stop() {
      if (activeSignature !== null) binding.stop();
      activeSignature = null;
      activeCallback = null;
      activeStateCallback = null;
    },
    requestPermission() {
      return binding.requestPermission();
    },
  };
}
