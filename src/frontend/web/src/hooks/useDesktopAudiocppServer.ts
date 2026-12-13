import { useEffect, useRef, useState } from "react";

import { useRuntimePlatform } from "@/platform/RuntimePlatformProvider";
import { useAudiocppStatus } from "@/query/hooks/useAudiocpp";
import { useRuntimeCapabilities } from "@/query/hooks/useRuntimeCapabilities";
import {
  useInvalidateAudiocpp,
  useUpdateAudiocppServer,
} from "@/query/mutations/useAudiocppServer";
import type {
  AudiocppServerBridge,
  AudiocppServerStatus,
} from "../../../shared/desktop-runtime";

export type DesktopAudiocppServerStatus = Extract<
  AudiocppServerStatus,
  { available: true }
>;

/**
 * The owner's audio.cpp server as the desktop app runs it (spec #962 D23):
 * the bridge and its live status, or `null`s off the desktop's main window and
 * without the embedded runtime.
 */
export function useDesktopAudiocppServer(): {
  server: AudiocppServerBridge | null;
  status: DesktopAudiocppServerStatus | null;
} {
  const platform = useRuntimePlatform();
  const server =
    platform.kind === "desktop" && platform.desktopBridge.windowRole === "main"
      ? (platform.desktopBridge.audiocppServer ?? null)
      : null;
  const [status, setStatus] = useState<AudiocppServerStatus | null>(null);
  useEffect(() => {
    if (!server) return;
    let current = true;
    // An event can arrive before the first read answers; the event is newer.
    let heard = false;
    const stop = server.onStatus((next) => {
      heard = true;
      if (current) setStatus(next);
    });
    void server
      .status()
      .then((next) => {
        if (current && !heard) setStatus(next);
      })
      .catch(() => undefined);
    return () => {
      current = false;
      stop();
    };
  }, [server]);
  return { server, status: status?.available ? status : null };
}

/**
 * Save the address of a server Animama started, whichever started it: Start
 * server in settings or Start with Animama at launch, possibly on a new port.
 * Mounted with the app shell, so it does not depend on settings being open.
 */
export function useDesktopAudiocppServerAddress(): void {
  const { status } = useDesktopAudiocppServer();
  const port = status?.state === "running" ? status.port : null;
  const offered = useRuntimeCapabilities().data?.audiocpp_tts != null;
  const saved = useAudiocppStatus(offered && port !== null);
  const { mutateAsync: saveServer } = useUpdateAudiocppServer();
  const invalidate = useInvalidateAudiocpp();
  // Each newly running port is handled once; refetches must not repeat it.
  const handled = useRef<number | null>(null);
  const savedBase = saved.data?.base_url ?? null;
  const savedPocketModel = saved.data?.pocket_model_id ?? null;
  const loaded = saved.data !== undefined;
  useEffect(() => {
    if (port === null) {
      handled.current = null;
      return;
    }
    if (!loaded || handled.current === port) return;
    handled.current = port;
    const address = `http://127.0.0.1:${port}`;
    // The same address may now have a token main stored: read it again.
    if (savedBase === address) {
      void invalidate();
      return;
    }
    // A failure leaves the old address; settings show the server's state.
    void saveServer({
      base_url: address,
      pocket_model_id: savedPocketModel,
    }).catch(() => undefined);
  }, [port, loaded, savedBase, savedPocketModel, saveServer, invalidate]);
}
