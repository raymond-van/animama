import { useProductApiClient } from "@animama/product-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { getGenerationConnectorWorkV1GenerationConnectorWorkGet } from "@animama/runtime-contracts/sdk";
import type {
  PyGenerationDraft,
  PyGenerationFramesWanted,
} from "@animama/runtime-contracts/api-types";

import { useRuntimeCacheKey } from "@/app/runtime/RuntimeOwnerContext";
import { readApiError } from "@/lib/errors/apiError";
import { createLogger } from "@/lib/logger";
import { isRecord } from "@/lib/records";
import { useContentGenerationAvailable } from "@/query/hooks/useGeneration";
import { queryKeys } from "@/query/keys";
import { parseGenerationDraft } from "../generationStream";

const logger = createLogger("GenerationConnector");

/** The wait before the first poll after a failed one; it doubles from there. */
export const CONNECTOR_POLL_RETRY_MS = 2_000;
/** The longest wait between polls while they keep failing. */
export const CONNECTOR_POLL_MAX_RETRY_MS = 30_000;
/**
 * A healthy poll is answered at once only when something changed. An answer
 * that names the revision it was asked with and still arrives sooner than
 * this was not held (the runtime is stopping, or something in between cut it
 * short), so the next poll waits as after a failure instead of spinning.
 */
const UNHELD_ANSWER_MS = 1_000;

/**
 * What paired clients need of the open Generate page, as the long poll's
 * last answer listed it. Each answer makes new lists, so a reader's effect
 * runs again for every answer.
 */
export type ConnectorWork = {
  /** Connector drafts, of any conversation, whose current version waits for the page's checks. */
  checks: readonly PyGenerationDraft[];
  /** Review sheets a client's tool call is waiting for right now. */
  frames: readonly PyGenerationFramesWanted[];
};

/** Nothing asked: before the first answer, and whenever the poll is not running. */
export const NO_CONNECTOR_WORK: ConnectorWork = Object.freeze({
  checks: Object.freeze([]),
  frames: Object.freeze([]),
});

/** One answer of the poll, read tolerantly. */
type ConnectorWorkAnswer = ConnectorWork & {
  revision: number;
  /** Connector conversations that changed since the revision polled with. */
  conversations: string[];
};

/**
 * Read a poll's answer. An answer without a whole-number revision cannot be
 * polled on from and is refused (`null`); entries of its lists that cannot be
 * placed are dropped.
 */
export function parseConnectorWork(value: unknown): ConnectorWorkAnswer | null {
  if (!isRecord(value)) return null;
  const { revision } = value;
  if (typeof revision !== "number" || !Number.isInteger(revision)) return null;
  const list = (entries: unknown): unknown[] =>
    Array.isArray(entries) ? entries : [];
  return {
    revision,
    checks: list(value.checks).flatMap((entry) => {
      const draft = parseGenerationDraft(entry);
      return draft ? [draft] : [];
    }),
    frames: list(value.frames).flatMap((entry): PyGenerationFramesWanted[] => {
      if (!isRecord(entry)) return [];
      const { draft_id, version, conversation_id } = entry;
      return typeof draft_id === "string" &&
        draft_id &&
        typeof conversation_id === "string" &&
        conversation_id &&
        typeof version === "number" &&
        Number.isInteger(version)
        ? [{ draft_id, version, conversation_id }]
        : [];
    }),
    conversations: list(value.conversations).filter(
      (id): id is string => typeof id === "string" && id !== "",
    ),
  };
}

