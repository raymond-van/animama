import { useEffect, useId, useState } from "react";
import { ExternalLink } from "lucide-react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useFormatters } from "@animama/product-ui/i18n";
import {
  localeNativeName,
  type UiLocale,
} from "@animama/runtime-contracts/locale";

import type {
  PyAudiocppModel,
  PyAudiocppStatus,
} from "@animama/runtime-contracts/api-types";
import { conversationLocale } from "@/lib/speech/speech-language";
import { cn } from "@/lib/utils";
import { useRuntimePlatform } from "@/platform/RuntimePlatformProvider";
import {
  useAudiocppModels,
  useAudiocppStatus,
} from "@/query/hooks/useAudiocpp";
import { useRuntimeCapabilities } from "@/query/hooks/useRuntimeCapabilities";
import {
  useClearAudiocppServer,
  useInvalidateAudiocpp,
  useUpdateAudiocppServer,
} from "@/query/mutations/useAudiocppServer";
import { Button } from "@/ui/components/button";
import { Input } from "@/ui/components/input";
import { Label } from "@/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/components/select";
import { useDesktopCredentialsAvailable } from "@/ui/settings/DesktopCredentialsPanel";
import {
  applyCredentialChanges,
  credentialFailureMessage,
} from "@/ui/settings/desktop-credential-state";
import type {
  CredentialStatus,
  CredentialsBridge,
} from "../../../../../shared/desktop-runtime";
import { credentialTarget } from "../../../../../shared/desktop-runtime";

import {
  AUDIOCPP_ADDRESS_EXAMPLE,
  AUDIOCPP_GUIDE_URL,
  audiocppErrorMessage,
  audiocppModelName,
  audiocppReasonText,
  audiocppRequest,
  audiocppStatusLine,
  audiocppTokenText,
  draftFromStatus,
  modelMissesLanguage,
  tokenOrigin,
  warnsWithoutToken,
  type AudiocppDraft,
} from "./audiocpp-state";

/** Why the vault did not store or delete the token, from main's status. */
function vaultFailureReason(error: unknown, env: string): string | null {
  const statuses = (error as { statuses?: CredentialStatus[] }).statuses ?? [];
  const status = statuses.find((item) => credentialTarget(item) === env);
  return status ? credentialFailureMessage(status) : null;
}

/** **audio.cpp guide**: how to run and secure a server, in the browser. */
export function AudiocppGuideLink({ className }: { className?: string }) {
  const { t } = useTranslation("voice");
  return (
    <a
      href={AUDIOCPP_GUIDE_URL}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "text-foreground decoration-foreground/40 hover:decoration-foreground focus-visible:ring-ring inline-flex items-center gap-1 rounded-sm text-xs font-medium underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none",
        className,
      )}
    >
      {t("audiocpp.server.guide")}
      <ExternalLink className="size-3" aria-hidden />
      <span className="sr-only"> {t("audiocpp.server.opensInBrowser")}</span>
    </a>
  );
}

/** A family's licence and whether it allows commercial use. */
function licenceText(
  t: TFunction<"voice">,
  licence: NonNullable<PyAudiocppModel["licence"]>,
): string {
  const name = licence.name;
  switch (licence.commercial) {
    case "yes":
      return t("audiocpp.models.licence.yes", { name });
    case "no":
      return t("audiocpp.models.licence.no", { name });
    case "conditional":
      return t("audiocpp.models.licence.conditional", { name });
    default:
      return t("audiocpp.models.licence.unclear", { name });
  }
}

