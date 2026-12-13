import { useProductApiClient } from "@animama/product-ui";
import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { listVoiceContents } from "@animama/runtime-contracts/sdk";
import type { PyVoiceContent } from "@animama/runtime-contracts/api-types";
import { useRuntimeCacheKey } from "@/app/runtime/RuntimeOwnerContext";
import { POCKET_VOICE_CLONE_CODEC } from "@/lib/speech/pocket/voice-clones";
import { queryKeys } from "@/query/keys";

/**
 * Installation-owner library, independent of the current Anima or TTS provider.
 * The query caches every Voice item; each caller sees the clones of one codec
 * (Pocket's by default, or `audiocpp-reference-v1`), or every item with `null`.
 */
export function useVoiceClones({
  enabled = true,
  codec = POCKET_VOICE_CLONE_CODEC,
}: { enabled?: boolean; codec?: string | null } = {}) {
  const apiClient = useProductApiClient();

  const owner = useRuntimeCacheKey();
  const select = useCallback(
    (items: PyVoiceContent[]) =>
      codec === null ? items : items.filter((item) => item.codec === codec),
    [codec],
  );
  return useQuery({
    queryKey: queryKeys.voiceContent.list(owner ?? "__anon__"),
    enabled: Boolean(owner) && enabled,
    queryFn: async ({ signal }) => {
      const { data } = await listVoiceContents({
        client: apiClient,
        signal,
        responseValidator: undefined,
        throwOnError: true,
      });
      return data.items;
    },
    select,
  });
}
