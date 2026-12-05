// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ProductRuntimeProvider } from "@animama/product-ui";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProjectionReadState } from "@/query/hooks/useProjection";
import { MoonDenPage } from "./MoonDenPage";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SNAPSHOT = {
  revision: 5,
  room_id: "den-main",
  channel_id: "den-public",
  status: "current" as const,
  source_generated_at: "2026-12-04T12:00:05.000000000Z",
  content_sha256: "d".repeat(64),
  messages: [{ sender: "Cubi", body: "Thank you for the report." }],
  report_cards: [],
};
const CURRENT: ProjectionReadState = { status: "current", snapshot: SNAPSHOT };
const HOSTILE =
  'Cubi thanked Luna <img src=x onerror="alert(1)"> [link](https://example.invalid/x)';

function sse(text: string): Response {
  const payload = {
    type: "projection-view",
    label: "# Moon Den Projection",
    text,
    source_generated_at: SNAPSHOT.source_generated_at,
    content_sha256: SNAPSHOT.content_sha256,
    revision: SNAPSHOT.revision,
  };
  return new Response(
    `event: projection-view\ndata: ${JSON.stringify(payload)}\n\n`,
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mount(fetchImpl: typeof fetch, initial: ProjectionReadState) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (state: ProjectionReadState) =>
    act(() =>
      root!.render(
        <ProductRuntimeProvider
          owner={{ id: "owner" }}
          capabilities={{ chat: true }}
          transport={{ baseUrl: "https://api.example.test", fetch: fetchImpl }}
          sessionKey="owner-session"
        >
          <MoonDenPage state={state} />
        </ProductRuntimeProvider>,
      ),
    );
  render(initial);
  return { container, render };
}

function setQuestion(container: HTMLElement, value: string) {
  const textarea = container.querySelector("textarea")!;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(container: HTMLElement) {
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("Moon Den ask panel", () => {
  it("posts only on submit and renders the answer as inert plain text", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => sse(HOSTILE));
    const { container } = mount(fetchSpy, CURRENT);
    expect(fetchSpy).not.toHaveBeenCalled();
    const button = container.querySelector<HTMLButtonElement>(
      "button[type=submit]",
    )!;
    expect(button.disabled).toBe(true);

    setQuestion(container, "What happened?");
    expect(button.disabled).toBe(false);
    expect(
      container.querySelector("textarea")!.getAttribute("aria-describedby"),
    ).toBe("moon-den-question-limit");
    await submit(container);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const answer = container.querySelector("#moon-den-answer")!.parentElement!;
    expect(answer.textContent).toContain(HOSTILE);
    expect(answer.querySelector("img, a, script")).toBeNull();
    expect(container.querySelector("p.whitespace-pre-wrap")).not.toBeNull();
  });

  it("clears the old answer on a changed revision without asking again", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => sse("Old answer text."));
    const { container, render } = mount(fetchSpy, CURRENT);
    setQuestion(container, "What happened?");
    await submit(container);
    expect(container.textContent).toContain("Old answer text.");

    render({
      status: "current",
      snapshot: { ...SNAPSHOT, revision: 6, content_sha256: "e".repeat(64) },
    });
    expect(container.textContent).not.toContain("Old answer text.");
    expect(container.querySelector("[role=alert]")?.textContent).toContain(
      "Moon Den changed",
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("removes the composer and answer when the snapshot becomes unavailable", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => sse("Old answer text."));
    const { container, render } = mount(fetchSpy, CURRENT);
    setQuestion(container, "What happened?");
    await submit(container);
    render({ status: "unavailable" });
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent).not.toContain("Old answer text.");
  });

  it("shows the owner-required wording on a cookie refusal", async () => {
    const fetchSpy = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 403 }),
    );
    const { container } = mount(fetchSpy, CURRENT);
    setQuestion(container, "What happened?");
    await submit(container);
    expect(container.querySelector("[role=alert]")?.textContent).toContain(
      "Owner access is required",
    );
  });
});
