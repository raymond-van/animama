// @vitest-environment happy-dom
import {
  act,
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PyAudiocppModels,
  PyAudiocppStatus,
} from "@animama/runtime-contracts/api-types";

import { AudiocppServerSettings } from "./AudiocppServerSettings";

const KEY = "ANIMAMA_CONNECTION_AUDIOCPP_API_KEY";
const ORIGIN = "ANIMAMA_CONNECTION_AUDIOCPP_ORIGIN";

const fixture = vi.hoisted(() => ({
  desktop: true,
  /** The desktop's audio.cpp server bridge (D23), on the main window only. */
  server: null as null | Record<string, unknown>,
  offered: true,
  status: null as unknown as PyAudiocppStatus,
  models: { models: [], pocket_models: [] } as PyAudiocppModels,
  getStatus: vi.fn(),
  listModels: vi.fn(),
  update: vi.fn(),
  clear: vi.fn(),
  apply: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("@animama/runtime-contracts/sdk", () => ({
  getAudiocppStatusV1AudiocppGet: fixture.getStatus,
  listAudiocppModelsV1AudiocppModelsGet: fixture.listModels,
  updateAudiocppServerV1AudiocppServerPut: fixture.update,
  clearAudiocppServerV1AudiocppServerDelete: fixture.clear,
}));
vi.mock("@animama/product-ui", () => ({
  useProductApiClient: () => ({ admitted: "composition client" }),
}));
vi.mock("@/app/runtime/RuntimeOwnerContext", () => ({
  useRuntimeCacheKey: () => "owner",
}));
vi.mock("@/query/hooks/useRuntimeCapabilities", () => ({
  useRuntimeCapabilities: () => ({
    data: fixture.offered
      ? {
          audiocpp_tts: {
            configured: fixture.status.configured,
            reachable: fixture.status.reachable ?? false,
            pocket_ready: false,
          },
        }
      : {},
  }),
}));
vi.mock("@/platform/RuntimePlatformProvider", () => ({
  useRuntimePlatform: () =>
    fixture.desktop
      ? {
          kind: "desktop",
          isDesktop: true,
          desktopBridge: {
            credentials: { list: async () => [], apply: fixture.apply },
            ...(fixture.server
              ? { windowRole: "main", audiocppServer: fixture.server }
              : {}),
          },
        }
      : { kind: "web", isDesktop: false },
}));
vi.mock("@/ui/settings/DesktopCredentialsPanel", () => ({
  useDesktopCredentialsAvailable: () => fixture.desktop,
}));
vi.mock("sonner", () => ({ toast: fixture.toast }));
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

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** A saved server on this computer that answers and has no token. */
function savedStatus(patch: Partial<PyAudiocppStatus> = {}): PyAudiocppStatus {
  return {
    configured: true,
    base_url: "http://127.0.0.1:8080",
    reachable: true,
    version: "0.9.6",
    reason: null,
    token: "not_set",
    pocket_model_id: null,
    managed_credential_env: KEY,
    origin_credential_env: ORIGIN,
    ...patch,
  };
}

let root: Root | null = null;
let container: HTMLDivElement;
let client: QueryClient;

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <AudiocppServerSettings disabled={false} />
      </QueryClientProvider>,
    );
  });
  // The status loads first; the model list waits for it.
  await settle();
  await settle();
}

const text = () => container.textContent ?? "";

function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === name,
  );
  if (!found) throw new Error(`No button named ${name}`);
  return found;
}

function typeInto(field: HTMLInputElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setValue.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
  });
  await settle();
}

const addressField = () =>
  container.querySelector<HTMLInputElement>('input[inputmode="url"]')!;
