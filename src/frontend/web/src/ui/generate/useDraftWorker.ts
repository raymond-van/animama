import { useProductApiClient } from "@animama/product-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  recordGenerationCheckReportV1GenerationDraftsDraftIdCheckReportPut,
  uploadGenerationReviewFramesV1GenerationDraftsDraftIdReviewFramesPut,
  type Client,
} from "@animama/runtime-contracts/sdk";
import type {
  PyGenerationConversationSnapshot,
  PyGenerationDraft,
  PyGenerationFramesWanted,
} from "@animama/runtime-contracts/api-types";

import { useRuntimeCacheKey } from "@/app/runtime/RuntimeOwnerContext";
import type { DraftCheckReport } from "@/lib/avatar/motion-authoring/draftChecks";
import type { AnimaPoseClipV2 } from "@/lib/avatar/poses/animaPoseClip";
import {
  createDraftChecksClient,
  type DraftChecksClient,
  type IncludedAvatarBytes,
} from "@/lib/avatar/motion-authoring/draftChecksClient";
import {
  avatarOnlyExpressionNames,
  missingExpressionNames,
} from "@/lib/avatar/motion-authoring/expressionInventory";
import {
  validateClip,
  type ClipIssue,
} from "@/lib/avatar/motion-authoring/validateClip";
import { readApiError } from "@/lib/errors/apiError";
import { createLogger } from "@/lib/logger";
import { isRecord } from "@/lib/records";
import {
  fetchGenerationConversation,
  writeGenerationDraft,
} from "@/query/hooks/useGeneration";
import { queryKeys } from "@/query/keys";
import {
  clearGenerationFramesRequest,
  generationRunState,
  useGenerationFramesRequests,
  useGenerationRunning,
  type GenerationFramesRequest,
} from "@/stores/generation-store";
import { buildCheckReport } from "./checkReport";
import {
  NO_CONNECTOR_WORK,
  type ConnectorWork,
} from "./connections/useConnectorWork";
import {
  draftAwaitsCheck,
  draftLeftUnchecked,
  draftSequence,
} from "./generationDrafts";
import { parseGenerationDraft } from "./generationStream";
import { createIncludedAvatarFiles } from "./includedAvatarFiles";
import {
  reviewSheetTimes,
  usePreviewSheetRenderer,
  type PreviewSheetRenderer,
} from "./previewSheetRenderer";

const logger = createLogger("GenerationDrafts");

/**
 * How long a check waits for the chosen preview Avatar to load, so the report
 * can say which keyed expression names that Avatar would not show. A run
 * waits two minutes for a report, so this leaves the checks ample time.
 */
export const AVATAR_NAMES_WAIT_MS = 10_000;

/** The largest review sheet the backend takes (`MAX_REVIEW_SHEET_BYTES` in `review_frames.py`). */
const MAX_REVIEW_SHEET_BYTES = 4 * 1024 * 1024;

/**
 * The page's own validation of one draft version. Only a draft whose
 * `sequence` is set may be played or saved: this, never the stored report,
 * decides what reaches the preview (threat T1).
 */
export type DraftValidation = {
  version: number;
  /** Whether the app can load and play the clip. */
  loadable: boolean;
  /** The clip to hand to the preview, or `null` when it must not be played. */
  sequence: Record<string, unknown> | null;
  /** Structure, anatomical limit and size problems, by JSON path. */
  issues: ClipIssue[];
};

/** Why a draft version's checks did not reach the backend. */
export type DraftCheckFailure = {
  version: number;
  /**
   * `checks_unavailable`: the motion checks could not run (the Included
   * Avatars could not be read, or the checks worker failed).
   * `report_failed`: the report could not be sent or was refused; `code` is
   * the backend's refusal code when it gave one.
   */
  kind: "checks_unavailable" | "report_failed";
  code: string | null;
};

/**
 * Where the review sheets of the run in flight stand. `unavailable`: the run
 * asked for sheets but no preview canvas is mounted to draw them, so the
 * review will be skipped unless one appears. `failed`: drawing or uploading
 * them failed. With requests for several drafts outstanding (a batch), the
 * worst of them is reported, with its draft.
 */
export type DraftFramesStatus = "idle" | "rendering" | "unavailable" | "failed";

