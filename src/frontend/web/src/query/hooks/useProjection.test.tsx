// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createClient } from "@animama/runtime-contracts/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RuntimeOwnerProvider } from "@/app/runtime/RuntimeOwnerContext";
import { queryKeys } from "@/query/keys";
import {
  MOON_DEN_PROJECTION_PATH,
  projectionPollIntervalMs,
  readMoonDenProjection,
  useProjection,
  type MoonDenProjectionSnapshot,
} from "./useProjection";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const CURRENT_BODY = "Synthetic current den message";
const SNAPSHOT: MoonDenProjectionSnapshot = {
  revision: 7,
  room_id: "den-main",
  channel_id: "den-public",
  status: "current",
  source_generated_at: "2026-12-04T12:00:07.123456789Z",
  content_sha256: "a".repeat(64),
  messages: [{ sender: "Moony", body: CURRENT_BODY }],
  report_cards: [
    {
      report: "Synthetic work report",
      report_evidence: [{ kind: "id", value: "report-7" }],
    },
  ],
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

function currentDocument(snapshot: unknown = SNAPSHOT): string {
  return `<!doctype html><html><body data-available="true"><pre id="projection">${escapeHtml(
    JSON.stringify(snapshot),
  )}</pre></body></html>`;
}

function unavailableDocument(): string {
  return '<!doctype html><html><body data-available="false"><p>Moon Den projection is unavailable.</p></body></html>';
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

let roots: Root[];
let containers: HTMLDivElement[];
let clients: QueryClient[];

beforeEach(() => {
  roots = [];
  containers = [];
  clients = [];
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const container of containers.splice(0)) container.remove();
  for (const client of clients.splice(0)) client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Moon Den owner projection reads", () => {
  it("uses only the exact admitted GET path and decodes the bounded HTML snapshot", async () => {
    const requests: Request[] = [];
    const requestOptions: RequestInit[] = [];
    const NativeRequest = globalThis.Request;
    class ObservedRequest extends NativeRequest {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(input, init);
        if (init) requestOptions.push(init);
      }
    }
    vi.stubGlobal("Request", ObservedRequest);
    const client = createClient({
      baseUrl: "https://owner.fixture.test",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return htmlResponse(currentDocument());
      },
    });

    const result = await readMoonDenProjection(client);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url).toBe(
      `https://owner.fixture.test${MOON_DEN_PROJECTION_PATH}`,
    );
    expect(requestOptions).toContainEqual(
      expect.objectContaining({ cache: "no-store", redirect: "error" }),
    );
    expect(requests[0]!.credentials).toBe("include");
    expect(requests[0]!.headers.get("authorization")).toBeNull();
    expect(result).toEqual({ status: "current", snapshot: SNAPSHOT });
  });

  it.each([
    [404, "not-enabled"],
    [401, "owner-required"],
    [503, "unavailable"],
  ] as const)(
    "maps HTTP %i to %s without exposing response details",
    async (httpStatus, expected) => {
      const client = createClient({
        baseUrl: "https://owner.fixture.test",
        fetch: async () =>
          htmlResponse(
            '<p class="secret">backend detail must not render</p>',
            httpStatus,
          ),
      });

      expect(await readMoonDenProjection(client)).toEqual({ status: expected });
    },
  );

  it("treats an explicit unavailable page, network failure, or malformed snapshot as unavailable", async () => {
    const responses = [
      htmlResponse(unavailableDocument()),
      htmlResponse(currentDocument({ ...SNAPSHOT, extra: "not closed" })),
      htmlResponse(
        currentDocument({
          ...SNAPSHOT,
          messages: Array(21).fill(SNAPSHOT.messages[0]),
        }),
      ),
    ];
    const client = createClient({
      baseUrl: "https://owner.fixture.test",
      fetch: async () =>
        responses.shift() ?? Promise.reject(new TypeError("offline")),
    });
    const offline = createClient({
      baseUrl: "https://owner.fixture.test",
      fetch: async () => Promise.reject(new TypeError("offline")),
    });

    expect(await readMoonDenProjection(client)).toEqual({
      status: "unavailable",
    });
    expect(await readMoonDenProjection(client)).toEqual({
      status: "unavailable",
    });
    expect(await readMoonDenProjection(client)).toEqual({
      status: "unavailable",
    });
    expect(await readMoonDenProjection(offline)).toEqual({
      status: "unavailable",
    });
  });

  it("polls a current snapshot promptly but backs off instead of retry-storming unavailable states", () => {
    expect(projectionPollIntervalMs(undefined)).toBe(false);
    expect(
      projectionPollIntervalMs({ status: "current", snapshot: SNAPSHOT }),
    ).toBe(5_000);
    expect(projectionPollIntervalMs({ status: "unavailable" })).toBe(15_000);
    expect(projectionPollIntervalMs({ status: "not-enabled" })).toBe(false);
    expect(projectionPollIntervalMs({ status: "owner-required" })).toBe(false);
  });
});