const tokenField = () =>
  container.querySelector<HTMLInputElement>('input[type="password"]');

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fixture.desktop = true;
  fixture.server = null;
  fixture.offered = true;
  fixture.status = savedStatus();
  fixture.models = { models: [], pocket_models: [] };
  for (const mock of [
    fixture.getStatus,
    fixture.listModels,
    fixture.update,
    fixture.clear,
    fixture.apply,
    fixture.toast.error,
    fixture.toast.success,
  ])
    mock.mockReset();
  fixture.getStatus.mockImplementation(async () => ({ data: fixture.status }));
  fixture.listModels.mockImplementation(async () => ({ data: fixture.models }));
  fixture.update.mockImplementation(async ({ body }) => {
    fixture.status = savedStatus({
      base_url: body.base_url,
      pocket_model_id: body.pocket_model_id ?? null,
    });
    return { data: fixture.status };
  });
  fixture.clear.mockImplementation(async () => {
    fixture.status = savedStatus({
      configured: false,
      base_url: null,
      reachable: false,
      version: null,
      reason: "audiocpp_server_not_set",
    });
    return { data: undefined };
  });
  fixture.apply.mockImplementation(
    async (changes: Array<{ connection: string; value?: string }>) =>
      changes
        .filter((change) => change.value !== undefined)
        .map((change) => ({
          connection: change.connection,
          configured: true,
          updatedAt: "2026-11-28T00:00:00Z",
          restartRequired: false,
        })),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

describe("App Settings → Voice → audio.cpp", () => {
  it("shows a server that answers and its models, warning while no token applies", async () => {
    fixture.models = {
      models: [
        {
          id: "qwen3",
          family: "qwen3_tts",
          display_name: "Qwen3-TTS",
          variant: "1.7B CustomVoice",
          streaming: true,
          confirmed_style: true,
          languages: ["en", "ja"],
          licence: { name: "Apache-2.0", commercial: "yes" },
        },
      ],
      pocket_models: [],
    };
    await render();

    expect(text()).toContain("Connected to audio.cpp 0.9.6.");
    expect(text()).toContain("No token is saved.");
    expect(text()).toContain("Qwen3-TTS 1.7B CustomVoice");
    expect(text()).toContain(
      "Languages: en, ja · streams · follows the reply's tone · Apache-2.0: commercial use allowed",
    );
    expect(
      container.querySelector(
        'a[href$="local-models.md#run-an-audiocpp-server"]',
      ),
    ).not.toBeNull();
  });

  it("formats each model's memory and says which may not speak the UI language", async () => {
    fixture.models = {
      models: [
        {
          id: "breeze",
          family: "breeze_tts",
          display_name: "BreezeTTS 2",
          variant: "BreezeTTS 2",
          streaming: true,
          languages: ["zh", "zh-TW"],
          measured_memory_gb: 1.234,
        },
        {
          id: "kokoro",
          family: "kokoro_tts",
          display_name: "Kokoro 82M",
          streaming: true,
          languages: ["en-us"],
        },
      ],
      pocket_models: [],
    };
    await render();
    expect(text()).toContain("about 1.23 GB of memory on an M5 Mac");
    expect(text()).toContain(
      "BreezeTTS 2 does not list English, so it may not speak it well.",
    );
    expect(text()).not.toContain("Kokoro 82M does not list");
  });

  it("words a refused token instead of calling the server open", async () => {
    fixture.status = savedStatus({ reason: "audiocpp_unauthorized" });
    await render();
    expect(text()).toContain(
      "The audio.cpp server requires a token that matches its own. Check it in App Settings → Voice.",
    );
    expect(fixture.listModels).not.toHaveBeenCalled();
  });

  it("saves the address, then the token for that address's origin only", async () => {
    fixture.status = savedStatus({
      configured: false,
      base_url: null,
      reachable: false,
      version: null,
      reason: "audiocpp_server_not_set",
    });
    await render();
    typeInto(addressField(), " http://localhost:8081/ ");
    typeInto(tokenField()!, " fixture-token ");
    await click(button("Save"));

    expect(fixture.update).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { base_url: "http://localhost:8081/", pocket_model_id: null },
      }),
    );
    expect(fixture.apply).toHaveBeenCalledExactlyOnceWith([
      {
        connection: KEY,
        value: "fixture-token",
        origin: "http://localhost:8081",
      },
    ]);
    expect(fixture.toast.success).toHaveBeenCalledWith(
      "audio.cpp server saved.",
    );
    // The token is never shown again.
    expect(tokenField()!.value).toBe("");
  });

  it("puts the runner first and the address form under a self-run section", async () => {
    const running = {
      available: true,
      state: "running",
      port: 8091,
      code: null,
      program: { source: "homebrew", folder: "/opt/homebrew/bin" },
      models: "models",
      autostart: true,
      defaultBackend: "metal",
      backend: "metal",
      tokenRequired: false,
    };
    fixture.server = {
      status: vi.fn(async () => running),
      scan: vi.fn(async () => null),
      onStatus: vi.fn(() => () => undefined),
    };
    await render();
    await settle();

    expect(text()).toContain("Running on port 8091 while Animama is open.");
    expect(container.querySelector("details > summary")?.textContent).toBe(
      "Use a server I run myself",
    );
    // Saving the started server's address is the app shell's job, not this panel's.
    expect(fixture.update).not.toHaveBeenCalled();
  });

  it("forgets the server and the token saved for it", async () => {
    fixture.status = savedStatus({ token: "configured" });
    await render();
    await click(button("Forget server"));

    expect(fixture.clear).toHaveBeenCalledOnce();
    expect(fixture.apply).toHaveBeenCalledExactlyOnceWith([
      { connection: KEY },
    ]);
    expect(fixture.toast.success).toHaveBeenCalledWith(
      "audio.cpp server forgotten.",
    );
  });

  it("names the backend's variables on self-hosted web, with no token field", async () => {
    fixture.desktop = false;
    await render();
    expect(tokenField()).toBeNull();
    expect(text()).toContain(
      `No token is set. To use one, set ${KEY} and ${ORIGIN} for the backend.`,
    );
    await click(button("Save"));
    expect(fixture.apply).not.toHaveBeenCalled();
  });

  describe("PocketTTS through the server", () => {
    const pocket = (id: string) => ({
      id,
      family: "pocket_tts",
      display_name: "PocketTTS",
      variant: id === "pocket" ? null : "small",
      streaming: true,
    });

    it("lists the server's only Pocket model with the others, with no choice to make", async () => {
      fixture.models = { models: [], pocket_models: [pocket("pocket")] };
      await render();

      expect(text()).toContain("Models on this server");
      expect(text()).toContain("PocketTTS pocket");
      expect(container.querySelector("#audiocpp-pocket-model")).toBeNull();
    });

    it("asks which of several models to use, and saves the choice with the address", async () => {
      fixture.status = savedStatus({
        pocket_reason: "audiocpp_pocket_model_not_chosen",
      });
      fixture.models = {
        models: [],
        pocket_models: [pocket("pocket"), pocket("pocket-small")],
      };
      await render();
      expect(text()).toContain(
        "This audio.cpp server has more than one PocketTTS model.",
      );

      const select = container.querySelector<HTMLSelectElement>(
        "#audiocpp-pocket-model",
      )!;
      await act(async () => {
        select.value = "pocket-small";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await settle();

      expect(fixture.update).toHaveBeenCalledWith(
        expect.objectContaining({
          body: {
            base_url: "http://127.0.0.1:8080",
            pocket_model_id: "pocket-small",
          },
        }),
      );
      expect(fixture.toast.success).toHaveBeenCalledWith(
        "PocketTTS model saved.",
      );
    });

    it("says nothing about Pocket on a server without a Pocket model", async () => {
      fixture.status = savedStatus({
        pocket_reason: "audiocpp_no_pocket_model",
      });
      fixture.models = { models: [], pocket_models: [] };
      await render();

      expect(text()).not.toContain("PocketTTS");
    });
  });

  it("shows nothing where the composition offers no audio.cpp voice", async () => {
    fixture.offered = false;
    await render();
    expect(text()).toBe("");
    expect(fixture.getStatus).not.toHaveBeenCalled();
  });
});
