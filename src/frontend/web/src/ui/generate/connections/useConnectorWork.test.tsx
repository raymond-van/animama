// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { queryKeys } from "@/query/keys";
import {
  generationConversation,
  generationDraft,
  generationSnapshot,
  jsonResponse,
} from "../testing/generationFixtures";
import {
  mountGenerationHook,
  type MountedHook,
} from "../testing/generationHarness";
import {
  CONNECTOR_POLL_MAX_RETRY_MS,
  CONNECTOR_POLL_RETRY_MS,
  NO_CONNECTOR_WORK,
  parseConnectorWork,
  useConnectorWork,
  type ConnectorWork,
} from "./useConnectorWork";

type HookProps = Parameters<typeof useConnectorWork>[0];

/** One held poll: what it asked with, and the ways the backend may end it. */
type HeldPoll = {
  revision: string | null;
  signal: AbortSignal;
  answer: (body: unknown, status?: number) => void;
  drop: () => void;
};

const server = { polls: [] as HeldPoll[] };

/** The connector's work route: every request is held until the test ends it. */
function fetch(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/v1/generation/connector/work")
    throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
  return new Promise((resolve, reject) => {
    server.polls.push({
      revision: url.searchParams.get("revision"),
      signal: request.signal,
      answer: (body, status = 200) => resolve(jsonResponse(body, status)),
      // As `fetch` reports a connection that broke.
      drop: () => reject(new TypeError("network error")),
    });
    request.signal.addEventListener("abort", () =>
      reject(new DOMException("The request was aborted.", "AbortError")),
    );
  });
}

const work = (overrides: Record<string, unknown> = {}) => ({
  revision: 0,
  checks: [],
  frames: [],
  conversations: [],
  ...overrides,
});

let mounted: MountedHook<HookProps, ConnectorWork> | null = null;
function mount(props: HookProps) {
  mounted = mountGenerationHook(useConnectorWork, { props, fetch });
  return mounted;
}

/** Let the loop take what it was given: promises only, no timer. */
async function flush() {
  for (let turn = 0; turn < 10; turn += 1)
    await act(async () => {
      await Promise.resolve();
    });
}
/** Let `ms` pass, as a held request and a wait between polls both do. */
async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
/** End the latest poll with `body` after it was held for a while. */
async function answerHeld(body: unknown, status?: number) {
  await pass(5_000);
  server.polls.at(-1)!.answer(body, status);
  await flush();
}

beforeEach(() => {
  server.polls = [];
  vi.useFakeTimers();
});
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  vi.useRealTimers();
});

describe("parseConnectorWork", () => {
  it("reads an answer and drops what it cannot place", () => {
    const draft = generationDraft({ id: "draft-9" });
    expect(
      parseConnectorWork({
        revision: 7,
        checks: [draft, { id: "no-version" }, null],
        frames: [
          { draft_id: "draft-9", version: 2, conversation_id: "c-2" },
          { draft_id: "draft-9", version: "2", conversation_id: "c-2" },
          { draft_id: "", version: 2, conversation_id: "c-2" },
        ],
        conversations: ["c-2", "", 4],
      }),
    ).toEqual({
      revision: 7,
      checks: [draft],
      frames: [{ draft_id: "draft-9", version: 2, conversation_id: "c-2" }],
      conversations: ["c-2"],
    });
  });

  it("refuses an answer it cannot poll on from", () => {
    for (const value of [null, "work", [], {}, { revision: "3" }])
      expect(parseConnectorWork(value)).toBeNull();
    expect(parseConnectorWork({ revision: 3 })).toEqual({
      revision: 3,
      checks: [],
      frames: [],
      conversations: [],
    });
  });
});

