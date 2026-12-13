import { useProductApiClient } from "@animama/product-ui";

import { useQuery } from "@tanstack/react-query";

import { listGenerationConnectionsV1GenerationConnectionsGet } from "@animama/runtime-contracts/sdk";
import type { PyGenerationConnectionList } from "@animama/runtime-contracts/api-types";
import { useRuntimeCacheKey } from "@/app/runtime/RuntimeOwnerContext";
import { useContentGenerationAvailable } from "@/query/hooks/useGeneration";
import { queryKeys } from "@/query/keys";

/**
 * The owner's connections: the outside agent clients paired with this
 * installation, which author drafts through the connector. Local-only, as the
 * rest of the content assistant, so the query waits for the runtime to report
 * it.
 */

/**
 * The cache key of the owner's connections. It is derived here, from the
 * assistant's own root key, and not added to `queryKeys`: that list belongs
 * to `@animama/product-ui`, whose declarations are pinned by version. Under
 * the root key, whatever drops the assistant's cached state drops this too.
 */
export function generationConnectionsKey(ownerKey: string) {
  return [...queryKeys.generation.all(ownerKey), "connections"] as const;
}

/**
 * The owner's connections, the oldest first, with the address a client
 * reaches the connector at and how many connections there may be. `address`
 * is `null` where this installation offers no connector: one that is not
 * opened on its own computer. No token is ever listed.
 */
export function useGenerationConnections() {
  const apiClient = useProductApiClient();
  const ownerId = useRuntimeCacheKey();
  const available = useContentGenerationAvailable();
  return useQuery<PyGenerationConnectionList>({
    queryKey: generationConnectionsKey(ownerId ?? "__anon__"),
    enabled: available && Boolean(ownerId),
    queryFn: async ({ signal }) => {
      const { data } =
        await listGenerationConnectionsV1GenerationConnectionsGet({
          client: apiClient,
          signal,
          responseValidator: undefined,
          throwOnError: true,
        });
      return data;
    },
  });
}
