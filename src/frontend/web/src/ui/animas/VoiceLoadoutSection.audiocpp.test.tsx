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
import type { PyVoiceContent } from "@animama/runtime-contracts/api-types";
import { ProductRuntimeProvider } from "@animama/product-ui";

import { AUDIOCPP_VOICE_CLONE_CODEC } from "@/lib/speech/audiocpp/audiocpp-clones";
import { POCKET_VOICE_CLONE_CODEC } from "@/lib/speech/pocket/voice-clones";
import type { ContentToDelete } from "@/ui/content-delete/ContentDeleteDialog";
import type { AudiocppVoiceSection } from "./AudiocppVoiceSection";
import { AnimaVoicesEditor } from "./VoiceLoadoutSection";

type SectionProps = Parameters<typeof AudiocppVoiceSection>[0];

function clone(id: string, codec: string): PyVoiceContent {
  return {
    item_id: id,
    name: `Clone ${id}`,
    codec,
    revision_sha256: `rev-${id}`,
  } as PyVoiceContent;
}

const fixtures = vi.hoisted(() => ({
  section: null as SectionProps | null,
  deleting: null as ContentToDelete | null,
  configured: true,
  savedProvider: "audiocpp" as string | null,
  audiocpp: {
    model_id: "qwen3",
    voice: { kind: "builtin", id: "vivian" },
  } as unknown,
  boundCloneId: null as string | null,
  voices: [] as PyVoiceContent[],
  update: vi.fn<(patch: unknown) => Promise<void>>(async () => undefined),
  select: vi.fn<(change: unknown) => Promise<void>>(async () => undefined),
  toast: { success: vi.fn(), error: vi.fn() },
}));

