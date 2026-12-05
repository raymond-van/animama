import { useCallback, useEffect, useRef, useState } from "react";
import { useProductRuntime } from "@animama/product-ui";

import type {
  MoonDenProjectionSnapshot,
  ProjectionReadState,
} from "./useProjection";

const TURN_PATH = "/v1/peers/moony/projection/turn:sse";
const MAX_QUESTION_CHARS = 4_000;
const MAX_QUESTION_BYTES = 12_000;
const MAX_SSE_BYTES = 24 * 1024;
const MAX_ANSWER_CHARS = 2_000;
// Exact key set of the backend projection-view event, mirroring the snapshot reader's strict schema.
const VIEW_EVENT_KEYS = [
  "content_sha256",
  "label",
  "revision",
  "source_generated_at",
  "text",
  "type",
].join();
const textEncoder = new TextEncoder();

export type ProjectionModelViewError =
  | "too-large"
  | "snapshot-changed"
  | "busy"
  | "owner-required"
  | "unavailable";

export type ProjectionModelViewAnswer = {
  text: string;
  sourceGeneratedAt: string;
};

type TurnResult = {
  text: string;
  source_generated_at: string;
};

class TurnFailure extends Error {
  readonly kind: ProjectionModelViewError;

  constructor(kind: ProjectionModelViewError) {
    super(kind);
    this.kind = kind;
  }
}

function snapshotKey(
  snapshot: MoonDenProjectionSnapshot | null,
): string | null {
  return snapshot
    ? `${snapshot.revision}:${snapshot.content_sha256}:${snapshot.source_generated_at}`
    : null;
}

function decodedObject(data: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new TurnFailure("unavailable");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TurnFailure("unavailable");
  }
  return value as Record<string, unknown>;
}

function parseEvent(
  frame: string,
  snapshot: MoonDenProjectionSnapshot,
): TurnResult | null {
  let eventName: string | undefined;
  let data: string | undefined;
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    const value =
      separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "");
    if (field === "event" && eventName === undefined) eventName = value;
    else if (field === "data" && data === undefined) data = value;
    else throw new TurnFailure("unavailable");
  }
  if (!eventName || data === undefined) throw new TurnFailure("unavailable");
  const payload = decodedObject(data);
  if (eventName === "projection-error") {
    throw new TurnFailure(
      payload.detail === "snapshot_not_current"
        ? "snapshot-changed"
        : "unavailable",
    );
  }
  if (eventName !== "projection-view") throw new TurnFailure("unavailable");
  if (
    Object.keys(payload).sort().join() !== VIEW_EVENT_KEYS ||
    payload.type !== "projection-view" ||
    typeof payload.text !== "string" ||
    !payload.text.trim() ||
    payload.text.length > MAX_ANSWER_CHARS ||
    payload.revision !== snapshot.revision ||
    payload.content_sha256 !== snapshot.content_sha256 ||
    payload.source_generated_at !== snapshot.source_generated_at
  ) {
    throw new TurnFailure("unavailable");
  }
  return {
    text: payload.text,
    source_generated_at: payload.source_generated_at,
  };
}