export type DraftWorker = {
  /** Each draft's validation at its current version, by draft id. */
  validations: Readonly<Record<string, DraftValidation>>;
  /** The draft whose checks are running now. */
  checkingDraftId: string | null;
  /** Checks that did not reach the backend, by draft id, until retried or superseded. */
  failures: Readonly<Record<string, DraftCheckFailure>>;
  /** Run a failed draft's checks again. */
  retryCheck: (draftId: string) => void;
  frames: { status: DraftFramesStatus; draftId: string | null };
};

/** Validate a draft's clip as the page will play it. Never throws. */
export function validateDraft(
  draft: Pick<PyGenerationDraft, "version" | "project">,
): DraftValidation {
  const sequence = draftSequence(draft);
  const validation = validateClip(sequence);
  const loadable = validation.loadable && isRecord(sequence);
  return {
    version: draft.version,
    loadable,
    sequence: loadable ? (sequence as Record<string, unknown>) : null,
    issues: validation.issues,
  };
}

/**
 * The keyed expression names of a clip that will not show everywhere, judged
 * against the chosen preview Avatar's names: those it lacks, and those it has
 * that other Avatars may lack.
 */
export function draftExpressionNames(
  sequence: Record<string, unknown>,
  avatarNames: readonly string[],
): { missing: string[]; avatarOnly: string[] } {
  const clip = {
    expressions: (isRecord(sequence.expressions)
      ? sequence.expressions
      : {}) as AnimaPoseClipV2["expressions"],
  };
  const available = new Set(avatarNames);
  const supports = (name: string) => available.has(name);
  return {
    missing: missingExpressionNames(clip, supports),
    avatarOnly: avatarOnlyExpressionNames(clip, supports),
  };
}

/** One request for sheets as a key: its draft and that draft's version. */
const framesKey = ({ draftId, version }: GenerationFramesRequest) =>
  `${draftId}:${version}`;

/**
 * Draw one draft version's review sheets on the preview's renderer and
 * upload them: what a run's frame review and a paired client's tool call
 * both wait for. A Gesture's sheets show the body and the face (`body`), a
 * Reaction's the face only (`face`). `sequence` is a clip this page
 * validated. Rejects when no sheet could be drawn, or when the backend
 * refuses them (`generation_frames_not_requested` once nothing waits for
 * that version any more).
 */
async function sendReviewSheets(input: {
  apiClient: Client;
  render: PreviewSheetRenderer;
  avatarFile: IncludedAvatarBytes;
  draftId: string;
  version: number;
  sequence: Record<string, unknown>;
  view: "body" | "face";
}): Promise<{ sheets: number; bytes: number }> {
  const sheets = await input.render({
    clip: input.sequence,
    times: reviewSheetTimes(input.sequence),
    avatarFile: input.avatarFile,
    view: input.view,
  });
  const frames = sheets
    .filter(({ blob }) => blob.size > 0 && blob.size <= MAX_REVIEW_SHEET_BYTES)
    .map(
      ({ avatar, blob }) =>
        new File(
          [blob],
          `${avatar}.${blob.type === "image/png" ? "png" : "jpg"}`,
          { type: blob.type },
        ),
    );
  if (frames.length === 0) throw new Error("No sheet could be sent.");
  await uploadGenerationReviewFramesV1GenerationDraftsDraftIdReviewFramesPut({
    client: input.apiClient,
    path: { draft_id: input.draftId },
    query: { version: input.version },
    body: { frames },
    // The generated validator expects text where the route takes files.
    requestValidator: undefined,
    responseValidator: undefined,
    throwOnError: true,
  });
  return {
    sheets: frames.length,
    bytes: frames.reduce((total, frame) => total + frame.size, 0),
  };
}

/** How outstanding requests for sheets read together, worst first. */
const FRAMES_STATUS_ORDER: readonly DraftFramesStatus[] = [
  "failed",
  "unavailable",
  "rendering",
];

