import { useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { pocketVoiceLabel } from "@/lib/speech/pocket/voice-groups";
import { Button } from "@/ui/components/button";
import { ConfirmDeleteDialog } from "@/ui/components/confirm-delete-dialog";
import type {
  AudiocppFolderScan,
  AudiocppPocketPackage,
  AudiocppVoiceState,
} from "../../../../../shared/desktop-runtime";

/**
 * Pieces of the audio.cpp models folder Start server (D23) shows: what needs
 * attention in it and Animama's Pocket voices.
 */

const SKIP_REASONS = ["unknown", "ambiguous", "language", "link"] as const;
const SETUP_ERRORS = [
  "folder_invalid",
  "no_models",
  "config_refused",
  "config_write_failed",
  "no_free_port",
  "no_pocket_model",
  "embeddings_refused",
  "embeddings_write_failed",
] as const;

/**
 * The code at the end of a desktop IPC rejection
 * ("Error invoking remote method '…': Error: no_models").
 */
export function audiocppSetupErrorCode(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  return /([a-z][a-z0-9_]{0,63})\s*$/u.exec(message)?.[1] ?? null;
}

/** A folder or voice failure in words, or `null` for a code this list does not word. */
export function audiocppSetupErrorText(
  t: TFunction<"voice">,
  code: string | null,
): string | null {
  return SETUP_ERRORS.includes(code as (typeof SETUP_ERRORS)[number])
    ? t(`audiocpp.config.errors.${code as (typeof SETUP_ERRORS)[number]}`)
    : null;
}

/** Voice IDs across every Pocket package, by state. */
export function voicesByState(
  packages: AudiocppPocketPackage[],
): Partial<Record<AudiocppVoiceState, string[]>> {
  const states: Partial<Record<AudiocppVoiceState, string[]>> = {};
  for (const item of packages)
    for (const [state, ids] of Object.entries(item.voices))
      states[state as AudiocppVoiceState] = [
        ...(states[state as AudiocppVoiceState] ?? []),
        ...(ids ?? []),
      ];
  return states;
}

/**
 * What needs the owner's attention in a folder: files left out and why, a
 * scan cut short and a config Animama will not replace. Nothing when all is well.
 */
export function FolderNotes({ scan }: { scan: AudiocppFolderScan }) {
  const { t } = useTranslation("voice");
  if (scan.skipped.length === 0 && !scan.truncated && scan.config !== "refused")
    return null;
  return (
    <div className="space-y-2 text-xs">
      {SKIP_REASONS.map((reason) => {
        const files = scan.skipped
          .filter((item) => item.reason === reason)
          .map((item) => item.file);
        return files.length > 0 ? (
          <p key={reason} className="text-muted-foreground break-all">
            {t(`audiocpp.config.skipped.${reason}`, {
              files: files.join(", "),
            })}
          </p>
        ) : null;
      })}
      {scan.truncated ? (
        <p className="text-warning">{t("audiocpp.config.truncated")}</p>
      ) : null}
      {scan.config === "refused" ? (
        <p className="text-destructive">
          {t("audiocpp.config.errors.config_refused")}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Animama's Pocket voices beside each Pocket model: a copy of the ones missing,
 * problems with the rest, and a replace of different files asked once per
 * folder (a voice Animama lacks stays different even after replacing).
 */
export function PocketVoices({
  packages,
  busy,
  onCopy,
}: {
  packages: AudiocppPocketPackage[];
  busy: boolean;
  /** Copy the voices; resolves once the new state is shown. */
  onCopy: (replace: boolean) => Promise<void>;
}) {
  const { t } = useTranslation("voice");
  const [asking, setAsking] = useState(false);
  const [replaced, setReplaced] = useState(false);
  if (packages.length === 0) return null;
  const states = voicesByState(packages);
  const names = (state: AudiocppVoiceState) =>
    (states[state] ?? []).map(pocketVoiceLabel).join(", ");
  const packageError = packages.find((item) => item.error)?.error ?? null;
  const listed = (
    state: "replaced" | "different" | "refused" | "failed",
    tone: string,
  ) =>
    states[state]?.length ? (
      <p className={tone}>
        {t(`audiocpp.config.voices.${state}`, { voices: names(state) })}
      </p>
    ) : null;

  return (
    <div className="space-y-1 text-xs">
      {listed("replaced", "")}
      {listed("different", "text-warning")}
      {listed("refused", "text-warning")}
      {listed("failed", "text-destructive")}
      {packageError ? (
        <p className="text-destructive" role="alert">
          {audiocppSetupErrorText(t, packageError) ??
            // Animama could not read its own voices (runtime or catalog).
            t("audiocpp.config.voices.sourcesFailed")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {states.missing?.length ? (
          <p className="mr-auto">
            {t("audiocpp.config.voices.missing", {
              count: states.missing.length,
            })}
          </p>
        ) : null}
        {states.different?.length && !replaced ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setAsking(true)}
          >
            {t("audiocpp.config.voices.replace")}
          </Button>
        ) : null}
        {states.missing?.length ? (
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => void onCopy(false)}
          >
            {t("audiocpp.config.voices.copy")}
          </Button>
        ) : null}
      </div>
      <ConfirmDeleteDialog
        open={asking}
        onOpenChange={(open) => !open && !busy && setAsking(false)}
        title={t("audiocpp.config.voices.replaceTitle")}
        description={t("audiocpp.config.voices.replaceDescription", {
          voices: names("different"),
        })}
        confirmLabel={t("audiocpp.config.replaceConfirm")}
        pending={busy}
        onConfirm={() =>
          void onCopy(true).finally(() => {
            setAsking(false);
            setReplaced(true);
          })
        }
      />
    </div>
  );
}
