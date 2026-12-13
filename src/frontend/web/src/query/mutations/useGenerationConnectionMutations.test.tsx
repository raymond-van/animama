// @vitest-environment happy-dom
import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  PyGenerationConnection,
  PyGenerationConnectionCreated,
  PyGenerationConnectionList,
} from "@animama/runtime-contracts/api-types";

import { generationConnectionsKey } from "@/query/hooks/useGenerationConnections";
import { jsonResponse } from "@/ui/generate/testing/generationFixtures";
import {
  mountGenerationHook,
  type MountedHook,
} from "@/ui/generate/testing/generationHarness";
import {
  useCreateGenerationConnection,
  useRevokeGenerationConnection,
} from "./useGenerationConnectionMutations";

const KEY = generationConnectionsKey("session");
const ADDRESS = "http://127.0.0.1:8000/connector/mcp";
const TOKEN = "token-shown-once-0123456789";

const connection = (
  overrides: Partial<PyGenerationConnection> = {},
): PyGenerationConnection => ({
  id: "connection-1",
  name: "Claude Code",
  created_at: "2026-12-13T10:00:00Z",
  last_used_at: null,
  ...overrides,
});

const server = {
  requests: [] as { method: string; path: string; body: unknown }[],
  answer: jsonResponse({}) as Response,
};

async function fetch(request: Request): Promise<Response> {
  server.requests.push({
    method: request.method,
    path: new URL(request.url).pathname,
    body:
      request.method === "POST" ? await request.json().catch(() => null) : null,
  });
  return server.answer;
}

function useMutations() {
  return {
    create: useCreateGenerationConnection(),
    revoke: useRevokeGenerationConnection(),
  };
}

let queryClient: QueryClient;
let mounted: MountedHook<null, ReturnType<typeof useMutations>>;
const list = () => queryClient.getQueryData<PyGenerationConnectionList>(KEY);

beforeEach(() => {
  server.requests = [];
  queryClient = new QueryClient();
  mounted = mountGenerationHook(useMutations, {
    props: null,
    fetch,
    queryClient,
  });
});
afterEach(() => mounted.unmount());

describe("pairing a client", () => {
  it("adds the connection to the cached list and hands its token to the caller alone", async () => {
    const first = connection();
    queryClient.setQueryData<PyGenerationConnectionList>(KEY, {
      address: ADDRESS,
      limit: 5,
      connections: [first],
    });
    const second = connection({ id: "connection-2", name: "Claude app" });
    const header = `Authorization: Bearer ${TOKEN}`;
    const created: PyGenerationConnectionCreated = {
      connection: second,
      token: TOKEN,
      address: ADDRESS,
      header,
      claude_code_command: `claude mcp add --transport http animama ${ADDRESS} --header "${header}" --scope user`,
      connection_code: `${ADDRESS}#${TOKEN}`,
    };
    server.answer = jsonResponse(created, 201);

    let answer: PyGenerationConnectionCreated | undefined;
    await act(async () => {
      answer = await mounted.result().create.create("Claude app");
    });

    expect(server.requests).toEqual([
      {
        method: "POST",
        path: "/v1/generation/connections",
        body: { name: "Claude app" },
      },
    ]);
    expect(answer).toEqual(created);
    // The oldest first, so the new connection is last.
    expect(list()!.connections).toEqual([first, second]);
    expect(mounted.result().create.isPending).toBe(false);
    // The token is in no cache: neither the queries' nor the mutations'.
    const cached = JSON.stringify([
      queryClient
        .getQueryCache()
        .getAll()
        .map(({ state }) => state.data),
      queryClient
        .getMutationCache()
        .getAll()
        .map(({ state }) => [state.data, state.variables]),
    ]);
    expect(cached).not.toContain(TOKEN);
    expect(cached).toContain("connection-2");
  });

  it("rejects with the backend's refusal and leaves the list as it was", async () => {
    const before: PyGenerationConnectionList = {
      address: ADDRESS,
      limit: 5,
      connections: [connection()],
    };
    queryClient.setQueryData(KEY, before);
    server.answer = jsonResponse(
      { detail: { code: "generation_connection_limit" } },
      409,
    );
    let refused: unknown;
    await act(async () => {
      await mounted
        .result()
        .create.create("One more")
        .catch((error: unknown) => {
          refused = error;
        });
    });
    expect(refused).toMatchObject({
      detail: { code: "generation_connection_limit" },
    });
    expect(list()).toEqual(before);
    expect(mounted.result().create.isPending).toBe(false);
  });
});

describe("revoking a connection", () => {
  const two = (): PyGenerationConnectionList => ({
    address: ADDRESS,
    limit: 5,
    connections: [
      connection(),
      connection({ id: "connection-2", name: "Claude app" }),
    ],
  });

  it("deletes it and takes it out of the cached list", async () => {
    queryClient.setQueryData(KEY, two());
    server.answer = jsonResponse(null, 204);
    await act(() => mounted.result().revoke.mutateAsync("connection-1"));
    expect(server.requests).toEqual([
      {
        method: "DELETE",
        path: "/v1/generation/connections/connection-1",
        body: null,
      },
    ]);
    expect(list()!.connections.map(({ id }) => id)).toEqual(["connection-2"]);
  });

  it("counts a connection that is already gone as revoked", async () => {
    queryClient.setQueryData(KEY, two());
    server.answer = jsonResponse(
      { detail: { code: "generation_not_found" } },
      404,
    );
    await act(() => mounted.result().revoke.mutateAsync("connection-1"));
    expect(list()!.connections.map(({ id }) => id)).toEqual(["connection-2"]);
  });

  it("rejects any other failure and keeps the connection listed", async () => {
    queryClient.setQueryData(KEY, two());
    server.answer = jsonResponse({ detail: { code: "unavailable" } }, 503);
    let refused: unknown;
    await act(async () => {
      await mounted
        .result()
        .revoke.mutateAsync("connection-1")
        .catch((error: unknown) => {
          refused = error;
        });
    });
    expect(refused).toMatchObject({ detail: { code: "unavailable" } });
    expect(list()!.connections).toHaveLength(2);
  });
});