/** One server model with what Animama knows of its family. */
function ModelRow({ model }: { model: PyAudiocppModel }) {
  const { t, i18n } = useTranslation("voice");
  const { t: tAnimas } = useTranslation("animas");
  const formatters = useFormatters();
  // Animas speak the UI Locale's language (ADR 0024), English by default.
  const language: UiLocale = conversationLocale(i18n.resolvedLanguage) ?? "en";
  const facts = [
    model.languages && model.languages.length > 0
      ? t("audiocpp.models.languages", {
          languages: model.languages.join(", "),
        })
      : null,
    model.streaming
      ? t("audiocpp.models.streams")
      : t("audiocpp.models.speaksWhenDone"),
    model.confirmed_style ? t("audiocpp.models.followsTone") : null,
    model.measured_memory_gb != null
      ? t("audiocpp.models.memory", {
          gb: formatters.number(model.measured_memory_gb, {
            maximumFractionDigits: 2,
          }),
        })
      : null,
    model.licence ? licenceText(t, model.licence) : null,
  ].filter(Boolean);
  return (
    <li className="space-y-0.5 py-1.5">
      <p className="text-sm">
        {audiocppModelName(model)}{" "}
        <span className="text-muted-foreground font-mono text-xs">
          {model.id}
        </span>
      </p>
      <p className="text-muted-foreground text-xs">{facts.join(" · ")}</p>
      {modelMissesLanguage(model, language) ? (
        <p className="text-warning text-xs">
          {tAnimas("voices.audiocpp.languageNotice", {
            model: audiocppModelName(model),
            language: localeNativeName(language),
          })}
        </p>
      ) : null}
    </li>
  );
}

/**
 * Which of the server's Pocket models Pocket TTS speaks through (spec R2,
 * P14): the only one, or the one the owner chooses when there are several.
 * Without one, or with the chosen one gone, Pocket TTS speaks in the browser.
 */