// The section's own controls have their own tests; this checks what the
// Anima's Voice settings give it and do with its choices.
vi.mock("@/ui/animas/AudiocppVoiceSection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./AudiocppVoiceSection")>()),
  AudiocppVoiceSection: (props: SectionProps) => {
    fixtures.section = props;
    return null;
  },
}));
// The shared confirmations have their own tests: these stand-ins show what
// the editor asks and let a test answer.
vi.mock("@/ui/components/confirm-delete-dialog", () => ({
  ConfirmDeleteDialog: ({
    open,
    title,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <button type="button" onClick={onConfirm}>
          Confirm
        </button>
        <button type="button" onClick={() => onOpenChange(false)}>
          Cancel
        </button>
      </div>
    ) : null,
}));
vi.mock("@/ui/content-delete/ContentDeleteDialog", () => ({
  ContentDeleteDialog: ({ item }: { item: ContentToDelete | null }) => {
    fixtures.deleting = item;
    return null;
  },
}));
// A native stand-in for the Radix select, which happy-dom cannot open.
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
    children,
  }: {
    value: string;
    children: ReactNode;
  }) {
    return <option value={value}>{children}</option>;
  }
  function Select({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) {
    const trigger = Children.toArray(children).find(
      (child): child is ReactElement<{ "aria-label"?: string }> =>
        isValidElement(child) && child.type === SelectTrigger,
    );
    return (
      <select
        aria-label={trigger?.props["aria-label"]}
        value={value}
        onChange={(event) => onValueChange(event.currentTarget.value)}
      >
        <option value="" />
        {children}
      </select>
    );
  }
  return { Select, SelectContent, SelectItem, SelectTrigger, SelectValue };
});
vi.mock("@/query/hooks/useAnimaLoadout", () => ({
  useAnimaLoadout: () => ({
    data: {
      revision: 4,
      voice_source: fixtures.boundCloneId
        ? { catalog_item_id: fixtures.boundCloneId }
        : null,
    },
    isError: false,
  }),
}));
vi.mock("@/query/hooks/useVoiceClones", () => ({
  useVoiceClones: () => ({
    data: fixtures.voices,
    isPending: false,
    isError: false,
  }),
}));
vi.mock("@/query/mutations/useVoiceSelection", () => ({
  useVoiceSelection: () => ({ mutateAsync: fixtures.select }),
}));
vi.mock("@/query/mutations/useVoiceCloneActions", () => ({
  useVoiceCloneActions: () => ({
    saveVoiceClone: { mutateAsync: vi.fn() },
    renameVoiceClone: { mutateAsync: vi.fn() },
  }),
}));
vi.mock("@/query/hooks/useRuntimeCapabilities", () => ({
  useRuntimeCapabilities: () => ({
    data: {
      audiocpp_tts: {
        configured: fixtures.configured,
        reachable: true,
        pocket_ready: false,
      },
    },
  }),
}));
vi.mock("@/ui/settings/SettingsProvider", () => ({
  useSettings: () => ({
    animaId: "anima-1",
    effectivePreferences: {
      speech: {
        tts_enabled: true,
        tts_provider: fixtures.savedProvider ?? "audiocpp",
      },
    },
    animaPreferences: {
      speech: {
        ...(fixtures.savedProvider
          ? { tts_provider: fixtures.savedProvider }
          : {}),
        audiocpp: fixtures.audiocpp,
      },
    },
    updateAnimaPreferences: fixtures.update,
    isLoading: false,
    isUpdating: false,
  }),
}));
vi.mock("@/hooks/usePocketTtsRuntime", () => ({
  usePocketTtsRuntime: () => ({
    hasCustomVoice: false,
    isEncodingVoice: false,
  }),
}));
vi.mock("@/query/hooks/useModelDownloadsEnded", () => ({
  useModelDownloadsEnded: () => false,
}));
vi.mock("@/hooks/usePocketVoiceDownloads", () => ({
  usePocketVoiceDownloads: () => ({
    availability: () => null,
    install: vi.fn(),
    operatorManaged: false,
  }),
}));
// The Pocket section's picker and library have their own tests.
vi.mock("@/ui/animas/PocketVoicePicker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./PocketVoicePicker")>()),
  PocketVoicePicker: () => null,
}));
vi.mock("@/ui/animas/VoiceCloneLibrary", () => ({
  VoiceCloneLibrary: () => null,
}));
vi.mock("sonner", () => ({ toast: fixtures.toast }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement;

function render() {
  fixtures.section = null;
  container = document.createElement("div");
  document.body.append(container);
  act(() => {
    root = createRoot(container);
    root.render(
      <ProductRuntimeProvider
        owner={{ id: "owner" }}
        capabilities={{ chat: true }}
        transport={{
          baseUrl: "http://runtime.fixture.test",
          fetch: () => Promise.reject(new Error("No network in this test")),
        }}
      >
        <AnimaVoicesEditor />
      </ProductRuntimeProvider>,
    );
  });
}

const providerSelect = () =>
  container.querySelector<HTMLSelectElement>(
    'select[aria-label="TTS Provider"]',
  )!;
const dialog = () => container.querySelector('[role="dialog"]');
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (element) => element.textContent === name,
  )!;

beforeEach(() => {
  fixtures.configured = true;
  fixtures.savedProvider = "audiocpp";
  fixtures.audiocpp = {
    model_id: "qwen3",
    voice: { kind: "builtin", id: "vivian" },
  };
  fixtures.boundCloneId = null;
  fixtures.voices = [];
  fixtures.deleting = null;
  fixtures.update.mockClear();
  fixtures.select.mockClear();
  fixtures.toast.success.mockClear();
  fixtures.toast.error.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

describe("an Anima's audio.cpp voice", () => {
  it("is offered for an Anima only while a server is set, and its section stays to say what is missing", () => {
    render();
    const offered = () =>
      [...providerSelect().options].map((option) => option.value);
    expect(offered()).toContain("audiocpp");
    expect(fixtures.section).toMatchObject({
      choice: { model_id: "qwen3", voice: { kind: "builtin", id: "vivian" } },
      boundCloneId: null,
      disabled: false,
      serverSet: true,
    });
    act(() => root?.unmount());
    container.remove();

    fixtures.configured = false;
    render();
    expect(offered()).not.toContain("audiocpp");
    expect(fixtures.section).toMatchObject({ serverSet: false });
  });

  it("reads only a well-formed setting", () => {
    fixtures.audiocpp = { model_id: "", voice: { kind: "builtin", id: 3 } };
    render();
    expect(fixtures.section?.choice).toBeNull();
    act(() => root?.unmount());
    container.remove();
    fixtures.audiocpp = { model_id: "kokoro", voice: { kind: "other" } };
    render();
    expect(fixtures.section?.choice).toEqual({ model_id: "kokoro" });
  });

  it("replaces the whole entry where the backend reads it", async () => {
    render();
    await act(() => fixtures.section!.onSave({ model_id: "kokoro" }));
    expect(fixtures.update).toHaveBeenCalledWith({
      speech: { audiocpp: { model_id: "kokoro" } },
    });
    expect(fixtures.toast.success).toHaveBeenCalledWith(
      "audio.cpp voice saved.",
    );
  });

  it("reports a failed save so the choice is not taken as saved", async () => {
    fixtures.update.mockRejectedValueOnce(new Error("offline"));
    render();
    await act(async () => {
      await expect(
        fixtures.section!.onSave({ model_id: "kokoro" }),
      ).rejects.toThrow("offline");
    });
    expect(fixtures.toast.error).toHaveBeenCalledWith(
      "The audio.cpp voice could not be saved.",
    );
  });

  it("equips an audio.cpp clone at once when the slot holds no other kind", async () => {
    const ours = clone("ours", AUDIOCPP_VOICE_CLONE_CODEC);
    fixtures.voices = [ours];
    render();
    await act(() => fixtures.section!.onEquipClone(ours));
    expect(dialog()).toBeNull();
    expect(fixtures.select).toHaveBeenCalledWith({
      clone: ours,
      expectedRevision: 4,
    });
  });

  it("says when equipping a clone fails, and passes the failure on", async () => {
    const ours = clone("ours", AUDIOCPP_VOICE_CLONE_CODEC);
    fixtures.voices = [ours];
    fixtures.select.mockRejectedValueOnce(new Error("stale"));
    render();
    await act(async () => {
      await expect(fixtures.section!.onEquipClone(ours)).rejects.toThrow(
        "stale",
      );
    });
    expect(fixtures.toast.error).toHaveBeenCalledWith(
      "The voice could not be changed.",
    );
  });

  it("asks before an audio.cpp clone replaces an equipped Pocket clone", async () => {
    const pocket = clone("pocket", POCKET_VOICE_CLONE_CODEC);
    const ours = clone("ours", AUDIOCPP_VOICE_CLONE_CODEC);
    fixtures.boundCloneId = "pocket";
    fixtures.voices = [pocket, ours];
    render();

    // Cancelling leaves the Pocket clone equipped.
    let cancelled: Promise<void> = Promise.resolve();
    act(() => {
      cancelled = fixtures.section!.onEquipClone(ours);
    });
    expect(dialog()?.getAttribute("aria-label")).toBe("Switch to audio.cpp?");
    act(() => button("Cancel").click());
    await expect(cancelled).rejects.toThrow("cancelled");
    expect(fixtures.select).not.toHaveBeenCalled();

    // Confirming equips the audio.cpp clone.
    let confirmed: Promise<void> = Promise.resolve();
    act(() => {
      confirmed = fixtures.section!.onEquipClone(ours);
    });
    await act(async () => button("Confirm").click());
    await confirmed;
    expect(fixtures.select).toHaveBeenCalledExactlyOnceWith({
      clone: ours,
      expectedRevision: 4,
    });
    expect(dialog()).toBeNull();
  });

  it("asks before switching to Pocket removes an equipped audio.cpp clone", async () => {
    fixtures.boundCloneId = "ours";
    fixtures.voices = [clone("ours", AUDIOCPP_VOICE_CLONE_CODEC)];
    render();
    await act(async () => {
      providerSelect().value = "pocket_tts";
      providerSelect().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dialog()?.getAttribute("aria-label")).toBe("Switch to PocketTTS?");
    expect(fixtures.update).not.toHaveBeenCalled();

    await act(async () => button("Confirm").click());
    expect(fixtures.select).toHaveBeenCalledWith({
      clone: null,
      expectedRevision: 4,
    });
    expect(fixtures.update).toHaveBeenCalledWith({
      speech: { tts_provider: "pocket_tts" },
    });
    expect(fixtures.select.mock.invocationCallOrder[0]).toBeLessThan(
      fixtures.update.mock.invocationCallOrder[0]!,
    );
  });

  it("deletes an audio.cpp clone through the shared confirmation", () => {
    const ours = clone("ours", AUDIOCPP_VOICE_CLONE_CODEC);
    fixtures.voices = [ours];
    render();
    const focus = { kept: () => null, deleted: () => null };
    act(() => fixtures.section!.onDeleteClone(ours, focus));
    expect(fixtures.deleting).toEqual({
      itemId: "ours",
      kind: "voice",
      name: "Clone ours",
      revision: "rev-ours",
      focus,
    });
  });
});