/** Read one finite SSE response with byte, syntax, and snapshot-freshness bounds. */
async function readFinalEvent(
  response: Response,
  snapshot: MoonDenProjectionSnapshot,
): Promise<TurnResult> {
  if (
    !response.ok ||
    !response.headers.get("Content-Type")?.includes("text/event-stream") ||
    !response.body
  ) {
    // Cookie/CSRF refusals reuse the reader's owner-denied wording and read no body.
    // Only a 409 body is read, to tell the one-flight busy refusal from a stale snapshot.
    if (response.status === 409) {
      const detail = await response
        .json()
        .then((value: { detail?: unknown } | null) => value?.detail)
        .catch(() => undefined);
      throw new TurnFailure(
        detail === "projection_busy" ? "busy" : "snapshot-changed",
      );
    }
    throw new TurnFailure(
      response.status === 401 || response.status === 403
        ? "owner-required"
        : "unavailable",
    );
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let bytes = 0;
  let result: TurnResult | null = null;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        bytes += value.byteLength;
        if (bytes > MAX_SSE_BYTES) throw new TurnFailure("unavailable");
        buffered += decoder.decode(value, { stream: true });
      } else if (done) {
        buffered += decoder.decode();
      }
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffered))) {
        const frame = buffered.slice(0, boundary.index);
        buffered = buffered.slice(boundary.index + boundary[0].length);
        if (!frame) continue;
        const event = parseEvent(frame, snapshot);
        if (event) {
          if (result) throw new TurnFailure("unavailable");
          result = event;
        }
      }
      if (done) break;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  await reader.cancel().catch(() => {});
  if (buffered || !result) throw new TurnFailure("unavailable");
  return result;
}

/** One explicit, transient question about the fixed snapshot, with no chat or persistence side effects. */
export function useProjectionModelView(state: ProjectionReadState | undefined) {
  const { transport } = useProductRuntime();
  const snapshot = state?.status === "current" ? state.snapshot : null;
  const key = snapshotKey(snapshot);
  const active = useRef<{ id: number; controller: AbortController } | null>(
    null,
  );
  const nextId = useRef(0);
  const previousKey = useRef(key);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<ProjectionModelViewAnswer | null>(null);
  const [error, setError] = useState<ProjectionModelViewError | null>(null);
  const [isPending, setIsPending] = useState(false);

  useEffect(() => {
    if (previousKey.current === key) return;
    const changedWork =
      previousKey.current !== null &&
      (active.current !== null || answer !== null);
    previousKey.current = key;
    active.current?.controller.abort();
    // Release the slot now so an immediate re-ask is not refused until the aborted request settles.
    active.current = null;
    setAnswer(null);
    setError(changedWork ? "snapshot-changed" : null);
    setIsPending(false);
  }, [key, answer]);

  useEffect(
    () => () => {
      active.current?.controller.abort();
    },
    [],
  );

  const stop = useCallback(() => {
    active.current?.controller.abort();
    setAnswer(null);
    setError(null);
    setIsPending(false);
  }, []);

  const ask = useCallback(async (): Promise<boolean> => {
    if (!snapshot || active.current || !question.trim()) return false;
    const body = JSON.stringify({
      text: question,
      expectedRevision: snapshot.revision,
    });
    if (
      question.length > MAX_QUESTION_CHARS ||
      textEncoder.encode(question).byteLength > MAX_QUESTION_BYTES ||
      textEncoder.encode(body).byteLength > MAX_QUESTION_BYTES
    ) {
      setAnswer(null);
      setError("too-large");
      return false;
    }

    const controller = new AbortController();
    const request = { id: ++nextId.current, controller };
    active.current = request;
    setAnswer(null);
    setError(null);
    setIsPending(true);
    try {
      const response = await transport.fetch(
        new URL(TURN_PATH, transport.baseUrl),
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            "X-Animama-CSRF": "1",
          },
          body,
          signal: controller.signal,
        },
      );
      const event = await readFinalEvent(response, snapshot);
      if (controller.signal.aborted || active.current !== request) return false;
      setAnswer({
        text: event.text,
        sourceGeneratedAt: event.source_generated_at,
      });
      return true;
    } catch (cause) {
      if (!controller.signal.aborted && active.current === request) {
        setAnswer(null);
        setError(cause instanceof TurnFailure ? cause.kind : "unavailable");
      }
      return false;
    } finally {
      if (active.current === request) {
        active.current = null;
        setIsPending(false);
      }
    }
  }, [question, snapshot, transport]);

  return {
    question,
    setQuestion,
    answer,
    error,
    isPending,
    canAsk: Boolean(snapshot && question.trim() && !isPending),
    ask,
    stop,
  };
}

export type ProjectionModelViewController = ReturnType<
  typeof useProjectionModelView
>;