type ProjectionQuery = ReturnType<typeof useProjection>;

function clientAndTransport(fetchImplementation: typeof fetch) {
  const queryClient = new QueryClient();
  clients.push(queryClient);
  return {
    queryClient,
    transport: {
      baseUrl: "https://owner.fixture.test",
      fetch: fetchImplementation,
    },
  };
}

function mountProbe(
  queryClient: QueryClient,
  transport: { baseUrl: string; fetch: typeof fetch },
  latest: { query: ProjectionQuery | null },
  count = 1,
) {
  function Probe() {
    latest.query = useProjection();
    return null;
  }
  const container = document.createElement("div");
  containers.push(container);
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <RuntimeOwnerProvider
          ownerId="owner"
          sessionKey="owner-session"
          transport={transport}
        >
          {Array.from({ length: count }, (_, index) => (
            <Probe key={index} />
          ))}
        </RuntimeOwnerProvider>
      </QueryClientProvider>,
    );
  });
  return root;
}

describe("useProjection lifecycle", () => {
  it("deduplicates consumers and replaces current content with unavailable data instead of a stale fallback", async () => {
    const responses = [htmlResponse(currentDocument()), htmlResponse("", 503)];
    const requests: Request[] = [];
    const transportFetch: typeof fetch = async (input, init) => {
      requests.push(new Request(input, init));
      return responses.shift()!;
    };
    const { queryClient, transport } = clientAndTransport(transportFetch);
    const latest: { query: ProjectionQuery | null } = { query: null };
    const localWrite = vi.spyOn(Storage.prototype, "setItem");
    const cacheOpen = vi.fn();
    const databaseOpen = vi.fn();
    vi.stubGlobal("caches", { open: cacheOpen });
    vi.stubGlobal("indexedDB", { open: databaseOpen });

    mountProbe(queryClient, transport, latest, 2);
    await vi.waitFor(() =>
      expect(latest.query?.data).toMatchObject({ status: "current" }),
    );
    expect(requests).toHaveLength(1);
    expect(latest.query?.data).toMatchObject({
      snapshot: { messages: [{ body: CURRENT_BODY }] },
    });

    await act(async () => {
      const result = await latest.query!.refetch();
      expect(result.data).toEqual({ status: "unavailable" });
    });
    await vi.waitFor(() =>
      expect(latest.query?.data).toEqual({ status: "unavailable" }),
    );
    expect(latest.query?.data).not.toHaveProperty("snapshot");
    expect(requests).toHaveLength(2);
    expect(localWrite).not.toHaveBeenCalled();
    expect(cacheOpen).not.toHaveBeenCalled();
    expect(databaseOpen).not.toHaveBeenCalled();
  });

  it("aborts an active read on unmount and retains no query record", async () => {
    let request: Request | null = null;
    const transportFetch: typeof fetch = (input, init) => {
      const activeRequest = new Request(input, init);
      request = activeRequest;
      return new Promise<Response>((_resolve, reject) => {
        activeRequest.signal.addEventListener("abort", () =>
          reject(new DOMException("cancelled", "AbortError")),
        );
      });
    };
    const { queryClient, transport } = clientAndTransport(transportFetch);
    const latest: { query: ProjectionQuery | null } = { query: null };
    const root = mountProbe(queryClient, transport, latest);
    await vi.waitFor(() => expect(request).not.toBeNull());

    act(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);

    await vi.waitFor(() => expect(request!.signal.aborted).toBe(true));
    expect(
      queryClient.getQueryData(queryKeys.peerProjection("owner-session")),
    ).toBeUndefined();
  });
});
