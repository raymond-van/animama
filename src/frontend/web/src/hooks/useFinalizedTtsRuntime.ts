import { useCallback, useEffect, useRef } from "react";

import { createLogger } from "@/lib/logger";
import { emitSpeechPcm } from "@/lib/speech/speech-pcm-tap";

/** The rate of a chunk that names none: Gemini's, the first finalized voice's. */
const DEFAULT_FINALIZED_SAMPLE_RATE = 24000;
const PCM_OUTPUT_FORMAT = /^pcm_([1-9][0-9]{3,5})$/;
const FIRST_BUFFER_START_LEAD_SEC = 0.08;
const NEXT_BUFFER_START_LEAD_SEC = 0.02;

type AudioEndedReason = "natural" | "error";

// Plays the PCM a finalized provider (Gemini or audio.cpp, including Pocket
// spoken by the owner's audio.cpp server) pushes over the chat stream, each
// chunk at the rate its `output_format` names; the caller attaches the run's
// provider to these events.
type UseFinalizedTtsRuntimeOptions = {
  onAudioStarted?: (event: {
    runId: string;
    audioStartSec?: number | null;
    audioContext?: AudioContext | null;
  }) => void;
  onAudioDurationResolved?: (event: {
    runId: string;
    audioDurationSec: number;
  }) => void;
  onPlaybackEndedSignal?: (event: { runId: string }) => void;
  onAudioEnded?: (event: { runId: string; reason: AudioEndedReason }) => void;
  onWarning?: (runId: string, reason: string, message: string) => void;
};

/** A provider whose audio the server pushes over the chat stream. */
export type FinalizedTtsProvider = "gemini" | "audiocpp";

type ActiveFinalizedRuntime = {
  runId: string;
  provider: FinalizedTtsProvider;
  audioContext: AudioContext | null;
  gainNode: GainNode | null;
  sources: Set<AudioBufferSourceNode>;
  /** Seconds on the run clock: the audio and any gap silence before a late chunk. */
  totalSeconds: number;
  durationResolved: boolean;
  closed: boolean;
  ended: boolean;
  sawAudio: boolean;
  sawPlaybackStart: boolean;
  stopReason: AudioEndedReason | null;
  startPromise: Promise<void> | null;
  /** Decoded chunks waiting for playback, with the text of a part each starts. */
  pendingPcm: PendingFinalizedChunk[];
  pendingFinish: boolean;
  nextStartTime: number;
  /** A byte of a sample split across two chunks, held for the next one. */
  carryByte: number | null;
};

type PendingFinalizedChunk = {
  pcm: Int16Array;
  sampleRate: number;
  partText: string | null;
};

export type FinalizedTtsAudioPayload = {
  run_id?: string | null;
  model_id?: string | null;
  output_format?: string | null;
  audio_base64?: string | null;
  /** On the first frame of each speech part: the part's text. */
  part_text?: string | null;
};

export type FinalizedTtsErrorPayload = {
  run_id?: string | null;
  error?: string | null;
  code?: string | null;
};

type SpeechAudioWindow = Window &
  typeof globalThis & {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };

function asSpeechAudioWindow(): SpeechAudioWindow | null {
  if (typeof window === "undefined") return null;
  return window as SpeechAudioWindow;
}

/** The sample rate an `output_format` such as `pcm_44100` names, or 24 kHz. */
export function finalizedSampleRate(outputFormat: unknown): number {
  const match =
    typeof outputFormat === "string"
      ? PCM_OUTPUT_FORMAT.exec(outputFormat)
      : null;
  return match ? Number(match[1]) : DEFAULT_FINALIZED_SAMPLE_RATE;
}

/**
 * Little-endian 16-bit PCM from base64, whatever the platform's byte order.
 * `carry` is a byte left over from the previous chunk; the result's `carry` is
 * the odd byte this chunk leaves for the next one.
 */
export function decodeBase64Pcm16(
  audioBase64: string,
  carry: number | null = null,
): { pcm: Int16Array; carry: number | null } {
  const binary = atob(audioBase64);
  const offset = carry === null ? 0 : 1;
  const bytes = new Uint8Array(binary.length + offset);
  if (carry !== null) bytes[0] = carry;
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index + offset] = binary.charCodeAt(index);
  }
  const sampleCount = Math.floor(bytes.length / 2);
  const view = new DataView(bytes.buffer);
  const pcm = new Int16Array(sampleCount);
  for (let index = 0; index < sampleCount; index += 1) {
    pcm[index] = view.getInt16(index * 2, true);
  }
  return {
    pcm,
    carry: bytes.length % 2 === 1 ? bytes[bytes.length - 1]! : null,
  };
}

