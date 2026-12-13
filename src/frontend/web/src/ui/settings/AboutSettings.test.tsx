// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { AboutVersionSetting, CopyDiagnosticsSetting } from "./AboutSettings";

const platform = vi.hoisted(() => ({
  current: { kind: "desktop", isDesktop: true, os: "linux" } as {
    kind: string;
    isDesktop: boolean;
    os?: string;
  },
}));
vi.mock("@/platform/RuntimePlatformProvider", () => ({
  useRuntimePlatform: () => platform.current,
}));
vi.mock("@/hooks/useDesktopFeaturePacks", () => ({
  useDesktopFeaturePacks: () => ({ packs: [], statuses: [], busy: false }),
}));

const plan = vi.hoisted(() => ({
  available: true,
  get: vi.fn(),
  copied: [] as string[],
}));
vi.mock("@/query/hooks/useRuntimeCapabilities", () => ({
  useRuntimeCapabilities: () => ({ data: { chatgpt_plan: plan.available } }),
}));
vi.mock("@animama/runtime-contracts/sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@animama/runtime-contracts/sdk")>()),
  getChatgptPlanV1ChatgptPlanGet: plan.get,
}));
vi.mock("@animama/product-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@animama/product-ui")>()),
  useProductApiClient: () => ({ admitted: "composition client" }),
}));
vi.mock("@/lib/diagnostics/copy-text", () => ({
  copyText: async (text: string) => {
    plan.copied.push(text);
    return true;
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const REBUILD = "updated by pulling the source and rebuilding";

describe("About version", () => {
  it("says a Linux desktop build is updated by rebuilding from source", () => {
    platform.current = { kind: "desktop", isDesktop: true, os: "linux" };
    const html = renderToStaticMarkup(<AboutVersionSetting />);
    expect(html).toContain("Linux");
    expect(html).toContain(REBUILD);
  });

  it("says nothing of the kind on macOS, Windows or the web", () => {
    for (const current of [
      { kind: "desktop", isDesktop: true, os: "darwin" },
      { kind: "desktop", isDesktop: true, os: "win32" },
      { kind: "web", isDesktop: false },
    ]) {
      platform.current = current;
      expect(renderToStaticMarkup(<AboutVersionSetting />)).not.toContain(
        REBUILD,
      );
    }
  });
});

/** Render the setting, press Copy summary and return what was copied. */
async function copySummary(): Promise<string> {
  plan.copied = [];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<CopyDiagnosticsSetting />));
  await act(async () => {
    container.querySelector("button")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  act(() => root.unmount());
  container.remove();
  expect(plan.copied).toHaveLength(1);
  return plan.copied[0];
}

describe("Copy diagnostics", () => {
  it("includes the ChatGPT plan's last sign-in failure, never the account", async () => {
    platform.current = { kind: "web", isDesktop: false };
    plan.available = true;
    plan.get.mockResolvedValue({
      data: {
        state: "signed_out",
        email: "person@example.test",
        plan_use_granted: false,
        failure: "sign_in_refused",
      },
    });

    const summary = await copySummary();

    expect(summary).toContain(
      "ChatGPT plan: signed_out, plan use no, last sign-in failure sign_in_refused",
    );
    expect(summary).not.toContain("person@example.test");
    expect(plan.get).toHaveBeenCalledWith(
      expect.objectContaining({
        client: { admitted: "composition client" },
      }),
    );
  });

  it("still copies the rest when the plan status cannot be read", async () => {
    platform.current = { kind: "web", isDesktop: false };
    plan.available = true;
    plan.get.mockClear();
    plan.get.mockRejectedValue(new Error("offline"));

    const summary = await copySummary();

    expect(plan.get).toHaveBeenCalledTimes(1);
    expect(summary).toContain("Animama diagnostics");
    expect(summary).not.toContain("ChatGPT plan");
  });

  it("leaves the plan out where the runtime does not offer it", async () => {
    platform.current = { kind: "web", isDesktop: false };
    plan.available = false;
    plan.get.mockClear();

    const summary = await copySummary();

    expect(plan.get).not.toHaveBeenCalled();
    expect(summary).not.toContain("ChatGPT plan");
  });
});
