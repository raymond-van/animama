import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type { DesktopAudiocppServerStatus } from "@/hooks/useDesktopAudiocppServer";
import { Button } from "@/ui/components/button";
import { ConfirmDeleteDialog } from "@/ui/components/confirm-delete-dialog";
import type {
  AudiocppBackend,
  AudiocppFolderScan,
  AudiocppPocketPackage,
  AudiocppServerBridge,
} from "../../../../../shared/desktop-runtime";
import {
  FolderNotes,
  PocketVoices,
  audiocppSetupErrorCode,
  audiocppSetupErrorText,
} from "./audiocpp-folder";
import { BackendChoice } from "./BackendChoice";

/** Server failure codes worded under `audiocpp.runner.failed`. */
const SERVER_FAILURES = [
  "audiocpp_program_missing",
  "audiocpp_program_invalid",
  "audiocpp_program_blocked",
  "audiocpp_models_missing",
  "port_in_use",
  "server_exited",
  "health_timeout",
  "config_unsafe",
  "audiocpp_token_not_stored",
] as const;

/** One labelled value with its Choose… button. */
function ChoiceRow({
  label,
  value,
  disabled,
  onChoose,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onChoose: () => void;
}) {
  const { t } = useTranslation("voice");
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <div className="min-w-0">
        <p className="font-medium">{label}</p>
        <p className="text-muted-foreground truncate">{value}</p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        aria-label={`${label}: ${t("audiocpp.runner.choose")}`}
        onClick={onChoose}
      >
        {t("audiocpp.runner.choose")}
      </Button>
    </div>
  );
}

/**
 * **Start server** (D23): the audio.cpp the owner installed and their models
 * folder, one button that writes the config if needed, starts the server on
 * loopback and has the address saved, and Stop. Paths never reach this page.
 */
export function AudiocppServerRunner({
  server,
  status,
  disabled,
}: {
  server: AudiocppServerBridge;
  status: DesktopAudiocppServerStatus;
  disabled: boolean;
}) {
  const { t } = useTranslation("voice");
  const [scan, setScan] = useState<AudiocppFolderScan | null>(null);
  const [voices, setVoices] = useState<AudiocppPocketPackage[] | null>(null);
  const [backend, setBackend] = useState<AudiocppBackend>(
    status.backend ?? "cpu",
  );
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The saved (or Homebrew's) models folder, scanned once it is known.
  useEffect(() => {
    if (!status.models) return;
    let current = true;
    void server
      .scan()
      .then((next) => current && setScan(next))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [server, status.models]);

  const step = async (work: () => Promise<void>) => {
    setPending(true);
    setError(null);
    try {
      await work();
    } catch (caught) {
      const code = audiocppSetupErrorCode(caught);
      setError(
        audiocppSetupErrorText(t, code) ??
          (SERVER_FAILURES.includes(code as (typeof SERVER_FAILURES)[number])
            ? t(
                `audiocpp.runner.failed.${code as (typeof SERVER_FAILURES)[number]}`,
              )
            : t("audiocpp.runner.failed.generic")),
      );
    } finally {
      setPending(false);
    }
  };
  const start = (replace: boolean) =>
    step(async () => {
      const result = await server.start({
        backend: status.defaultBackend ?? backend,
        replace,
      });
      setAsking(result.outcome === "config_outdated");
    });

  const running = status.state === "running" || status.state === "starting";
  const busy = disabled || pending;
  const failure =
    status.state === "failed" && status.code
      ? (audiocppSetupErrorText(t, status.code) ??
        (SERVER_FAILURES.includes(
          status.code as (typeof SERVER_FAILURES)[number],
        )
          ? t(
              `audiocpp.runner.failed.${status.code as (typeof SERVER_FAILURES)[number]}`,
            )
          : t("audiocpp.runner.failed.generic")))
      : null;

  return (
    <section
      className="border-border/60 space-y-3 rounded-lg border p-3"
      aria-label={t("audiocpp.runner.title")}
    >
      <ChoiceRow
        label={t("audiocpp.runner.program")}
        value={
          status.program
            ? status.program.source === "homebrew"
              ? t("audiocpp.runner.homebrew", {
                  folder: status.program.folder,
                })
              : status.program.folder
            : t("audiocpp.runner.programMissing")
        }
        disabled={busy || running}
        onChoose={() =>
          void step(async () => {
            await server.chooseProgram();
          })
        }
      />
      <ChoiceRow
        label={t("audiocpp.runner.models")}
        value={status.models ?? t("audiocpp.runner.modelsMissing")}
        disabled={busy || running}
        onChoose={() =>
          void step(async () => {
            const result = await server.chooseModels();
            if (result.scan) {
              setScan(result.scan);
              setVoices(null);
            }
          })
        }
      />
      {scan ? <FolderNotes scan={scan} /> : null}
      {scan ? (
        <PocketVoices
          key={scan.folderName}
          packages={voices ?? scan.pocketPackages}
          busy={busy}
          onCopy={(replace) =>
            step(async () => {
              const result = await server.installVoices({ replace });
              setVoices(result.pocketPackages);
            })
          }
        />
      ) : null}

      <p
        role="status"
        className={
          status.state === "failed" ? "text-destructive text-xs" : "text-xs"
        }
      >
        {status.state === "running"
          ? t("audiocpp.runner.running", { port: status.port ?? "" })
          : status.state === "starting"
            ? t("audiocpp.runner.starting")
            : (failure ?? t("audiocpp.runner.stopped"))}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {!running && status.defaultBackend === null ? (
          <BackendChoice
            value={backend}
            onChange={setBackend}
            disabled={busy}
          />
        ) : null}
        <label className="mr-auto flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={status.autostart}
            disabled={busy}
            onChange={(event) =>
              void step(async () => {
                await server.setAutostart(event.target.checked);
              })
            }
          />
          {t("audiocpp.runner.autostart")}
        </label>
        {running ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            // Stop works even with voice replies off: the server stays exposed until stopped.
            // Stop can also end a start still waiting for the server.
            disabled={pending && status.state !== "starting"}
            onClick={() =>
              void step(async () => {
                await server.stop();
              })
            }
          >
            {t("audiocpp.runner.stop")}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={busy || !status.program || !status.models}
            onClick={() => void start(false)}
          >
            {t("audiocpp.runner.start")}
          </Button>
        )}
      </div>
      {error ? (
        <p className="text-destructive text-xs" role="alert">
          {error}
        </p>
      ) : null}

      <ConfirmDeleteDialog
        open={asking}
        onOpenChange={(open) => !open && !pending && setAsking(false)}
        title={t("audiocpp.config.replaceTitle")}
        description={t("audiocpp.runner.replaceDescription")}
        confirmLabel={t("audiocpp.config.replaceConfirm")}
        pending={pending}
        onConfirm={() => void start(true)}
      />
    </section>
  );
}