export function convertPcm16ToFloat32(
  pcm: Int16Array,
): Float32Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(pcm.length * Float32Array.BYTES_PER_ELEMENT);
  const samples = new Float32Array(buffer);
  for (let index = 0; index < pcm.length; index += 1) {
    const sample = pcm[index] / 32768;
    samples[index] = Math.max(-1, Math.min(1, sample));
  }
  return samples;
}

function clampAudioBufferGain(volume: number): number {
  if (!Number.isFinite(volume)) return 1;
  return Math.max(0, Math.min(1, volume));
}

async function createAudioResources(): Promise<{
  audioContext: AudioContext;
  gainNode: GainNode;
}> {
  const speechWindow = asSpeechAudioWindow();
  const AudioContextCtor =
    speechWindow?.AudioContext ?? speechWindow?.webkitAudioContext;
  if (!AudioContextCtor) {
    throw new Error("Web Audio API is not supported in this browser.");
  }

  const audioContext = new AudioContextCtor({
    latencyHint: "interactive",
  });
  const gainNode = audioContext.createGain();
  gainNode.connect(audioContext.destination);
  if (audioContext.state === "suspended") {
    await audioContext.resume();
  }
  return { audioContext, gainNode };
}

function createRuntime(
  runId: string,
  provider: FinalizedTtsProvider,
): ActiveFinalizedRuntime {
  return {
    runId,
    provider,
    audioContext: null,
    gainNode: null,
    sources: new Set(),
    totalSeconds: 0,
    durationResolved: false,
    closed: false,
    ended: false,
    sawAudio: false,
    sawPlaybackStart: false,
    stopReason: null,
    startPromise: null,
    pendingPcm: [],
    pendingFinish: false,
    nextStartTime: 0,
    carryByte: null,
  };
}

