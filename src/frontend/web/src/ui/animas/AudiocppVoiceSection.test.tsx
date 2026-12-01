// @vitest-environment happy-dom
import {
  act,
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PyAudiocppModel,
  PyVoiceContent,
} from "@animama/runtime-contracts/api-types";

import { AudiocppVoiceSection } from "./AudiocppVoiceSection";

const fixtures = vi.hoisted(() => ({
  models: [] as PyAudiocppModel[],
  voices: [] as string[],
  voicesError: null as unknown,
  modelsAsked: [] as boolean[],
  clones: [] as PyVoiceContent[],
  saveClone: vi.fn<(prepared: unknown) => Promise<void>>(async () => undefined),
  prepare: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/query/hooks/useAudiocpp", () => ({
  // Like TanStack Query, a disabled query keeps the data it already has.
  useAudiocppModels: (enabled: boolean) => {
    fixtures.modelsAsked.push(enabled);
    return {
      data: { models: fixtures.models, pocket_models: [] },
      isError: false,
    };
  },
  useAudiocppVoices: (modelId: string | null) =>
    fixtures.voicesError
      ? {
          data: undefined,
          isPending: false,
          isError: true,
          error: fixtures.voicesError,
        }
      : {
          data: modelId
            ? { model_id: modelId, voices: fixtures.voices }
            : undefined,
          isPending: false,
          isError: false,
        },
}));
vi.mock("@/query/hooks/useVoiceClones", () => ({
  useVoiceClones: () => ({
    data: fixtures.clones,
    isPending: false,
    isError: false,
  }),
}));
vi.mock("@/query/mutations/useVoiceCloneActions", () => ({
  useVoiceCloneActions: () => ({
    saveVoiceClone: { mutateAsync: fixtures.saveClone },
  }),
}));
// A native stand-in for the Radix select, which happy-dom cannot open: one
// <select> per Select, named by its trigger's label, with its items as options.
vi.mock("@/ui/components/select", () => {
  function SelectTrigger() {
    return null;
  }
  function SelectValue() {
    return null;
  }
  function SelectContent({ children }: { children: ReactNode }) {
    return <>{children}</>;
  }
  function SelectItem({
    value,
    disabled,
    children,
  }: {
    value: string;
    disabled?: boolean;
    children: ReactNode;
  }) {
    return (
      <option value={value} disabled={disabled}>
        {children}
      </option>
    );
  }
  function Select({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
    children: ReactNode;
  }) {
    const trigger = Children.toArray(children).find(
      (child): child is ReactElement<{ "aria-label"?: string; id?: string }> =>
        isValidElement(child) && child.type === SelectTrigger,
    );
    return (
      <select
        id={trigger?.props.id}
        aria-label={trigger?.props["aria-label"]}
        value={value}
        disabled={disabled}
        onChange={(event) => onValueChange(event.currentTarget.value)}
      >
        <option value="" />
        {children}
      </select>
    );
  }
  return { Select, SelectContent, SelectItem, SelectTrigger, SelectValue };
});
// The browser's Web Audio decode is covered by the clone module's own tests.
vi.mock("@/lib/speech/audiocpp/audiocpp-clones", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/speech/audiocpp/audiocpp-clones")
  >()),
  prepareAudiocppClone: fixtures.prepare,
}));
vi.mock("sonner", () => ({ toast: fixtures.toast }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function model(patch: Partial<PyAudiocppModel>): PyAudiocppModel {
  return {
    id: "kokoro",
    family: "kokoro_tts",
    display_name: "Kokoro",
    streaming: true,
    clone: false,
    reference_text: "unused",
    languages: ["en-us"],
    ...patch,
  };
}

function clone(id: string, transcript: boolean): PyVoiceContent {
  return {
    item_id: id,
    name: `Voice ${id}`,
    codec: "audiocpp-reference-v1",
    files: [
      { role: "engine_reference" },
      ...(transcript ? [{ role: "reference_transcript" }] : []),
    ],
  } as unknown as PyVoiceContent;
}

let root: Root | null = null;
let container: HTMLDivElement;
const onSave = vi.fn(async () => undefined);
const onEquipClone = vi.fn(async () => undefined);
const onDeleteClone = vi.fn();

function render(
  choice: Parameters<typeof AudiocppVoiceSection>[0]["choice"],
  boundCloneId: string | null = null,
  serverSet = true,
) {
  container = document.createElement("div");
  document.body.append(container);
  act(() => {
    root = createRoot(container);
    root.render(
      <AudiocppVoiceSection
        choice={choice}
        boundCloneId={boundCloneId}
        serverSet={serverSet}
        disabled={false}
        onSave={onSave}
        onEquipClone={onEquipClone}
        onDeleteClone={onDeleteClone}
      />,
    );
  });
}

const select = (label: string) =>
  container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
const options = (label: string) =>
  [...(select(label)?.options ?? [])]
    .filter((option) => option.value)
    .map((option) => [option.value, option.text, option.disabled]);

async function choose(label: string, value: string) {
  await act(async () => {
    const field = select(label)!;
    field.value = value;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => {
  fixtures.models = [
    model({}),
    model({
      id: "qwen3",
      family: "qwen3_tts",
      display_name: "Qwen3-TTS",
      variant: "1.7B Base",
      clone: true,
      reference_text: "required",
      languages: ["zh", "ja"],
    }),
    model({
      id: "ming",
      family: "ming3_tts",
      display_name: "Ming 3.0 TTS 0.5B",
      variant: "0.5B",
      clone: true,
      reference_text: "optional",
    }),
  ];
  fixtures.voices = ["af_heart", "am_adam"];
  fixtures.clones = [clone("with-text", true), clone("no-text", false)];
  fixtures.voicesError = null;
  fixtures.modelsAsked = [];
  onSave.mockClear();
  onEquipClone.mockClear();
  onDeleteClone.mockClear();
  fixtures.saveClone.mockReset();
  fixtures.saveClone.mockImplementation(async () => undefined);
  fixtures.prepare.mockReset();
  fixtures.prepare.mockImplementation(async () => ({ prepared: "clone" }));
  fixtures.toast.success.mockClear();
  fixtures.toast.error.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

describe("an Anima's audio.cpp voice choices", () => {
  it("lists the server's models, and a model's own voice and built-in voices", () => {
    render({ model_id: "kokoro", voice: { kind: "builtin", id: "af_heart" } });
    expect(options("Model")).toEqual([
      ["kokoro", "Kokoro", false],
      ["qwen3", "Qwen3-TTS 1.7B Base", false],
      ["ming", "Ming 3.0 TTS 0.5B", false],
    ]);
    expect(select("Voice")!.value).toBe("builtin:af_heart");
    // Kokoro cannot clone: no clones, and no clone form.
    expect(options("Voice")).toEqual([
      ["model", "The model's own voice", false],
      ["builtin:af_heart", "af_heart", false],
      ["builtin:am_adam", "am_adam", false],
    ]);
    expect(container.textContent).not.toContain("New audio.cpp clone");
  });

  it("saves a built-in voice or the model's own", async () => {
    render({ model_id: "kokoro" });
    await choose("Voice", "builtin:am_adam");
    expect(onSave).toHaveBeenLastCalledWith({
      model_id: "kokoro",
      voice: { kind: "builtin", id: "am_adam" },
    });
    await choose("Voice", "model");
    expect(onSave).toHaveBeenLastCalledWith({ model_id: "kokoro" });
  });

  it("offers clones to a cloning model, and only those with a transcript when it needs one", () => {
    render({ model_id: "qwen3" });
    expect(options("Voice").slice(-2)).toEqual([
      ["clone:with-text", "Clone: Voice with-text", false],
      ["clone:no-text", "Clone: Voice no-text (needs a transcript)", true],
    ]);
  });

  it("equips a clone before saving it as the voice", async () => {
    render({ model_id: "ming" });
    await choose("Voice", "clone:no-text");
    expect(onEquipClone).toHaveBeenCalledWith(fixtures.clones[1]);
    expect(onSave).toHaveBeenLastCalledWith({
      model_id: "ming",
      voice: { kind: "clone" },
    });
    expect(onEquipClone.mock.invocationCallOrder[0]).toBeLessThan(
      onSave.mock.invocationCallOrder[0]!,
    );
  });

  it("drops a clone without a transcript on a switch to a model that needs one", async () => {
    render({ model_id: "ming", voice: { kind: "clone" } }, "no-text");
    await choose("Model", "qwen3");
    expect(onSave).toHaveBeenLastCalledWith({ model_id: "qwen3" });
  });

  it("lists the owner's clones for deletion, whatever model is chosen", async () => {
    render({ model_id: "kokoro" });
    const remove = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete Voice no-text"]',
    );
    expect(remove).not.toBeNull();
    await act(async () => remove!.click());
    expect(onDeleteClone).toHaveBeenCalledWith(
      fixtures.clones[1],
      expect.objectContaining({
        kept: expect.any(Function),
        deleted: expect.any(Function),
      }),
    );
    const focus = onDeleteClone.mock.calls[0]![1] as {
      kept: () => HTMLElement | null;
    };
    // Cancelling returns focus to the button that asked.
    expect(focus.kept()).toBe(remove);
  });

  it("says no server is set without asking for its models", () => {
    render({ model_id: "kokoro" }, null, false);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "No audio.cpp server is set. Add one in App Settings → Voice.",
    );
    expect(fixtures.modelsAsked.every((enabled) => !enabled)).toBe(true);
    // A forgotten server's cached models are not offered.
    expect(select("Model")!.disabled).toBe(true);
    expect([...select("Model")!.options].map((option) => option.value)).toEqual(
      [""],
    );
  });

  it("returns focus after a delete to the clone list, else an enabled model picker, else the section", async () => {
    fixtures.clones = [clone("only", true)];
    render({ model_id: "kokoro" }, null, false);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Delete Voice only"]',
        )!
        .click(),
    );
    const focus = onDeleteClone.mock.calls[0]![1] as {
      deleted: () => HTMLElement | null;
    };
    expect(focus.deleted()?.id).toBe("anima-audiocpp-clones");

    // The last clone is gone and, with no server set, the model picker is disabled.
    act(() => root?.unmount());
    container.remove();
    fixtures.clones = [];
    render({ model_id: "kokoro" }, null, false);
    expect(focus.deleted()?.id).toBe("anima-audiocpp-section");

    act(() => root?.unmount());
    container.remove();
    render({ model_id: "kokoro" });
    expect(focus.deleted()?.id).toBe("anima-audiocpp-model");
  });

  it("says why the voice list could not be read", () => {
    fixtures.voicesError = Object.assign(new Error("gone"), {
      detail: { code: "audiocpp_server_unreachable" },
    });
    render({ model_id: "kokoro" });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("keeps a clone across a switch to another cloning model, and drops the voice otherwise", async () => {
    render({ model_id: "ming", voice: { kind: "clone" } }, "with-text");
    expect(select("Voice")!.value).toBe("clone:with-text");
    await choose("Model", "qwen3");
    expect(onSave).toHaveBeenLastCalledWith({
      model_id: "qwen3",
      voice: { kind: "clone" },
    });
    await choose("Model", "kokoro");
    expect(onSave).toHaveBeenLastCalledWith({ model_id: "kokoro" });
    expect(onEquipClone).not.toHaveBeenCalled();
  });

  it("says when the saved model is gone or may not speak the UI language", () => {
    render({ model_id: "removed" });
    expect(container.textContent).toContain(
      "The server no longer has removed. Choose another model.",
    );
    act(() => root?.unmount());
    container.remove();
    render({ model_id: "qwen3" });
    expect(container.textContent).toContain(
      "Qwen3-TTS 1.7B Base does not list English, so it may not speak it well.",
    );
  });

  it("asks for a transcript before saving a clone for a model that needs one", () => {
    render({ model_id: "qwen3" });
    expect(container.textContent).toContain(
      "What the recording says (this model needs it)",
    );
    const save = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save clone",
    );
    expect(save?.disabled).toBe(true);
  });

  it("saves a prepared clone from the recording, name and transcript, then clears the form", async () => {
    render({ model_id: "ming" });
    const name = container.querySelector<HTMLInputElement>(
      'input[aria-label="Clone name"]',
    )!;
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    await act(async () => {
      setValue.call(name, "Narrator");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const recording = new File(["bytes"], "take.wav", { type: "audio/wav" });
    const input =
      container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(input, "files", {
        value: [recording],
        configurable: true,
      });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("take.wav");
    const save = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save clone",
    )!;
    await act(async () => save.click());

    expect(fixtures.prepare).toHaveBeenCalledWith({
      name: "Narrator",
      file: recording,
      transcript: "",
    });
    expect(fixtures.saveClone).toHaveBeenCalledWith({ prepared: "clone" });
    expect(fixtures.toast.success).toHaveBeenCalledWith(
      "Clone saved. Choose it as the voice.",
    );
    expect(name.value).toBe("");
    expect(container.textContent).not.toContain("take.wav");
  });

  it("shows why a clone could not be saved and keeps the form", async () => {
    fixtures.saveClone.mockRejectedValueOnce(new Error("offline"));
    render({ model_id: "ming" });
    const recording = new File(["bytes"], "take.wav", { type: "audio/wav" });
    const input =
      container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(input, "files", {
        value: [recording],
        configurable: true,
      });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const save = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save clone",
    )!;
    await act(async () => save.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(container.textContent).toContain("take.wav");
    expect(fixtures.toast.success).not.toHaveBeenCalled();
  });
});
