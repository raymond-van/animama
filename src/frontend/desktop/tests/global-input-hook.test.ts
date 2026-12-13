import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  createGlobalInputHook,
  nativeGlobalInputBindingPath,
  validateNativeGlobalInputBinding,
  type NativeGlobalInputBinding,
} from "../src/main-process/shortcuts/global-input-hook.js";

function fixture({ permission = true } = {}) {
  let nativeCallback:
    | ((event: boolean | string, detail?: string) => void)
    | undefined;
  const binding: NativeGlobalInputBinding = {
    isSupported: vi.fn(() => true),
    permissionGranted: vi.fn(() => permission),
    requestPermission: vi.fn(() => true),
    start: vi.fn((_shortcut, callback) => {
      nativeCallback = callback;
    }),
    stop: vi.fn(),
  };
  return {
    binding,
    emit: (down: boolean) => nativeCallback?.(down),
    /** What the Linux addon reports about a desktop-portal binding. */
    emitState: (state: string, detail: string) =>
      nativeCallback?.(state, detail),
  };
}

const keyboard = {
  type: "keyboard" as const,
  code: "Backquote",
  ctrlKey: true,
  altKey: false,
  shiftKey: false,
  metaKey: false,
};

describe("first-party global input hook", () => {
  it("loads the native binary only from beside the bundled main process", () => {
    const main = path.resolve("/Applications/Animama/dist/main.js");
    expect(nativeGlobalInputBindingPath(pathToFileURL(main).href)).toBe(
      path.join(path.dirname(main), "native", "animama_input_hook.node"),
    );
    expect(() => validateNativeGlobalInputBinding({ start() {} })).toThrow(
      "invalid interface",
    );
  });

  it("reports permission and forwards only matched down/up transitions", () => {
    const current = fixture({ permission: false });
    const hook = createGlobalInputHook(current.binding);
    const listener = vi.fn();

    expect(hook.supported).toBe(true);
    expect(hook.requiresPermission).toBe(true);
    expect(hook.requestPermission()).toBe(true);
    hook.start(keyboard, listener);
    current.emit(true);
    current.emit(false);

    expect(current.binding.start).toHaveBeenCalledWith(
      keyboard,
      expect.any(Function),
    );
    expect(listener.mock.calls).toEqual([[true], [false]]);
  });

  it("retains an unchanged native registration and restarts a changed one", () => {
    const current = fixture();
    const hook = createGlobalInputHook(current.binding);
    const first = vi.fn();
    const replacement = vi.fn();

    hook.start(keyboard, first);
    hook.start(keyboard, replacement);
    current.emit(true);
    expect(current.binding.start).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(replacement).toHaveBeenCalledWith(true);

    hook.start({ ...keyboard, code: "Slash" }, replacement);
    expect(current.binding.stop).toHaveBeenCalledTimes(1);
    expect(current.binding.start).toHaveBeenCalledTimes(2);
    hook.stop();
    hook.stop();
    expect(current.binding.stop).toHaveBeenCalledTimes(2);
  });

  it("does not retain a stale registration after a native restart fails", () => {
    const current = fixture();
    const hook = createGlobalInputHook(current.binding);
    hook.start(keyboard, vi.fn());
    vi.mocked(current.binding.start).mockImplementationOnce(() => {
      throw new Error("native failure");
    });

    expect(() => hook.start({ ...keyboard, code: "Slash" }, vi.fn())).toThrow(
      "native failure",
    );
    hook.start(keyboard, vi.fn());

    expect(current.binding.start).toHaveBeenCalledTimes(3);
  });
});

describe("a binding the desktop decides (Linux portal)", () => {
  it("starts a registration once and says whether it is new", () => {
    const current = fixture();
    const hook = createGlobalInputHook(current.binding);

    expect(hook.start(keyboard, vi.fn())).toBe(true);
    expect(hook.start(keyboard, vi.fn())).toBe(false);
    expect(hook.start({ ...keyboard, code: "Slash" }, vi.fn())).toBe(true);
  });

  it("reports how the desktop answered, apart from the input itself", () => {
    const current = fixture();
    const hook = createGlobalInputHook(current.binding);
    const input = vi.fn();
    const state = vi.fn();

    hook.start(keyboard, input, state);
    current.emitState("bound", "Ctrl+`");
    current.emitState("unavailable", "no_portal");
    current.emitState("unavailable", "not_bound");
    current.emitState("failed", "The desktop portal did not answer.");
    current.emit(true);
    // The desktop would not take the app's ID, and then the request failed.
    current.emitState("unregistered", "Not allowed for this app.");

    expect(state.mock.calls.at(-1)).toEqual([
      {
        state: "unavailable",
        reason: "unregistered",
        detail: "Not allowed for this app.",
      },
    ]);
    expect(state.mock.calls.slice(0, -1)).toEqual([
      [{ state: "bound", trigger: "Ctrl+`" }],
      [{ state: "unavailable", reason: "no_portal" }],
      [{ state: "unavailable", reason: "not_bound" }],
      [{ state: "failed", detail: "The desktop portal did not answer." }],
    ]);
    expect(input.mock.calls).toEqual([[true]]);
  });

  it("treats an answer it does not know as a failure", () => {
    const current = fixture();
    const hook = createGlobalInputHook(current.binding);
    const state = vi.fn();

    hook.start(keyboard, vi.fn(), state);
    current.emitState("surprise", "x");
    current.emitState("unavailable", "something_else");

    expect(state.mock.calls).toEqual([
      [{ state: "failed", detail: "surprise: x" }],
      [{ state: "failed", detail: "unavailable: something_else" }],
    ]);
  });

  it("gives a retained registration's answers to the latest listener", () => {
    const current = fixture();
    const hook = createGlobalInputHook(current.binding);
    const first = vi.fn();
    const latest = vi.fn();

    hook.start(keyboard, vi.fn(), first);
    hook.start(keyboard, vi.fn(), latest);
    current.emitState("bound", "F8");

    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledWith({ state: "bound", trigger: "F8" });
  });

  it("drops an answer that arrives after the hook stopped", () => {
    const current = fixture();
    const hook = createGlobalInputHook(current.binding);
    const state = vi.fn();

    hook.start(keyboard, vi.fn(), state);
    hook.stop();
    current.emitState("bound", "F8");

    expect(state).not.toHaveBeenCalled();
  });
});
