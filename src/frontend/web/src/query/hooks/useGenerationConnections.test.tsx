// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PyGenerationConnectionList } from "@animama/runtime-contracts/api-types";

import { queryKeys } from "@/query/keys";
import { jsonResponse } from "@/ui/generate/testing/generationFixtures";
import {
  mountGenerationHook,
  settle,
} from "@/ui/generate/testing/generationHarness";
import {
  generationConnectionsKey,
  useGenerationConnections,
} from "./useGenerationConnections";

const capabilities = vi.hoisted(() => ({ withhold: false }));

vi.mock("@/query/hooks/useRuntimeCapabilities", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/query/hooks/useRuntimeCapabilities")
    >();
  return {
    useRuntimeCapabilities: () => {
      const query = actual.useRuntimeCapabilities();
      return capabilities.withhold
        ? { ...query, data: { ...query.data, content_generation: false } }
        : query;
    },
  };
});

const LIST: PyGenerationConnectionList = {
  address: "http://127.0.0.1:8000/connector/mcp",
  limit: 5,
  connections: [
    {
      id: "connection-1",
      name: "Claude Code",
      created_at: "2026-12-13T10:00:00Z",
      last_used_at: null,
    },
  ],
};

const server = { requests: [] as string[] };
async function fetch(request: Request): Promise<Response> {
  server.requests.push(`${request.method} ${new URL(request.url).pathname}`);
  return jsonResponse(LIST);
}

beforeEach(() => {
  server.requests = [];
});
afterEach(() => {
  capabilities.withhold = false;
});

describe("useGenerationConnections", () => {
  it("lists the owner's connections with the connector's address and the limit", async () => {
    const mounted = mountGenerationHook(useGenerationConnections, {
      props: undefined,
      fetch,
    });
    await settle();
    expect(server.requests).toEqual(["GET /v1/generation/connections"]);
    expect(mounted.result().data).toEqual(LIST);
    // Cached under the assistant's own root key, for the session's owner.
    const key = generationConnectionsKey("session");
    expect(key).toEqual([
      ...queryKeys.generation.all("session"),
      "connections",
    ]);
    expect(mounted.queryClient.getQueryData(key)).toEqual(LIST);
    mounted.unmount();
  });

  it("asks nothing of a runtime that does not offer the assistant", async () => {
    capabilities.withhold = true;
    const mounted = mountGenerationHook(useGenerationConnections, {
      props: undefined,
      fetch,
    });
    await settle();
    expect(server.requests).toEqual([]);
    expect(mounted.result().data).toBeUndefined();
    mounted.unmount();
  });
});
