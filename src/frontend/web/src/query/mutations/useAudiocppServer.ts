import { useProductApiClient } from "@animama/product-ui";

import { useCallback } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import {
  clearAudiocppServerV1AudiocppServerDelete,
  updateAudiocppServerV1AudiocppServerPut,
} from "@animama/runtime-contracts/sdk";
import type {
  PyAudiocppServerRequest,
  PyAudiocppStatus,
} from "@animama/runtime-contracts/api-types";
import { useRuntimeCacheKey } from "@/app/runtime/RuntimeOwnerContext";
import { queryKeys } from "@/query/keys";

/**
 * Refresh everything that follows the server: its status, models and voices,
 * and the runtime capability that offers the audio.cpp voice.
 */
export function useInvalidateAudiocpp() {
  const queryClient = useQueryClient();
  const ownerKey = useRuntimeCacheKey() ?? "__anon__";
  return useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: queryKeys.audiocpp.all(ownerKey),
      }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.runtimeCapabilities(ownerKey),
      }),
    ]);
  }, [ownerKey, queryClient]);
}

/** Save the server's address (on this computer) and its Pocket model. */
export function useUpdateAudiocppServer() {
  const apiClient = useProductApiClient();
  const invalidate = useInvalidateAudiocpp();
  return useMutation<PyAudiocppStatus, unknown, PyAudiocppServerRequest>({
    mutationFn: async (body) => {
      const { data } = await updateAudiocppServerV1AudiocppServerPut({
        client: apiClient,
        body,
        responseValidator: undefined,
        throwOnError: true,
      });
      return data;
    },
    onSettled: invalidate,
  });
}

/** Forget the server, which turns the audio.cpp voice off. */
export function useClearAudiocppServer() {
  const apiClient = useProductApiClient();
  const invalidate = useInvalidateAudiocpp();
  return useMutation<void, unknown, void>({
    mutationFn: async () => {
      await clearAudiocppServerV1AudiocppServerDelete({
        client: apiClient,
        responseValidator: undefined,
        throwOnError: true,
      });
    },
    onSettled: invalidate,
  });
}