function PocketModelChoice({
  status,
  pocketModels,
}: {
  status: PyAudiocppStatus;
  pocketModels: PyAudiocppModel[];
}) {
  const { t } = useTranslation("voice");
  const update = useUpdateAudiocppServer();
  const chosenId = status.pocket_model_id ?? null;
  const current =
    chosenId !== null
      ? pocketModels.find((model) => model.id === chosenId)
      : pocketModels.length === 1
        ? pocketModels[0]
        : undefined;
  const choosable = pocketModels.length > 1 || (chosenId !== null && !current);
  const reason = audiocppReasonText(status.pocket_reason);
  const choose = async (modelId: string) => {
    if (!status.base_url || modelId === chosenId) return;
    try {
      await update.mutateAsync({
        base_url: status.base_url,
        pocket_model_id: modelId,
      });
      toast.success(t("audiocpp.pocket.saved"));
    } catch (error) {
      toast.error(audiocppErrorMessage(error));
    }
  };
  return (
    <section className="space-y-1 pt-2">
      <h4 className="text-sm font-medium">{t("audiocpp.pocket.title")}</h4>
      {choosable && pocketModels.length > 0 ? (
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="audiocpp-pocket-model" className="text-sm">
            {t("audiocpp.pocket.model")}
          </label>
          <Select
            value={current?.id ?? ""}
            onValueChange={(value) => void choose(value)}
            disabled={update.isPending}
          >
            <SelectTrigger
              id="audiocpp-pocket-model"
              aria-label={t("audiocpp.pocket.model")}
              className="w-56 min-w-0"
            >
              <SelectValue placeholder={t("audiocpp.pocket.choose")} />
            </SelectTrigger>
            <SelectContent>
              {pocketModels.map((model) => (
                <SelectItem key={model.id} value={model.id}>
                  {audiocppModelName(model)}{" "}
                  <span className="text-muted-foreground font-mono text-xs">
                    {model.id}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      {current ? (
        <>
          <p className="text-muted-foreground text-xs" role="status">
            {t("audiocpp.pocket.speaksWith", {
              model: audiocppModelName(current),
            })}
          </p>
          <p className="text-muted-foreground text-xs">
            {t("audiocpp.pocket.voices")} <AudiocppGuideLink />
          </p>
        </>
      ) : reason ? (
        <p className="text-warning text-xs" role="status">
          {reason}
        </p>
      ) : null}
    </section>
  );
}

/** The models the server reports, as the owner picks among them per Anima. */
function ServerModels({ status }: { status: PyAudiocppStatus }) {
  const { t } = useTranslation("voice");
  // A reason means the probe's model list already failed; the status line says why.
  const reachable =
    status.configured && status.reachable === true && !status.reason;
  const models = useAudiocppModels(reachable);
  if (!reachable) return null;
  if (models.isError)
    return (
      <p className="text-muted-foreground text-xs" role="status">
        {audiocppErrorMessage(models.error)}
      </p>
    );
  if (!models.data) return null;
  const listed = models.data.models;
  return (
    <>
      <PocketModelChoice
        status={status}
        pocketModels={models.data.pocket_models}
      />
      <section className="space-y-1 pt-2">
        <h4 className="text-sm font-medium">{t("audiocpp.models.title")}</h4>
        {listed.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            {t("audiocpp.models.empty")}
          </p>
        ) : (
          <>
            <p className="text-muted-foreground text-xs">
              {t("audiocpp.models.choosePerAnima")}
            </p>
            <ul className="divide-border divide-y">
              {listed.map((model) => (
                <ModelRow key={model.id} model={model} />
              ))}
            </ul>
          </>
        )}
      </section>
    </>
  );
}

/**
 * App Settings → Voice → audio.cpp: the address of the owner's audio.cpp
 * server on this computer and, on desktop, an optional token saved in the
 * encrypted vault for that address's origin (spec #962 R1, D21). Self-hosted
 * web names the two environment variables instead. Animama never starts,
 * builds or downloads anything for the server.
 */
export function AudiocppServerSettings({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation("voice");
  const { t: tModels } = useTranslation("models");
  const formId = useId();
  const platform = useRuntimePlatform();
  const bridge: CredentialsBridge | undefined =
    platform.kind === "desktop"
      ? platform.desktopBridge.credentials
      : undefined;
  const managedKeys = useDesktopCredentialsAvailable();
  const offered = useRuntimeCapabilities().data?.audiocpp_tts != null;
  const status = useAudiocppStatus(offered);
  const update = useUpdateAudiocppServer();
  const clear = useClearAudiocppServer();
  const invalidate = useInvalidateAudiocpp();
  const [draft, setDraft] = useState<AudiocppDraft | null>(null);
  const [saving, setSaving] = useState(false);

  // Start from the saved settings once they load; later refetches keep edits.
  useEffect(() => {
    if (status.data && !draft) setDraft(draftFromStatus(status.data));
  }, [draft, status.data]);

  if (!offered) return null;
  if (status.isError)
    return (
      <p className="text-muted-foreground py-3 text-sm" role="status">
        {t("audiocpp.server.loadFailed")}
      </p>
    );
  if (!status.data || !draft) return null;

  const saved = status.data;
  const request = audiocppRequest(draft, saved);
  const newToken = draft.token.trim();
  const busy = disabled || saving;
  const line = audiocppStatusLine(saved);
  const vault = managedKeys && bridge ? bridge : null;
  const change = (patch: Partial<AudiocppDraft>) =>
    setDraft((current) => (current ? { ...current, ...patch } : current));

  const removeToken = async (): Promise<boolean> => {
    if (!vault) return false;
    try {
      await applyCredentialChanges(vault, [
        { connection: saved.managed_credential_env },
      ]);
      return true;
    } catch (error) {
      const reason = vaultFailureReason(error, saved.managed_credential_env);
      toast.error(
        reason
          ? t("audiocpp.token.notRemovedReason", { reason })
          : t("audiocpp.token.notRemoved"),
      );
      return false;
    } finally {
      await invalidate();
    }
  };

  const save = async () => {
    if (!request || busy) return;
    setSaving(true);
    let next: PyAudiocppStatus;
    try {
      next = await update.mutateAsync(request);
    } catch (error) {
      toast.error(audiocppErrorMessage(error));
      setSaving(false);
      return;
    }
    try {
      const origin = tokenOrigin(next.base_url);
      if (vault && newToken && origin) {
        // The token goes only to the origin it was entered for.
        await applyCredentialChanges(vault, [
          { connection: next.managed_credential_env, value: newToken, origin },
        ]);
        await invalidate();
      }
      toast.success(t("audiocpp.server.saved"));
      setDraft(draftFromStatus(next));
    } catch (error) {
      const reason = vaultFailureReason(error, next.managed_credential_env);
      toast.error(
        reason
          ? t("audiocpp.token.notStoredReason", { reason })
          : t("audiocpp.token.notStored"),
      );
    } finally {
      setSaving(false);
    }
  };

  const forget = async () => {
    if (busy) return;
    setSaving(true);
    try {
      await clear.mutateAsync();
    } catch (error) {
      toast.error(audiocppErrorMessage(error));
      setSaving(false);
      return;
    }
    // The token stays useless without its server, so it goes too.
    if (vault && saved.token !== "not_set") await removeToken();
    toast.success(t("audiocpp.server.forgotten"));
    setDraft({ baseUrl: "", token: "" });
    setSaving(false);
  };

  return (
    <div className="flex flex-col gap-3 py-1">
      <p className="text-muted-foreground text-xs">
        {t("audiocpp.server.description")} <AudiocppGuideLink />
      </p>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="space-y-2">
          <Label htmlFor={`${formId}-url`}>
            {t("audiocpp.server.address")}
          </Label>
          <Input
            id={`${formId}-url`}
            value={draft.baseUrl}
            placeholder={AUDIOCPP_ADDRESS_EXAMPLE}
            inputMode="url"
            autoComplete="off"
            disabled={busy}
            onChange={(event) => change({ baseUrl: event.target.value })}
          />
          <p className="text-muted-foreground text-xs">
            {t("audiocpp.server.addressHelp")}
          </p>
        </div>
        {vault ? (
          <div className="space-y-2">
            <Label htmlFor={`${formId}-token`}>
              {t("audiocpp.token.label")}{" "}
              <span className="text-muted-foreground font-normal">
                {tModels("optional")}
              </span>
            </Label>
            <Input
              id={`${formId}-token`}
              type="password"
              autoComplete="off"
              value={draft.token}
              placeholder={
                saved.token === "configured"
                  ? t("audiocpp.token.replacePlaceholder")
                  : ""
              }
              disabled={busy}
              onChange={(event) => change({ token: event.target.value })}
            />
            <p className="text-muted-foreground text-xs">
              {t("audiocpp.token.encrypted")}
            </p>
          </div>
        ) : null}
        {line ? (
          <p
            role="status"
            className={cn(
              "text-xs",
              line.tone === "ok" ? "text-muted-foreground" : "text-destructive",
            )}
          >
            {line.text}
          </p>
        ) : null}
        {saved.configured ? (
          <p className="text-muted-foreground text-xs">
            {audiocppTokenText(saved, vault !== null)}
          </p>
        ) : null}
        {warnsWithoutToken(saved) ? (
          <p className="text-warning text-xs">
            {t("audiocpp.server.noTokenWarning")}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {saved.configured ? (
            <Button
              type="button"
              variant="destructive"
              className="mr-auto"
              disabled={busy}
              onClick={() => void forget()}
            >
              {t("audiocpp.server.forget")}
            </Button>
          ) : null}
          {vault && saved.token !== "not_set" ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void removeToken()}
            >
              {t("audiocpp.token.remove")}
            </Button>
          ) : null}
          <Button type="submit" disabled={busy || !request}>
            {saving ? tModels("actions.saving") : tModels("actions.save")}
          </Button>
        </div>
      </form>
      <ServerModels status={saved} />
    </div>
  );
}
