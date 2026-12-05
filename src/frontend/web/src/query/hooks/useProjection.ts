import { useQuery } from "@tanstack/react-query";
import { useProductApiClient } from "@animama/product-ui";
import type { Client } from "@animama/runtime-contracts/sdk";
import { z } from "zod";

import { useRuntimeCacheKey } from "@/app/runtime/RuntimeOwnerContext";
import { queryKeys } from "@/query/keys";

export const MOON_DEN_PROJECTION_PATH = "/v1/peers/moony/projection" as const;
export const CURRENT_PROJECTION_POLL_MS = 5_000;
export const UNAVAILABLE_PROJECTION_POLL_MS = 15_000;

const RFC3339_NANO =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const evidenceSchema = z
  .object({
    kind: z.enum(["id", "url", "path", "quote"]),
    value: z.string().min(1).max(2_000),
  })
  .strict();

const snapshotSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    room_id: z.string().min(1).max(128),
    channel_id: z.string().min(1).max(128),
    status: z.enum(["current", "unavailable"]),
    source_generated_at: z.string().regex(RFC3339_NANO),
    content_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    messages: z
      .array(
        z
          .object({
            sender: z.string().min(1).max(128),
            body: z.string().min(1).max(4_000),
          })
          .strict(),
      )
      .max(20),
    report_cards: z
      .array(
        z
          .object({
            report: z.string().min(1).max(4_000),
            report_evidence: z.array(evidenceSchema).max(20),
          })
          .strict(),
      )
      .max(20),
  })
  .strict();

export type MoonDenProjectionSnapshot = z.infer<typeof snapshotSchema>;
export type ProjectionReadState =
  | { status: "current"; snapshot: MoonDenProjectionSnapshot }
  | { status: "unavailable" }
  | { status: "not-enabled" }
  | { status: "owner-required" };

const unavailable = (): ProjectionReadState => ({ status: "unavailable" });

/** Parse the inert owner HTML without rendering its markup or following any reference. */
function parseProjectionDocument(documentText: string): ProjectionReadState {
  const document = new DOMParser().parseFromString(documentText, "text/html");
  if (document.body?.getAttribute("data-available") !== "true") {
    return unavailable();
  }
  const sources = document.querySelectorAll("pre#projection");
  if (sources.length !== 1) return unavailable();
  try {
    const snapshot = snapshotSchema.parse(
      JSON.parse(sources[0]!.textContent ?? ""),
    );
    return snapshot.status === "current"
      ? { status: "current", snapshot }
      : unavailable();
  } catch {
    return unavailable();
  }
}

/** Read the one fixed owner projection through the admitted composition transport. */
export async function readMoonDenProjection(
  client: Client,
  signal?: AbortSignal,
): Promise<ProjectionReadState> {
  try {
    const { data, response } = await client.get<string>({
      url: MOON_DEN_PROJECTION_PATH,
      signal,
      cache: "no-store",
      credentials: "include",
      redirect: "error",
      headers: { Accept: "text/html" },
      parseAs: "text",
      throwOnError: false,
    });
    if (!response) return unavailable();
    if (response.status === 404) return { status: "not-enabled" };
    if (response.status === 401) return { status: "owner-required" };
    if (
      response.status === 503 ||
      !response.ok ||
      !response.headers.get("Content-Type")?.includes("text/html") ||
      typeof data !== "string"
    ) {
      return unavailable();
    }
    return parseProjectionDocument(data);
  } catch (error) {
    if (signal?.aborted) throw error;
    return unavailable();
  }
}

/** Current snapshots poll normally; terminal gates stop and unavailable backs off. */
export function projectionPollIntervalMs(
  state: ProjectionReadState | undefined,
): number | false {
  if (
    !state ||
    state.status === "not-enabled" ||
    state.status === "owner-required"
  ) {
    return false;
  }
  return state.status === "current"
    ? CURRENT_PROJECTION_POLL_MS
    : UNAVAILABLE_PROJECTION_POLL_MS;
}

/** Subscribe to the process-local owner snapshot; no persistent cache or mutation path. */
export function useProjection() {
  const apiClient = useProductApiClient();
  const sessionKey = useRuntimeCacheKey();
  return useQuery<ProjectionReadState>({
    queryKey: queryKeys.peerProjection(sessionKey ?? "__anon__"),
    enabled: Boolean(sessionKey),
    queryFn: ({ signal }) => readMoonDenProjection(apiClient, signal),
    retry: false,
    networkMode: "always",
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (query) => projectionPollIntervalMs(query.state.data),
    refetchIntervalInBackground: false,
    structuralSharing: false,
  });
}