/** Resolve after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * The Generate page's long poll for paired clients (decision D26).
 *
 * While `enabled`, one request to the connector's work route is held at a
 * time: it names the last revision received, and the backend answers when a
 * client stored a draft, when a tool call wants review frames, or after about
 * ten seconds with nothing. The next request is sent as soon as an answer is
 * processed, so the awaiting request is the loop's clock and no timer drives
 * it, which a hidden window would slow. A held request is also how the
 * backend knows the page is open.
 *
 * - A failed request (network or HTTP) is followed by a wait that starts at
 *   two seconds and doubles to thirty, then by the next request.
 * - The request in flight is aborted when the hook unmounts, when `enabled`
 *   turns false, and when the runtime session is replaced.
 * - For the conversations an answer lists as changed, the cached conversation
 *   list and those conversations' snapshots are invalidated, so a new
 *   conversation appears in the menu and new or revised drafts in the open
 *   conversation's list. `onConversationsChanged` is then called with them,
 *   except for the loop's first answer, which lists what changed before the
 *   page was polling.
 * - The answer's checks and frames are returned for the draft worker
 *   (`useDraftWorker`), which checks the drafts and draws the sheets.
 */
export function useConnectorWork(input: {
  /**
   * At least one connection exists. Without one no client can ask anything
   * of the page, and no request is made.
   */
  enabled: boolean;
  /** Connector conversations that changed while the page was polling, the oldest change first. */
  onConversationsChanged?: (conversationIds: readonly string[]) => void;
}): ConnectorWork {
  const apiClient = useProductApiClient();
  const queryClient = useQueryClient();
  const ownerKey = useRuntimeCacheKey();
  const available = useContentGenerationAvailable();
  const [work, setWork] = useState<ConnectorWork>(NO_CONNECTOR_WORK);
  const onChanged = useRef(input.onConversationsChanged);
  onChanged.current = input.onConversationsChanged;
  const polling = input.enabled && available && Boolean(ownerKey);

  useEffect(() => {
    if (!polling || !ownerKey) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      let revision = -1;
      let first = true;
      let retryIn = CONNECTOR_POLL_RETRY_MS;
      let failing = false;
      while (!signal.aborted) {
        const asked = revision;
        const started = performance.now();
        let answer: ConnectorWorkAnswer | null = null;
        let code: string | null = null;
        try {
          const { data } =
            await getGenerationConnectorWorkV1GenerationConnectorWorkGet({
              client: apiClient,
              query: { revision: asked },
              signal,
              responseValidator: undefined,
              throwOnError: true,
            });
          answer = parseConnectorWork(data);
        } catch (error) {
          code = readApiError(error).code;
        }
        if (signal.aborted) return;
        if (!answer) {
          // Logged once for an outage, with the refusal's code and nothing else.
          if (!failing) logger.warn("Poll", "Connector poll failed", { code });
          failing = true;
          await pause(retryIn, signal);
          retryIn = Math.min(retryIn * 2, CONNECTOR_POLL_MAX_RETRY_MS);
          continue;
        }
        if (failing) logger.info("Poll", "Connector poll answered again");
        failing = false;
        revision = answer.revision;

        if (answer.conversations.length > 0) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.generation.conversations(ownerKey),
          });
          for (const conversationId of answer.conversations)
            void queryClient.invalidateQueries({
              queryKey: queryKeys.generation.conversation(
                ownerKey,
                conversationId,
              ),
            });
          if (!first) onChanged.current?.(answer.conversations);
        }
        first = false;
        const { checks, frames } = answer;
        // One object for every answer that asks nothing, so an idle poll
        // renders nothing again.
        setWork(
          checks.length === 0 && frames.length === 0
            ? NO_CONNECTOR_WORK
            : { checks, frames },
        );

        const unheld =
          answer.revision === asked &&
          performance.now() - started < UNHELD_ANSWER_MS;
        if (unheld) {
          await pause(retryIn, signal);
          retryIn = Math.min(retryIn * 2, CONNECTOR_POLL_MAX_RETRY_MS);
        } else retryIn = CONNECTOR_POLL_RETRY_MS;
      }
    })();
    return () => {
      controller.abort();
      // What the last answer asked for is no longer asked of this page.
      setWork(NO_CONNECTOR_WORK);
    };
  }, [apiClient, ownerKey, polling, queryClient]);

  return work;
}