/**
 * The page's side of a run and of a paired client's tool calls: validates
 * every draft, checks the ones the backend waits on, and draws review sheets
 * when a run or a client asks.
 *
 * - Every draft's current version is validated here. A clip that does not
 *   load is reported as such and never handed to the preview.
 * - A draft left `checking` at a version nobody checked gets the motion
 *   checks on the two Included Avatars (in a worker, one draft at a time),
 *   the keyed expression names the chosen preview Avatar would not show, and
 *   one report to the backend. That holds during a run, after a restore, and
 *   after a reload for a draft a stopped run left unchecked. Each version is
 *   checked once; a failure is kept for `retryCheck` instead of looping.
 *   Several drafts can wait at once (a batch has two items in flight): they
 *   are checked one after another, and each report is built from, and sent
 *   for, its own draft id and version.
 * - A version a run stopped waiting for (its stored report says only "not
 *   checked") is checked the same way once no run is in flight on the
 *   conversation, so the report replaces that placeholder.
 * - When the run in flight requests review sheets, they are drawn on the
 *   preview's renderer and uploaded, only then and only while a preview
 *   canvas has registered its renderer. A Gesture's sheets show the body and
 *   the face; a Reaction's show the face only. The canvas draws one thing at
 *   a time, so requests for several drafts are answered one after another,
 *   each with its own draft's clip and uploaded under its own draft id and
 *   version.
 * - `connectorWork` is what paired clients need of the page (decision D26),
 *   whichever conversation is on screen. Its drafts get the same check and
 *   the same one report as any waiting draft, through the same worker and
 *   the same once-a-version rule, so a draft the list also holds is never
 *   checked twice. Its review sheets are drawn and uploaded as a run's are,
 *   although no run is in flight; a draft that is not on screen is read from
 *   its conversation. A request that cannot be answered (no preview canvas,
 *   a draw that fails, a version that has moved on) is skipped: the client's
 *   tool call ends at its own time limit and says so.
 *
 * The checks worker is stopped on unmount and when the runtime session is
 * replaced.
 */
