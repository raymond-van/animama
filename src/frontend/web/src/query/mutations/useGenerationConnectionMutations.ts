import { useProductApiClient } from "@animama/product-ui";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";

import {
  createGenerationConnectionV1GenerationConnectionsPost,
  deleteGenerationConnectionV1GenerationConnectionsConnectionIdDelete,
} from "@animama/runtime-contracts/sdk";
import type {
  PyGenerationConnectionCreated,
  PyGenerationConnectionList,
} from "@animama/runtime-contracts/api-types";
import { useRuntimeCacheKey } from "@/app/runtime/RuntimeOwnerContext";
import { readApiError } from "@/lib/errors/apiError";
import { generationConnectionsKey } from "@/query/hooks/useGenerationConnections";

/**
 * The person's own actions on connections: pairing an outside agent client
 * and revoking one. Each updates the cached list from the server's answer;
 * failures reach the caller with the backend's code.
 */

/**
 * Pair a new client under `name`. The answer carries the connection's token,
 * which the backend returns this once and never again.
 *
 * This is deliberately not a `useMutation`: a mutation keeps its result in
 * the mutation cache, and the token may be held nowhere but in the state of
 * the dialog that shows it. Only the connection itself, without its token,
 * is written to the cached list.
 *
 * `create` rejects with the backend's refusal: 409
 * `generation_connector_unavailable` where this installation offers no
 * connector, 409 `generation_connection_limit` at the limit, and 422
 * `generation_connection_name_invalid` for a name that is not one line of 1
 * to 60 characters.
 */
export function useCreateGenerationConnection(): {
  create: (name: string) => Promise<PyGenerationConnectionCreated>;
  isPending: boolean;
} {
  const apiClient = useProductApiClient();
  const queryClient = useQueryClient();
  const ownerKey = useRuntimeCacheKey() ?? "__anon__";
  const [pending, setPending] = useState(0);
  const create = useCallback(
    async (name: string) => {
      setPending((count) => count + 1);
      try {
        const { data } =
          await createGenerationConnectionV1GenerationConnectionsPost({
            client: apiClient,
            body: { name },
            responseValidator: undefined,
            throwOnError: true,
          });
        const key = generationConnectionsKey(ownerKey);
        const { connection } = data;
        if (queryClient.getQueryData(key))
          queryClient.setQueryData<PyGenerationConnectionList>(
            key,
            (list) =>
              list && {
                ...list,
                // The list is the oldest first, so a new connection is last.
                connections: [
                  ...list.connections.filter(({ id }) => id !== connection.id),
                  connection,
                ],
              },
          );
        else void queryClient.invalidateQueries({ queryKey: key });
        return data;
      } finally {
        setPending((count) => count - 1);
      }
    },
    [apiClient, ownerKey, queryClient],
  );
  return { create, isPending: pending > 0 };
}

/**
 * Revoke a connection: its token opens nothing from the next request on. The
 * drafts it made stay, in their conversations. A connection that is already
 * gone (404) counts as revoked.
 */
export function useRevokeGenerationConnection() {
  const apiClient = useProductApiClient();
  const queryClient = useQueryClient();
  const ownerKey = useRuntimeCacheKey() ?? "__anon__";
  return useMutation<void, unknown, string>({
    mutationFn: async (connectionId) => {
      try {
        await deleteGenerationConnectionV1GenerationConnectionsConnectionIdDelete(
          {
            client: apiClient,
            path: { connection_id: connectionId },
            responseValidator: undefined,
            throwOnError: true,
          },
        );
      } catch (error) {
        // Revoked elsewhere meanwhile: what was asked for already holds.
        if (readApiError(error).code !== "generation_not_found") throw error;
      }
    },
    onSuccess: (_result, connectionId) => {
      queryClient.setQueryData<PyGenerationConnectionList>(
        generationConnectionsKey(ownerKey),
        (list) =>
          list && {
            ...list,
            connections: list.connections.filter(
              ({ id }) => id !== connectionId,
            ),
          },
      );
    },
  });
}
