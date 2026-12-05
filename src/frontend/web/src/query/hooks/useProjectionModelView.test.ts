// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ProductRuntimeProvider } from "@animama/product-ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectionReadState } from "./useProjection";
import {
  useProjectionModelView,
  type ProjectionModelViewController,
} from "./useProjectionModelView";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SNAPSHOT = {
  revision: 7,
  room_id: "den-main",
  channel_id: "den-public",
  status: "current" as const,
  source_generated_at: "2026-12-04T12:00:07.123456789Z",
  content_sha256: "a".repeat(64),
  messages: [{ sender: "Moony", body: "Synthetic den message" }],
  report_cards: [],
};
const CURRENT: ProjectionReadState = { status: "current", snapshot: SNAPSHOT };
const ANSWER =
  "Moony sees Cubi as big sis in this snapshot.\nSecond line stays literal.";

function viewEvent(overrides: Record<string, unknown> = {}): string {
  const payload = {
    type: "projection-view",
    label: "# Moon Den Projection",
    text: ANSWER,
    source_generated_at: SNAPSHOT.source_generated_at,
    content_sha256: SNAPSHOT.content_sha256,
    revision: SNAPSHOT.revision,
    ...overrides,
  };
  return `event: projection-view\ndata: ${JSON.stringify(payload)}\n\n`;
}

function streamResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

type Harness = {
  root: Root;
  latest: { current: ProjectionModelViewController | null };
  render: (state: ProjectionReadState | undefined) => void;
  requests: Request[];
};

let harnesses: Harness[];

beforeEach(() => {
  harnesses = [];
});

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    act(() => harness.root.unmount());
  }
  vi.restoreAllMocks();
});

function mount(
  transportFetch: typeof fetch,
  initialState: ProjectionReadState | undefined = CURRENT,
): Harness {
  const latest: Harness["latest"] = { current: null };
  const requests: Request[] = [];
  const recordingFetch: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    return transportFetch(input, init);
  };
  const transport = {
    baseUrl: "https://api.example.test",
    fetch: recordingFetch,
  };
  function Probe({ state }: { state: ProjectionReadState | undefined }) {
    latest.current = useProjectionModelView(state);
    return null;
  }
  function tree(state: ProjectionReadState | undefined) {
    return createElement(ProductRuntimeProvider, {
      owner: { id: "owner" },
      capabilities: { chat: true },
      transport,
      sessionKey: "owner-session",
      children: createElement(Probe, { state }),
    });
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (state: ProjectionReadState | undefined) =>
    act(() => root.render(tree(state)));
  act(() => root.render(tree(initialState)));
  const harness = { root, latest, render, requests };
  harnesses.push(harness);
  return harness;
}

async function setQuestion(harness: Harness, question: string) {
  await act(async () => harness.latest.current!.setQuestion(question));
}

async function ask(harness: Harness) {
  let result = false;
  await act(async () => {
    result = await harness.latest.current!.ask();
  });
  return result;
}

