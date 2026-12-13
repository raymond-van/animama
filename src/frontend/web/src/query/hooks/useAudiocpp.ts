import { useProductApiClient } from "@animama/product-ui";

import { useQuery } from "@tanstack/react-query";

import {
  getAudiocppStatusV1AudiocppGet,
  listAudiocppModelsV1AudiocppModelsGet,
  listAudiocppVoicesV1AudiocppModelsModelIdVoicesGet,
} from "@animama/runtime-contracts/sdk";
import type {
  PyAudiocppModels,
  PyAudiocppStatus,
  PyAudiocppVoices,
} from "@animama/runtime-contracts/api-types";
import { useRuntimeCacheKey } from "@/app/runtime/RuntimeOwnerContext";
import { queryKeys } from "@/query/keys";

/**
 * The owner's audio.cpp server: its address, whether it answers, its version,
 * the Pocket model and whether a token applies (never the token itself).
 * `enabled` should follow the `audiocpp_tts` capability: other compositions do
 * not serve these routes.
 */
export function useAudiocppStatus(enabled: boolean) {
  const apiClient = useProductApiClient();
  const ownerId = useRuntimeCacheKey();
  return useQuery<PyAudiocppStatus>({
    queryKey: queryKeys.audiocpp.status(ownerId ?? "__anon__"),
    enabled: enabled && Boolean(ownerId),
    queryFn: async () => {
      const { data } = await getAudiocppStatusV1AudiocppGet({
        client: apiClient,
        responseValidator: undefined,
        throwOnError: true,
      });
      return data;
    },
  });
}

/**
 * The server's text-to-speech models with what Animama knows of each family,
 * Pocket models listed apart. Fails with an `audiocpp_*` code while no server
 * is set or the server does not answer.
 */
export function useAudiocppModels(enabled: boolean) {
  const apiClient = useProductApiClient();
  const ownerId = useRuntimeCacheKey();
  return useQuery<PyAudiocppModels>({
    queryKey: queryKeys.audiocpp.models(ownerId ?? "__anon__"),
    enabled: enabled && Boolean(ownerId),
    retry: false,
    queryFn: async () => {
      const { data } = await listAudiocppModelsV1AudiocppModelsGet({
        client: apiClient,
        responseValidator: undefined,
        throwOnError: true,
      });
      return data;
    },
  });
}

/** The voices a reply can speak with one model on the server. */
export function useAudiocppVoices(modelId: string | null, enabled: boolean) {
  const apiClient = useProductApiClient();
  const ownerId = useRuntimeCacheKey();
  return useQuery<PyAudiocppVoices>({
    queryKey: queryKeys.audiocpp.voices(ownerId ?? "__anon__", modelId ?? ""),
    enabled: enabled && Boolean(ownerId) && Boolean(modelId),
    retry: false,
    queryFn: async () => {
      const { data } = await listAudiocppVoicesV1AudiocppModelsModelIdVoicesGet(
        {
          client: apiClient,
          path: { model_id: modelId ?? "" },
          responseValidator: undefined,
          throwOnError: true,
        },
      );
      return data;
    },
  });
}