describe("useConnectorWork", () => {
  it("asks nothing while there is no connection", async () => {
    const { result, rerender } = mount({ enabled: false });
    await flush();
    await pass(60_000);
    expect(server.polls).toEqual([]);
    expect(result()).toBe(NO_CONNECTOR_WORK);

    // The first connection starts the poll.
    rerender({ enabled: true });
    await flush();
    expect(server.polls).toHaveLength(1);
  });

  it("holds one request at a time and polls again with the revision each answer returns", async () => {
    mount({ enabled: true });
    await flush();
    // The first poll names no revision of the backend's, so it is answered at once.
    expect(server.polls.map(({ revision }) => revision)).toEqual(["-1"]);

    server.polls[0]!.answer(work({ revision: 4 }));
    await flush();
    expect(server.polls.map(({ revision }) => revision)).toEqual(["-1", "4"]);

    // A held poll that ends with nothing new is followed at once, by no timer.
    await answerHeld(work({ revision: 4 }));
    expect(server.polls.map(({ revision }) => revision)).toEqual([
      "-1",
      "4",
      "4",
    ]);
    await answerHeld(work({ revision: 6 }));
    expect(server.polls.at(-1)!.revision).toBe("6");
    expect(server.polls).toHaveLength(4);
  });

  it("returns what the last answer asked of the page", async () => {
    const { result } = mount({ enabled: true });
    await flush();
    expect(result()).toBe(NO_CONNECTOR_WORK);

    const draft = generationDraft({ id: "draft-9", conversation_id: "c-2" });
    const frames = [
      { draft_id: "draft-8", version: 3, conversation_id: "c-2" },
    ];
    server.polls[0]!.answer(work({ revision: 2, checks: [draft], frames }));
    await flush();
    expect(result()).toEqual({ checks: [draft], frames });

    // Every answer makes new lists, so a reader acts again on each.
    const before = result();
    await answerHeld(work({ revision: 2, checks: [draft], frames }));
    expect(result()).toEqual(before);
    expect(result()).not.toBe(before);

    // An answer that asks nothing is one object every time.
    await answerHeld(work({ revision: 3 }));
    expect(result()).toBe(NO_CONNECTOR_WORK);
  });

  it("reads the list and the changed conversations again, and names them once the page was polling", async () => {
    const changed = vi.fn();
    const { queryClient } = mount({
      enabled: true,
      onConversationsChanged: changed,
    });
    const listKey = queryKeys.generation.conversations("session");
    const key = (id: string) =>
      queryKeys.generation.conversation("session", id);
    queryClient.setQueryData(listKey, [generationConversation()]);
    for (const id of ["c-1", "c-2", "c-3"])
      queryClient.setQueryData(
        key(id),
        generationSnapshot({ conversation: generationConversation({ id }) }),
      );
    const stale = (queryKey: readonly unknown[]) =>
      queryClient.getQueryState(queryKey)!.isInvalidated;
    await flush();

    // The first answer lists what changed before the page was polling: it
    // is read again, but it is not news to act on.
    server.polls[0]!.answer(work({ revision: 5, conversations: ["c-1"] }));
    await flush();
    expect([stale(listKey), stale(key("c-1")), stale(key("c-2"))]).toEqual([
      true,
      true,
      false,
    ]);
    expect(changed).not.toHaveBeenCalled();

    await answerHeld(work({ revision: 7, conversations: ["c-2", "c-3"] }));
    expect([stale(key("c-2")), stale(key("c-3"))]).toEqual([true, true]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith(["c-2", "c-3"]);

    // Nothing changed: nothing is named.
    await answerHeld(work({ revision: 7 }));
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("waits after a failed poll, doubling to thirty seconds, and then polls on", async () => {
    mount({ enabled: true });
    await flush();
    server.polls[0]!.answer(work({ revision: 3 }));
    await flush();
    expect(server.polls).toHaveLength(2);

    // A lost connection, then refusals: each wait is twice the one before.
    server.polls[1]!.drop();
    await flush();
    let wait = CONNECTOR_POLL_RETRY_MS;
    for (let failures = 1; failures <= 6; failures += 1) {
      const polls = server.polls.length;
      await pass(wait - 1);
      expect(server.polls).toHaveLength(polls);
      await pass(1);
      expect(server.polls).toHaveLength(polls + 1);
      // The revision is kept across failures.
      expect(server.polls.at(-1)!.revision).toBe("3");
      server.polls
        .at(-1)!
        .answer({ detail: { code: "runtime_unavailable" } }, 503);
      await flush();
      wait = Math.min(wait * 2, CONNECTOR_POLL_MAX_RETRY_MS);
    }
    expect(wait).toBe(CONNECTOR_POLL_MAX_RETRY_MS);

    // An answer ends the outage: the loop is back to request after request.
    await pass(CONNECTOR_POLL_MAX_RETRY_MS);
    await answerHeld(work({ revision: 4 }));
    expect(server.polls.at(-1)!.revision).toBe("4");
    const polls = server.polls.length;
    server.polls.at(-1)!.drop();
    await flush();
    // And the next failure waits the first, short wait again.
    await pass(CONNECTOR_POLL_RETRY_MS);
    expect(server.polls).toHaveLength(polls + 1);
  });

  it("waits as after a failure when an answer was not held and brings nothing new", async () => {
    mount({ enabled: true });
    await flush();
    server.polls[0]!.answer(work({ revision: 3 }));
    await flush();
    // The runtime is stopping: it answers at once, with the same revision.
    server.polls[1]!.answer(work({ revision: 3 }));
    await flush();
    expect(server.polls).toHaveLength(2);
    await pass(CONNECTOR_POLL_RETRY_MS);
    expect(server.polls).toHaveLength(3);
  });

  it("treats an answer it cannot read as a failed poll", async () => {
    mount({ enabled: true });
    await flush();
    server.polls[0]!.answer({ revision: "soon" });
    await flush();
    expect(server.polls).toHaveLength(1);
    await pass(CONNECTOR_POLL_RETRY_MS);
    expect(server.polls.map(({ revision }) => revision)).toEqual(["-1", "-1"]);
  });

  it("aborts the request in flight and polls no more once it unmounts", async () => {
    const { unmount } = mount({ enabled: true });
    await flush();
    const held = server.polls[0]!;
    expect(held.signal.aborted).toBe(false);
    unmount();
    mounted = null;
    await flush();
    expect(held.signal.aborted).toBe(true);
    await pass(120_000);
    expect(server.polls).toHaveLength(1);
  });

  it("stops while it waits after a failure, and when the last connection is gone", async () => {
    const { rerender, result } = mount({ enabled: true });
    await flush();
    const draft = generationDraft();
    server.polls[0]!.answer(work({ revision: 1, checks: [draft] }));
    await flush();
    expect(result().checks).toEqual([draft]);
    server.polls[1]!.drop();
    await flush();

    // The last connection was revoked during the wait.
    rerender({ enabled: false });
    await flush();
    expect(result()).toBe(NO_CONNECTOR_WORK);
    await pass(120_000);
    expect(server.polls).toHaveLength(2);
  });
});