describe("Moon Den model-view questions", () => {
  it("does nothing until a deliberate non-empty ask", async () => {
    const harness = mount(async () => streamResponse(viewEvent()));
    expect(harness.requests).toHaveLength(0);
    expect(harness.latest.current?.isPending).toBe(false);

    expect(await ask(harness)).toBe(false);
    harness.render(CURRENT);
    expect(harness.requests).toHaveLength(0);
  });

  it("posts the exact cookie-authenticated JSON request and accepts only the matching final view", async () => {
    const harness = mount(async () => streamResponse(viewEvent()));
    await setQuestion(harness, "What happened between us in this snapshot?");
    expect(await ask(harness)).toBe(true);

    expect(harness.requests).toHaveLength(1);
    const request = harness.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toBe(
      "https://api.example.test/v1/peers/moony/projection/turn:sse",
    );
    expect(request.credentials).toBe("include");
    expect(request.headers.get("authorization")).toBeNull();
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(request.headers.get("accept")).toBe("text/event-stream");
    expect(request.headers.get("x-animama-csrf")).toBe("1");
    expect(await request.json()).toEqual({
      text: "What happened between us in this snapshot?",
      expectedRevision: 7,
    });
    expect(harness.latest.current?.answer).toEqual({
      text: ANSWER,
      sourceGeneratedAt: SNAPSHOT.source_generated_at,
    });
    expect(harness.latest.current?.error).toBeNull();
  });

  it("rejects oversized Unicode questions locally before fetch", async () => {
    const harness = mount(async () => streamResponse(viewEvent()));
    await setQuestion(harness, "🌙".repeat(3_000));
    expect(await ask(harness)).toBe(false);
    expect(harness.requests).toHaveLength(0);
    expect(harness.latest.current?.error).toBe("too-large");
    expect(harness.latest.current?.answer).toBeNull();
  });

  it("allows only one active ask and Stop reading aborts its own request", async () => {
    let rejectTransport: ((reason: DOMException) => void) | undefined;
    const harness = mount(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          rejectTransport = reject;
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("cancelled", "AbortError")),
          );
        }),
    );
    await setQuestion(harness, "What happened?");
    let firstAsk!: Promise<boolean>;
    act(() => {
      firstAsk = harness.latest.current!.ask();
    });
    expect(harness.latest.current?.isPending).toBe(true);
    expect(await ask(harness)).toBe(false);
    await act(async () => harness.latest.current!.stop());
    await vi.waitFor(() => expect(rejectTransport).toBeDefined());
    await act(async () => {
      await firstAsk;
    });
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]!.signal.aborted).toBe(true);
    expect(harness.latest.current?.isPending).toBe(false);
    expect(harness.latest.current?.answer).toBeNull();
  });

  it("aborts on a changed snapshot, surfaces the safe changed message, and retains no stale answer", async () => {
    let rejectTransport: ((reason: DOMException) => void) | undefined;
    const harness = mount(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          rejectTransport = reject;
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("cancelled", "AbortError")),
          );
        }),
    );
    await setQuestion(harness, "What happened?");
    let activeAsk: Promise<boolean>;
    await act(async () => {
      activeAsk = harness.latest.current!.ask();
    });
    await vi.waitFor(() => expect(rejectTransport).toBeDefined());
    harness.render({
      status: "current",
      snapshot: { ...SNAPSHOT, revision: 8, content_sha256: "b".repeat(64) },
    });
    await act(async () => {
      await activeAsk!;
    });
    expect(harness.requests[0]!.signal.aborted).toBe(true);
    expect(harness.latest.current?.error).toBe("snapshot-changed");
    expect(harness.latest.current?.answer).toBeNull();
  });

  it("clears an already completed answer when a new snapshot arrives", async () => {
    const harness = mount(async () => streamResponse(viewEvent()));
    await setQuestion(harness, "What happened?");
    expect(await ask(harness)).toBe(true);
    expect(harness.latest.current?.answer?.text).toBe(ANSWER);

    harness.render({
      status: "current",
      snapshot: { ...SNAPSHOT, revision: 8, content_sha256: "b".repeat(64) },
    });
    expect(harness.latest.current?.answer).toBeNull();
    expect(harness.latest.current?.error).toBe("snapshot-changed");
  });

  it("bounds raw SSE bytes and cancels an oversized stream without exposing it", async () => {
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${"x".repeat(25 * 1024)}`),
        );
      },
      cancel() {
        cancellations += 1;
      },
    });
    const harness = mount(async () =>
      streamResponse(body as unknown as string),
    );
    await setQuestion(harness, "What happened?");
    expect(await ask(harness)).toBe(false);
    expect(harness.latest.current?.error).toBe("unavailable");
    expect(harness.latest.current?.answer).toBeNull();
    expect(cancellations).toBeGreaterThan(0);
  });

  it("maps projection errors without rendering transport detail or provider reasoning", async () => {
    const payload = {
      detail: "snapshot_not_current",
      raw_reasoning: "must never reach state",
    };
    const harness = mount(async () =>
      streamResponse(
        `event: projection-error\ndata: ${JSON.stringify(payload)}\n\n`,
      ),
    );
    await setQuestion(harness, "What happened?");
    expect(await ask(harness)).toBe(false);
    expect(harness.latest.current?.error).toBe("snapshot-changed");
    expect(harness.latest.current?.answer).toBeNull();
  });

  it.each([
    [401, "owner-required"],
    [403, "owner-required"],
    [409, "snapshot-changed"],
    [503, "unavailable"],
  ])("maps HTTP %i to the safe %s error", async (status, expected) => {
    const harness = mount(async () =>
      streamResponse('{"detail":"provider secret detail"}', status),
    );
    await setQuestion(harness, "What happened?");
    expect(await ask(harness)).toBe(false);
    expect(harness.latest.current?.error).toBe(expected);
    expect(harness.latest.current?.answer).toBeNull();
    expect(harness.requests).toHaveLength(1);
  });

  it.each([
    ['{"detail":"projection_busy"}', "busy"],
    ['{"detail":"snapshot_not_current"}', "snapshot-changed"],
    ['{"detail":"projection_conflict"}', "snapshot-changed"],
    ["not json", "snapshot-changed"],
    ["", "snapshot-changed"],
  ])(
    "maps an HTTP 409 with body %j to the %s error",
    async (body, expected) => {
      const harness = mount(async () => streamResponse(body, 409));
      await setQuestion(harness, "What happened?");
      expect(await ask(harness)).toBe(false);
      expect(harness.latest.current?.error).toBe(expected);
      expect(harness.latest.current?.answer).toBeNull();
      expect(harness.latest.current?.isPending).toBe(false);
    },
  );

  it.each([
    ["truncated frame without a boundary", viewEvent().trimEnd()],
    ["malformed JSON", "event: projection-view\ndata: {nope\n\n"],
    ["mismatched revision", viewEvent({ revision: 99 })],
    ["empty answer text", viewEvent({ text: "  " })],
    ["empty stream", ""],
    ["unknown payload field", viewEvent({ extra: "unexpected" })],
    ["missing payload field", viewEvent({ label: undefined })],
    ["a second valid view event", viewEvent() + viewEvent()],
  ])("fails closed on %s and keeps no stale answer", async (_name, body) => {
    const harness = mount(async () => streamResponse(body));
    await setQuestion(harness, "What happened?");
    expect(await ask(harness)).toBe(false);
    expect(harness.latest.current?.error).toBe("unavailable");
    expect(harness.latest.current?.answer).toBeNull();
    expect(harness.latest.current?.isPending).toBe(false);
  });

  it("fails closed on HTTP 200 without an event-stream Content-Type", async () => {
    const harness = mount(
      async () =>
        new Response(viewEvent(), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await setQuestion(harness, "What happened?");
    expect(await ask(harness)).toBe(false);
    expect(harness.latest.current?.error).toBe("unavailable");
    expect(harness.latest.current?.answer).toBeNull();
    expect(harness.latest.current?.isPending).toBe(false);
  });

  it("clears the question response and refuses to ask once the snapshot is unavailable", async () => {
    const harness = mount(async () => streamResponse(viewEvent()));
    await setQuestion(harness, "What happened?");
    expect(await ask(harness)).toBe(true);
    harness.render({ status: "unavailable" });
    expect(harness.latest.current?.answer).toBeNull();
    expect(harness.latest.current?.canAsk).toBe(false);
    expect(await ask(harness)).toBe(false);
    expect(harness.requests).toHaveLength(1);
  });

  it("aborts an active stream on unmount", async () => {
    let rejectTransport: ((reason: DOMException) => void) | undefined;
    const harness = mount(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          rejectTransport = reject;
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("cancelled", "AbortError")),
          );
        }),
    );
    await setQuestion(harness, "What happened?");
    let activeAsk: Promise<boolean>;
    await act(async () => {
      activeAsk = harness.latest.current!.ask();
    });
    await vi.waitFor(() => expect(rejectTransport).toBeDefined());
    act(() => harness.root.unmount());
    harnesses.splice(harnesses.indexOf(harness), 1);
    await act(async () => {
      await activeAsk!;
    });
    expect(harness.requests[0]!.signal.aborted).toBe(true);
  });
});