export function useDraftWorker(input: {
  conversationId: string | null;
  drafts: readonly PyGenerationDraft[];
  /**
   * The chosen preview Avatar's expression names, as
   * `getAvailableExpressions` lists them. `undefined` while that Avatar is
   * loading (a check waits a little for it); `null` when no Avatar can be
   * shown (names are then not compared).
   */
  avatarExpressionNames: readonly string[] | null | undefined;
  /**
   * What paired clients need of the page: the last answer of its long poll
   * (`useConnectorWork`). Only the Generate page passes it.
   */
  connectorWork?: ConnectorWork;
}): DraftWorker {
  const { conversationId, drafts, avatarExpressionNames } = input;
  const { checks: connectorChecks, frames: connectorFrames } =
    input.connectorWork ?? NO_CONNECTOR_WORK;
  const apiClient = useProductApiClient();
  const queryClient = useQueryClient();
  const ownerKey = useRuntimeCacheKey() ?? "__anon__";
  const framesRequests = useGenerationFramesRequests(conversationId);
  const running = useGenerationRunning(conversationId);
  const renderSheets = usePreviewSheetRenderer();

  // --- Validation ----------------------------------------------------------
  const validated = useRef(
    new Map<string, { project: unknown; validation: DraftValidation }>(),
  );
  const validations = useMemo(() => {
    const cache = validated.current;
    const next: Record<string, DraftValidation> = {};
    for (const draft of drafts) {
      if (draft.project === null) continue;
      const known = cache.get(draft.id);
      const entry =
        known &&
        known.validation.version === draft.version &&
        known.project === draft.project
          ? known
          : { project: draft.project, validation: validateDraft(draft) };
      cache.set(draft.id, entry);
      next[draft.id] = entry.validation;
    }
    for (const id of cache.keys()) if (!(id in next)) cache.delete(id);
    return next;
  }, [drafts]);

  // --- The checks worker and the Included Avatars ---------------------------
  const tools = useRef<{
    avatarBytes: IncludedAvatarBytes;
    checks: DraftChecksClient;
  } | null>(null);
  useEffect(() => {
    const avatarBytes = createIncludedAvatarFiles(apiClient);
    const created = {
      avatarBytes,
      checks: createDraftChecksClient(avatarBytes),
    };
    tools.current = created;
    return () => {
      // A new session gets a new API client: its worker starts afresh.
      created.checks.dispose();
      if (tools.current === created) tools.current = null;
    };
  }, [apiClient]);

  // --- Checks -----------------------------------------------------------------
  /** The version of each draft whose check was started, so each runs once. */
  const attempted = useRef(new Map<string, number>());
  const namesRef = useRef(avatarExpressionNames);
  namesRef.current = avatarExpressionNames;
  /** Wakes a check that waits for the preview Avatar's names. */
  const namesArrived = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (avatarExpressionNames !== undefined) namesArrived.current?.();
  }, [avatarExpressionNames]);
  const [checkingDraftId, setCheckingDraftId] = useState<string | null>(null);
  const [failures, setFailures] = useState<Record<string, DraftCheckFailure>>(
    {},
  );
  /** Bumped to look for the next draft once a check ends or a retry is asked. */
  const [turn, setTurn] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      namesArrived.current?.();
    };
  }, []);

  const checkDraft = useCallback(
    async (
      draft: PyGenerationDraft,
      validation: DraftValidation,
    ): Promise<DraftCheckFailure | null> => {
      const failure = (
        kind: DraftCheckFailure["kind"],
        code: string | null = null,
      ): DraftCheckFailure => ({ version: draft.version, kind, code });
      let checks: Pick<DraftCheckReport, "loadable" | "issues" | "findings">;
      if (validation.sequence) {
        for (;;) {
          const client = tools.current?.checks;
          if (!client) return failure("checks_unavailable");
          try {
            checks = await client.check(validation.sequence);
            break;
          } catch {
            // The worker was replaced under this check (a new session, or
            // development's replayed effects): ask the one that replaced it.
            const replacement = tools.current?.checks;
            if (replacement && replacement !== client) continue;
            // The error's text may quote the clip; only the outcome is logged.
            logger.warn("Checks", "Draft checks could not run", {
              draftId: draft.id,
              version: draft.version,
            });
            return failure("checks_unavailable");
          }
        }
      } else {
        // A clip that does not load is not measured: the validation says why.
        checks = { loadable: false, issues: validation.issues, findings: [] };
      }

      if (checks.loadable && namesRef.current === undefined)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, AVATAR_NAMES_WAIT_MS);
          namesArrived.current = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      namesArrived.current = null;
      if (!mounted.current) return null;
      const avatarNames = namesRef.current;
      const { body, dropped } = buildCheckReport({
        version: draft.version,
        checks,
        expressionNames:
          checks.loadable && validation.sequence && avatarNames
            ? draftExpressionNames(validation.sequence, avatarNames)
            : undefined,
      });
      const counts = {
        draftId: draft.id,
        version: draft.version,
        loadable: body.loadable,
        issues: body.issues?.length ?? 0,
        findings: body.findings?.length ?? 0,
        missingNames: body.expression_names?.missing?.length ?? 0,
        avatarOnlyNames: body.expression_names?.avatar_only?.length ?? 0,
        namesCompared: Boolean(avatarNames),
        droppedIssues: dropped.issues,
        droppedFindings: dropped.findings,
        droppedNames: dropped.names,
      };
      try {
        const { data } =
          await recordGenerationCheckReportV1GenerationDraftsDraftIdCheckReportPut(
            {
              client: apiClient,
              path: { draft_id: draft.id },
              body,
              responseValidator: undefined,
              throwOnError: true,
            },
          );
        const stored = parseGenerationDraft(data);
        if (stored) writeGenerationDraft(queryClient, ownerKey, stored);
        logger.info("Checks", "Draft check report stored", counts);
        return null;
      } catch (error) {
        const code = readApiError(error).code;
        // The draft moved on to another version; that one is checked instead.
        if (code === "generation_stale_version") return null;
        // Logged once, with counts and never the report's text. A refused
        // report is not sent again: the same report would be refused again.
        logger.warn("Checks", "Draft check report was not stored", {
          ...counts,
          code,
        });
        return failure("report_failed", code);
      }
    },
    [apiClient, ownerKey, queryClient],
  );

  useEffect(() => {
    if (checkingDraftId !== null) return;
    const listed = drafts.find(
      (draft) =>
        // A version left unchecked waits for the run to end: until then its
        // checks are the run's to ask for.
        (draftAwaitsCheck(draft) || (!running && draftLeftUnchecked(draft))) &&
        attempted.current.get(draft.id) !== draft.version &&
        validations[draft.id]?.version === draft.version,
    );
    // A paired client's draft that the list does not hold at that version:
    // one of another conversation, or of this one before it was read again.
    // A version below one already attempted is an answer that arrived late.
    const outside = listed
      ? undefined
      : connectorChecks.find(
          (draft) =>
            draftAwaitsCheck(draft) &&
            (attempted.current.get(draft.id) ?? 0) < draft.version &&
            !drafts.some(
              ({ id, version }) => id === draft.id && version >= draft.version,
            ),
        );
    const next = listed ?? outside;
    if (!next) return;
    // The list's validations cover the open conversation; a draft from
    // outside it is validated here, by the same rule.
    const validation = listed ? validations[next.id]! : validateDraft(next);
    attempted.current.set(next.id, next.version);
    setCheckingDraftId(next.id);
    // A failure of an earlier version no longer describes the draft.
    setFailures((current) =>
      next.id in current
        ? Object.fromEntries(
            Object.entries(current).filter(([id]) => id !== next.id),
          )
        : current,
    );
    void checkDraft(next, validation).then((failed) => {
      if (!mounted.current) return;
      if (failed) setFailures((current) => ({ ...current, [next.id]: failed }));
      setCheckingDraftId(null);
      setTurn((value) => value + 1);
    });
  }, [
    checkDraft,
    checkingDraftId,
    connectorChecks,
    drafts,
    running,
    turn,
    validations,
  ]);

  const retryCheck = useCallback((draftId: string) => {
    attempted.current.delete(draftId);
    setFailures((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([id]) => id !== draftId),
      ),
    );
    setTurn((value) => value + 1);
  }, []);

  // --- Review sheets ----------------------------------------------------------
  /**
   * How each outstanding request was answered, by its key: `rendering` while
   * its sheets are drawn, `failed` when they could not be drawn or sent. An
   * answered request leaves the run's state, and its entry leaves with it.
   */
  const [framesAttempts, setFramesAttempts] = useState<
    Readonly<Record<string, DraftFramesStatus>>
  >({});
  /** The request whose sheets are being drawn; the canvas draws one at a time. */
  const [framesBusy, setFramesBusy] = useState<string | null>(null);
  useEffect(() => {
    // An entry outlives its request only while that request is being drawn.
    setFramesAttempts((current) => {
      const outstanding = new Set(framesRequests.map(framesKey));
      const kept = Object.entries(current).filter(([key]) =>
        outstanding.has(key),
      );
      return kept.length === Object.keys(current).length
        ? current
        : Object.fromEntries(kept);
    });
  }, [framesRequests]);
  useEffect(() => {
    if (!conversationId || framesBusy !== null || !renderSheets) return;
    const avatarBytes = tools.current?.avatarBytes;
    if (!avatarBytes) return;
    // The first request, in the order asked, that was not answered yet and
    // names a clip this page validated at that very version. One that cannot
    // be drawn never holds up another draft's.
    let next: {
      request: GenerationFramesRequest;
      sequence: Record<string, unknown>;
      view: "body" | "face";
    } | null = null;
    for (const request of framesRequests) {
      if (framesKey(request) in framesAttempts) continue;
      const validation = validations[request.draftId];
      if (validation?.version !== request.version || !validation.sequence)
        continue;
      next = {
        request,
        sequence: validation.sequence,
        // A Reaction moves no body: its sheets hold face views only.
        view:
          drafts.find(({ id }) => id === request.draftId)?.intent === "reaction"
            ? "face"
            : "body",
      };
      break;
    }
    if (!next) return;
    // Everything the answer uses is fixed here, for this draft and version:
    // nothing below reads another request's clip, id or version.
    const { request, sequence, view } = next;
    const key = framesKey(request);
    setFramesBusy(key);
    setFramesAttempts((current) => ({ ...current, [key]: "rendering" }));
    void (async () => {
      let failed = false;
      try {
        const sent = await sendReviewSheets({
          apiClient,
          render: renderSheets,
          avatarFile: avatarBytes,
          draftId: request.draftId,
          version: request.version,
          sequence,
          view,
        });
        logger.info("Frames", "Review sheets uploaded", {
          draftId: request.draftId,
          version: request.version,
          ...sent,
        });
        clearGenerationFramesRequest(conversationId, request);
      } catch (error) {
        failed = true;
        // The run skips its review when no sheets arrive; nothing is retried.
        logger.warn("Frames", "Review sheets were not uploaded", {
          draftId: request.draftId,
          version: request.version,
          code: readApiError(error).code,
          reason: error instanceof Error ? error.name : "unknown",
        });
      }
      if (!mounted.current) return;
      // A request the run has left meanwhile (its draft moved on, failed or
      // was discarded) has nothing more to say.
      const outstanding = generationRunState(
        conversationId,
      ).framesRequests.some((asked) => framesKey(asked) === key);
      setFramesAttempts((current) =>
        failed && outstanding
          ? { ...current, [key]: "failed" }
          : Object.fromEntries(
              Object.entries(current).filter(([id]) => id !== key),
            ),
      );
      setFramesBusy(null);
    })();
  }, [
    apiClient,
    conversationId,
    drafts,
    framesAttempts,
    framesBusy,
    framesRequests,
    renderSheets,
    validations,
  ]);

  // --- A paired client's review sheets ----------------------------------------
  /** The clients' requests being answered now, so each is drawn once at a time. */
  const connectorFramesBusy = useRef(new Set<string>());
  /**
   * The requests of the poll's last answer whose sheets were sent. That
   * answer stands until the next one, so a new preview canvas meanwhile is
   * no reason to draw them a second time.
   */
  const connectorFramesSent = useRef<{
    asked: readonly PyGenerationFramesWanted[];
    keys: Set<string>;
  }>({ asked: connectorFrames, keys: new Set() });
  /** The list on screen, read when a request is answered and not a reason to answer one. */
  const shownDrafts = useRef(drafts);
  shownDrafts.current = drafts;
  useEffect(() => {
    if (!renderSheets || connectorFrames.length === 0) return;
    const avatarBytes = tools.current?.avatarBytes;
    if (!avatarBytes) return;
    /**
     * The draft at the version asked for: from the list on screen, else from
     * its conversation as cached, else read from the backend.
     */
    const readDraft = async (wanted: PyGenerationFramesWanted) => {
      const queryKey = queryKeys.generation.conversation(
        ownerKey,
        wanted.conversation_id,
      );
      const find = (listed: readonly PyGenerationDraft[] | undefined) =>
        listed?.find(
          ({ id, version }) =>
            id === wanted.draft_id && version === wanted.version,
        );
      return (
        find(shownDrafts.current) ??
        find(
          queryClient.getQueryData<PyGenerationConversationSnapshot>(queryKey)
            ?.drafts,
        ) ??
        find(
          (
            await queryClient.fetchQuery({
              queryKey,
              queryFn: ({ signal }) =>
                fetchGenerationConversation(
                  apiClient,
                  wanted.conversation_id,
                  signal,
                ),
            })
          ).drafts,
        )
      );
    };
    // Each answer of the poll lists what is still asked, so a request whose
    // sheets could not be sent is tried again with the next answer, or once
    // a preview canvas appears, and never while it is still being drawn.
    if (connectorFramesSent.current.asked !== connectorFrames)
      connectorFramesSent.current = { asked: connectorFrames, keys: new Set() };
    const sentKeys = connectorFramesSent.current.keys;
    for (const wanted of connectorFrames) {
      const key = `${wanted.draft_id}:${wanted.version}`;
      if (connectorFramesBusy.current.has(key) || sentKeys.has(key)) continue;
      connectorFramesBusy.current.add(key);
      const ids = { draftId: wanted.draft_id, version: wanted.version };
      void (async () => {
        try {
          const draft = await readDraft(wanted);
          // Only a clip this page validated itself is drawn (threat T1).
          const sequence = draft ? validateDraft(draft).sequence : null;
          if (!draft || !sequence) {
            logger.warn("Frames", "Client review sheets were not drawn", {
              ...ids,
              reason: draft ? "unloadable" : "version_gone",
            });
            return;
          }
          const sent = await sendReviewSheets({
            apiClient,
            render: renderSheets,
            avatarFile: avatarBytes,
            ...ids,
            sequence,
            // A Reaction moves no body: its sheets hold face views only.
            view: draft.intent === "reaction" ? "face" : "body",
          });
          sentKeys.add(key);
          logger.info("Frames", "Client review sheets uploaded", {
            ...ids,
            ...sent,
          });
        } catch (error) {
          // The client's tool call ends at its own limit; nothing is retried here.
          logger.warn("Frames", "Client review sheets were not uploaded", {
            ...ids,
            code: readApiError(error).code,
            reason: error instanceof Error ? error.name : "unknown",
          });
        } finally {
          connectorFramesBusy.current.delete(key);
        }
      })();
    }
  }, [apiClient, connectorFrames, ownerKey, queryClient, renderSheets]);

  const frames = useMemo<DraftWorker["frames"]>(() => {
    const states = framesRequests.map((request) => ({
      draftId: request.draftId,
      status:
        framesAttempts[framesKey(request)] ??
        (renderSheets ? ("idle" as const) : ("unavailable" as const)),
    }));
    for (const status of FRAMES_STATUS_ORDER) {
      const found = states.find((state) => state.status === status);
      if (found) return found;
    }
    return { status: "idle", draftId: states[0]?.draftId ?? null };
  }, [framesAttempts, framesRequests, renderSheets]);

  return { validations, checkingDraftId, failures, retryCheck, frames };
}