export function useFinalizedTtsRuntime(options: UseFinalizedTtsRuntimeOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const loggerRef = useRef(createLogger("FinalizedTTSRuntime"));
  const activeRuntimeRef = useRef<ActiveFinalizedRuntime | null>(null);
  const volumeRef = useRef(clampAudioBufferGain(1));

  const emitDurationResolved = useCallback(
    (runtime: ActiveFinalizedRuntime) => {
      if (runtime.durationResolved) return;
      if (runtime.totalSeconds <= 0) return;
      runtime.durationResolved = true;
      optionsRef.current.onAudioDurationResolved?.({
        runId: runtime.runId,
        audioDurationSec: runtime.totalSeconds,
      });
    },
    [],
  );

  const closeRuntime = useCallback(async (runtime: ActiveFinalizedRuntime) => {
    if (runtime.closed) return;
    runtime.closed = true;
    runtime.pendingPcm = [];

    for (const source of runtime.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // noop
      }
      try {
        source.disconnect();
      } catch {
        // noop
      }
    }
    runtime.sources.clear();

    if (runtime.gainNode) {
      try {
        runtime.gainNode.disconnect();
      } catch {
        // noop
      }
      runtime.gainNode = null;
    }

    if (runtime.audioContext) {
      try {
        await runtime.audioContext.close();
      } catch {
        // noop
      }
      runtime.audioContext = null;
    }
  }, []);

  const emitPlaybackEnded = useCallback(
    (runtime: ActiveFinalizedRuntime, reason: AudioEndedReason) => {
      if (runtime.ended) return;
      runtime.ended = true;
      optionsRef.current.onPlaybackEndedSignal?.({
        runId: runtime.runId,
      });
      optionsRef.current.onAudioEnded?.({
        runId: runtime.runId,
        reason,
      });
    },
    [],
  );

  const completePlaybackIfDrained = useCallback(
    (runtime: ActiveFinalizedRuntime) => {
      if (runtime.closed) return;
      if (!runtime.pendingFinish) return;
      if (runtime.pendingPcm.length > 0) return;
      if (runtime.sources.size > 0) return;
      emitPlaybackEnded(runtime, runtime.stopReason ?? "natural");
      void closeRuntime(runtime);
    },
    [closeRuntime, emitPlaybackEnded],
  );

  const handleRuntimeFailure = useCallback(
    (runtime: ActiveFinalizedRuntime, reason: string, message: string) => {
      if (runtime.closed) return;
      loggerRef.current.warn("Runtime", message, {
        runId: runtime.runId,
        reason,
      });
      runtime.stopReason = "error";
      optionsRef.current.onWarning?.(runtime.runId, reason, message);
      emitPlaybackEnded(runtime, "error");
      void closeRuntime(runtime);
    },
    [closeRuntime, emitPlaybackEnded],
  );

  const scheduleAudioChunk = useCallback(
    (
      runtime: ActiveFinalizedRuntime,
      { pcm, sampleRate, partText }: PendingFinalizedChunk,
    ): boolean => {
      const audioContext = runtime.audioContext;
      const gainNode = runtime.gainNode;
      if (
        activeRuntimeRef.current !== runtime ||
        !audioContext ||
        !gainNode ||
        runtime.closed
      ) {
        return false;
      }
      if (pcm.length <= 0) return true;

      const hadAudio = runtime.sawAudio;
      runtime.sawAudio = true;
      runtime.totalSeconds += pcm.length / sampleRate;
      if (!hadAudio) {
        loggerRef.current.info(
          "Audio",
          "Received first finalized audio chunk",
          {
            runId: runtime.runId,
            provider: runtime.provider,
            samples: pcm.length,
            sampleRate,
          },
        );
      }

      try {
        const samples = convertPcm16ToFloat32(pcm);
        // The buffer keeps the speech's own rate; Web Audio resamples on playback.
        const audioBuffer = audioContext.createBuffer(
          1,
          samples.length,
          sampleRate,
        );
        audioBuffer.copyToChannel(samples, 0);

        const source = audioContext.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(gainNode);

        const isFirstPlayback = !runtime.sawPlaybackStart;
        const startLeadSec = isFirstPlayback
          ? FIRST_BUFFER_START_LEAD_SEC
          : NEXT_BUFFER_START_LEAD_SEC;
        const startTime = Math.max(
          runtime.nextStartTime,
          audioContext.currentTime + startLeadSec,
        );
        // A late chunk leaves a silent gap on the playback clock; lip-sync
        // hears it as silence, so its run clock stays the playback clock.
        const gapSec = isFirstPlayback
          ? 0
          : Math.max(0, startTime - runtime.nextStartTime);
        // A part's text goes with its first audio, after any gap before it.
        // The gap counts toward the reported length, so the run's duration
        // stays on the same clock as its plan and talking hands.
        const gapSamples = Math.round(gapSec * sampleRate);
        if (gapSamples > 0) {
          runtime.totalSeconds += gapSamples / sampleRate;
          emitSpeechPcm({
            runId: runtime.runId,
            provider: runtime.provider,
            sampleRate,
            pcm: new Float32Array(gapSamples),
          });
        }
        emitSpeechPcm({
          runId: runtime.runId,
          provider: runtime.provider,
          sampleRate,
          pcm,
          ...(partText ? { partText } : {}),
        });
        runtime.nextStartTime = startTime + audioBuffer.duration;

        runtime.sources.add(source);
        source.onended = () => {
          runtime.sources.delete(source);
          try {
            source.disconnect();
          } catch {
            // noop
          }
          completePlaybackIfDrained(runtime);
        };
        source.start(startTime);

        if (isFirstPlayback) {
          runtime.sawPlaybackStart = true;
          optionsRef.current.onAudioStarted?.({
            runId: runtime.runId,
            audioStartSec: startTime,
            audioContext,
          });
        }
      } catch (error) {
        handleRuntimeFailure(
          runtime,
          "finalized_audio_schedule_failed",
          error instanceof Error ? error.message : String(error),
        );
      }

      return true;
    },
    [completePlaybackIfDrained, handleRuntimeFailure],
  );

  const flushPendingAudio = useCallback(
    (runtime: ActiveFinalizedRuntime) => {
      while (runtime.pendingPcm.length > 0 && !runtime.closed) {
        const chunk = runtime.pendingPcm[0];
        if (!chunk) {
          runtime.pendingPcm.shift();
          continue;
        }
        if (!scheduleAudioChunk(runtime, chunk)) {
          return;
        }
        runtime.pendingPcm.shift();
      }
    },
    [scheduleAudioChunk],
  );

  const finishStream = useCallback(
    (runtime: ActiveFinalizedRuntime) => {
      if (runtime.closed) return;
      runtime.pendingFinish = true;
      flushPendingAudio(runtime);
      emitDurationResolved(runtime);
      completePlaybackIfDrained(runtime);
    },
    [completePlaybackIfDrained, emitDurationResolved, flushPendingAudio],
  );

  const ensureRuntime = useCallback(
    (
      runId: string,
      provider: FinalizedTtsProvider = "gemini",
    ): ActiveFinalizedRuntime | null => {
      if (!runId) return null;
      const current = activeRuntimeRef.current;
      if (current?.runId === runId && !current.closed) {
        return current;
      }
      if (current) {
        void closeRuntime(current);
      }
      const runtime = createRuntime(runId, provider);
      activeRuntimeRef.current = runtime;
      return runtime;
    },
    [closeRuntime],
  );

  const startAudioResources = useCallback(
    (runtime: ActiveFinalizedRuntime): Promise<void> => {
      if (runtime.startPromise) return runtime.startPromise;
      runtime.startPromise = (async () => {
        const { audioContext, gainNode } = await createAudioResources();
        if (activeRuntimeRef.current !== runtime || runtime.closed) {
          try {
            gainNode.disconnect();
          } catch {
            // noop
          }
          try {
            await audioContext.close();
          } catch {
            // noop
          }
          return;
        }

        runtime.audioContext = audioContext;
        runtime.gainNode = gainNode;
        runtime.gainNode.gain.value = volumeRef.current;
        runtime.nextStartTime = Math.max(
          runtime.nextStartTime,
          audioContext.currentTime,
        );

        loggerRef.current.info("Audio", "Prepared finalized audio resources", {
          runId: runtime.runId,
          sampleRate: audioContext.sampleRate,
        });

        flushPendingAudio(runtime);
        if (runtime.pendingFinish) {
          finishStream(runtime);
        }
      })().catch((error: unknown) => {
        if (activeRuntimeRef.current !== runtime || runtime.closed) return;
        handleRuntimeFailure(
          runtime,
          "finalized_audio_start_failed",
          error instanceof Error ? error.message : String(error),
        );
      });
      return runtime.startPromise;
    },
    [finishStream, flushPendingAudio, handleRuntimeFailure],
  );

  const prepareRun = useCallback(
    (runId: string, provider: FinalizedTtsProvider = "gemini") => {
      const runtime = ensureRuntime(runId, provider);
      if (!runtime || runtime.closed) return;
      void startAudioResources(runtime);
    },
    [ensureRuntime, startAudioResources],
  );

  // Each entry point names the run's provider, so a run it starts is tagged right.
  const acceptAudioChunk = useCallback(
    (
      runId: string,
      payload: FinalizedTtsAudioPayload,
      provider: FinalizedTtsProvider = "gemini",
    ) => {
      const audioBase64 =
        typeof payload.audio_base64 === "string" ? payload.audio_base64 : "";
      if (!runId || !audioBase64) return;
      const runtime = ensureRuntime(runId, provider);
      if (!runtime || runtime.closed) return;

      try {
        const decoded = decodeBase64Pcm16(audioBase64, runtime.carryByte);
        runtime.carryByte = decoded.carry;
        runtime.pendingPcm.push({
          pcm: decoded.pcm,
          sampleRate: finalizedSampleRate(payload.output_format),
          partText:
            typeof payload.part_text === "string" && payload.part_text.trim()
              ? payload.part_text
              : null,
        });
      } catch {
        handleRuntimeFailure(
          runtime,
          "finalized_audio_decode_failed",
          "Failed to decode the reply's audio.",
        );
        return;
      }

      if (runtime.audioContext && runtime.gainNode) {
        flushPendingAudio(runtime);
        return;
      }
      void startAudioResources(runtime);
    },
    [
      ensureRuntime,
      flushPendingAudio,
      handleRuntimeFailure,
      startAudioResources,
    ],
  );

  const finishPushedStream = useCallback(
    (runId: string, provider: FinalizedTtsProvider = "gemini") => {
      const runtime = ensureRuntime(runId, provider);
      if (!runtime || runtime.closed) return;
      runtime.pendingFinish = true;
      if (
        runtime.pendingPcm.length > 0 &&
        (!runtime.audioContext || !runtime.gainNode)
      ) {
        void startAudioResources(runtime);
        return;
      }
      finishStream(runtime);
    },
    [ensureRuntime, finishStream, startAudioResources],
  );

  const failPushedStream = useCallback(
    (
      runId: string,
      payload: FinalizedTtsErrorPayload | string,
      provider: FinalizedTtsProvider = "gemini",
    ) => {
      const runtime = ensureRuntime(runId, provider);
      if (!runtime || runtime.closed) return;
      const message =
        typeof payload === "string"
          ? payload
          : typeof payload.error === "string" && payload.error.trim()
            ? payload.error.trim()
            : "Text-to-speech failed for this response.";
      // A coded failure keeps its code, so the reply's warning words it.
      const code =
        typeof payload !== "string" &&
        typeof payload.code === "string" &&
        payload.code.trim()
          ? payload.code.trim()
          : "finalized_error";
      handleRuntimeFailure(runtime, code, message);
    },
    [ensureRuntime, handleRuntimeFailure],
  );

  const stop = useCallback(() => {
    const runtime = activeRuntimeRef.current;
    activeRuntimeRef.current = null;
    if (!runtime) return;
    runtime.stopReason = runtime.stopReason ?? "natural";
    void closeRuntime(runtime);
  }, [closeRuntime]);

  const setVolume = useCallback((volume: number) => {
    volumeRef.current = clampAudioBufferGain(volume);
    const runtime = activeRuntimeRef.current;
    if (runtime?.gainNode) {
      runtime.gainNode.gain.value = volumeRef.current;
    }
  }, []);

  useEffect(() => {
    return () => {
      stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    prepareRun,
    acceptAudioChunk,
    finishPushedStream,
    failPushedStream,
    stop,
    setVolume,
  };
}
