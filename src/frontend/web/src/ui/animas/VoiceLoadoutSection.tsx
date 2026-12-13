import { useProductApiClient } from "@animama/product-ui";
import { useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useFormatters } from "@animama/product-ui/i18n";

import { usePocketTtsRuntime } from "@/hooks/usePocketTtsRuntime";
import { usePocketVoiceDownloads } from "@/hooks/usePocketVoiceDownloads";
import { DEFAULT_POCKET_VOICE } from "@/lib/speech/pocket/voice-catalog";
import { pocketVoiceLabel } from "@/lib/speech/pocket/voice-groups";
import {
  isPocketCustomVoice,
  resolvePocketVoicePreference,
} from "@/lib/speech/pocket/voice-preferences";
import { voiceCloneSampleSource } from "@/lib/speech/pocket/voice-clones";
import {
  geminiVoiceSampleSource,
  type GeminiVoice,
} from "@/lib/speech/gemini-voices";
import {
  DEFAULT_GEMINI_TTS_MODEL_ID,
  toGeminiTtsModelId,
} from "@/lib/settings/preferences";
import type { PyVoiceContent } from "@animama/runtime-contracts/api-types";
import { AUDIOCPP_VOICE_CLONE_CODEC } from "@/lib/speech/audiocpp/audiocpp-clones";
import { POCKET_VOICE_CLONE_CODEC } from "@/lib/speech/pocket/voice-clones";
import { useAnimaLoadout } from "@/query/hooks/useAnimaLoadout";
import { useRuntimeCapabilities } from "@/query/hooks/useRuntimeCapabilities";
import { useVoiceClones } from "@/query/hooks/useVoiceClones";
import { useVoiceSelection } from "@/query/mutations/useVoiceSelection";
import { VoiceCloneLibrary } from "@/ui/animas/VoiceCloneLibrary";
import {
  ContentDeleteDialog,
  type ContentToDelete,
} from "@/ui/content-delete/ContentDeleteDialog";
import { toTtsProvider, ttsProviderOffers } from "@/lib/speech/tts-provider";
import { LoadoutSectionDisclosure } from "@/ui/animas/LoadoutSectionDisclosure";
import { GeminiVoicePicker } from "@/ui/animas/GeminiVoicePicker";
import {
  AudiocppVoiceSection,
  audiocppAnimaVoice,
  type AudiocppAnimaVoice,
} from "@/ui/animas/AudiocppVoiceSection";
import { ConfirmDeleteDialog } from "@/ui/components/confirm-delete-dialog";
import {
  PocketVoicePicker,
  pocketVoiceNotProvided,
} from "@/ui/animas/PocketVoicePicker";
import { Button } from "@/ui/components/button";
import { Input } from "@/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/components/select";
import { useSettings } from "@/ui/settings/SettingsProvider";
import { SpeechLanguageNotice } from "@/ui/settings/SpeechLanguageNotice";

/** Provider product names, shown as written in every locale. */
const PROVIDER_NAMES = {
  pocket_tts: "PocketTTS",
  elevenlabs: "ElevenLabs",
  gemini: "Gemini",
  audiocpp: "audio.cpp",
} as const;

/** The clone codec a provider speaks with, for the two that clone. */
const CLONE_CODECS: Partial<Record<string, string>> = {
  pocket_tts: POCKET_VOICE_CLONE_CODEC,
  audiocpp: AUDIOCPP_VOICE_CLONE_CODEC,
};

/** A question before replacing or removing the Anima's clone of another codec. */
type CodecChange = {
  title: string;
  description: string;
  confirmLabel: string;
  /** The control that asked, which takes focus back when the question closes. */
  returnTo: string;
  run: () => Promise<void>;
};

/** Voice authoring belongs with the rest of an Anima's Loadout. */
export function VoiceLoadoutSection() {
  const { t } = useTranslation("animas");
  const [expanded, setExpanded] = useState(false);
  return (
    <LoadoutSectionDisclosure
      title={t("voices.title")}
      headingId="voice-loadout-heading"
      contentId="voice-loadout-content"
      expanded={expanded}
      onToggle={() => setExpanded((current) => !current)}
    >
      <AnimaVoicesEditor />
    </LoadoutSectionDisclosure>
  );
}

/** Read the existing flexible settings contract without discarding other voice fields. */
export function elevenLabsVoiceId(
  speech: { [key: string]: unknown } | undefined,
): string {
  const profile = speech?.elevenlabs;
  if (!profile || typeof profile !== "object" || !("primary_voice" in profile))
    return "";
  const voice = profile.primary_voice;
  return voice &&
    typeof voice === "object" &&
    "voice_id" in voice &&
    typeof voice.voice_id === "string"
    ? voice.voice_id
    : "";
}

/** The Anima's saved Gemini prebuilt voice, if any. */
export function geminiVoice(
  speech: { [key: string]: unknown } | undefined,
): string | null {
  const profile = speech?.gemini;
  if (!profile || typeof profile !== "object" || !("voice" in profile))
    return null;
  return typeof profile.voice === "string" ? profile.voice : null;
}

/** Persist choices independently of which provider is currently used for replies. */
export function AnimaVoicesEditor() {
  const apiClient = useProductApiClient();
  const { t } = useTranslation("animas");
  const formatters = useFormatters();

  const {
    animaId,
    effectivePreferences,
    animaPreferences,
    updateAnimaPreferences,
    isLoading,
    isUpdating,
  } = useSettings();
  const runtime = usePocketTtsRuntime();
  const capabilities = useRuntimeCapabilities().data;
  const geminiTts = capabilities?.gemini_tts ?? null;
  // An Anima chooses audio.cpp only while the owner's server is set (R3); an
  // Anima already on it keeps its section, which then says what is missing.
  const audiocppSupported = ttsProviderOffers(capabilities).audiocpp === true;
  const audiocppServerSet = capabilities?.audiocpp_tts?.configured === true;
  const downloads = usePocketVoiceDownloads({ enabled: true });
  const pending = useRef(false);
  const cancelCodecChange = useRef<(() => void) | null>(null);
  const [saving, setSaving] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [deletingClone, setDeletingClone] = useState<ContentToDelete | null>(
    null,
  );
  const [codecChange, setCodecChange] = useState<CodecChange | null>(null);
  const [changingCodec, setChangingCodec] = useState(false);
  const disabled = isLoading || isUpdating || saving || cloning || !animaId;
  const savedProvider = toTtsProvider(animaPreferences?.speech?.tts_provider);
  const configuredProvider = toTtsProvider(
    effectivePreferences.speech?.tts_provider,
  );
  const providerLabel =
    configuredProvider === "pocket_tts"
      ? PROVIDER_NAMES.pocket_tts
      : configuredProvider === "elevenlabs"
        ? PROVIDER_NAMES.elevenlabs
        : configuredProvider === "gemini"
          ? PROVIDER_NAMES.gemini
          : configuredProvider === "audiocpp"
            ? PROVIDER_NAMES.audiocpp
            : configuredProvider === "browser"
              ? t("voices.provider.browser")
              : null;
  const activeProvider = effectivePreferences.speech?.tts_enabled
    ? configuredProvider
    : null;
  // Legacy Animas retain the voice they already resolve, without a default row.
  const pocketVoice =
    resolvePocketVoicePreference(effectivePreferences.speech) ??
    DEFAULT_POCKET_VOICE;
  const download = downloads.availability(pocketVoice);
  const savedElevenLabs = elevenLabsVoiceId(animaPreferences?.speech);
  // An unknown saved name is spoken with the default voice, so show that one.
  const savedGeminiVoice = geminiVoice(animaPreferences?.speech);
  const selectedGeminiVoice = geminiTts
    ? (geminiTts.voices.find((voice) => voice === savedGeminiVoice) ??
      geminiTts.default_voice)
    : null;
  // Samples use the model replies are spoken with.
  const geminiModelId =
    toGeminiTtsModelId(effectivePreferences.speech?.tts_gemini_model_id) ??
    DEFAULT_GEMINI_TTS_MODEL_ID;
  const loadout = useAnimaLoadout(animaId);
  const library = useVoiceClones({
    enabled: configuredProvider === "pocket_tts",
  });
  const selectVoice = useVoiceSelection(animaId ?? "");
  const clones = library.data ?? [];
  const selectedCloneId = loadout.data?.voice_source?.catalog_item_id ?? null;
  const selectedClone = clones.find(
    (clone) => clone.item_id === selectedCloneId,
  );
  const pocketDisabled =
    disabled ||
    !loadout.data ||
    loadout.isError ||
    library.isPending ||
    library.isError;
  const selectedVoice = selectedCloneId
    ? `clone:${selectedCloneId}`
    : pocketVoice;
  // The equipped Voice content of any codec, so a switch can tell which provider it serves.
  const anyVoice = useVoiceClones({
    codec: null,
    enabled: Boolean(selectedCloneId),
  });
  const boundVoice =
    anyVoice.data?.find((item) => item.item_id === selectedCloneId) ?? null;
  const audiocppChoice = audiocppAnimaVoice(animaPreferences?.speech);

  // Where focus returns once the codec question closes (its state clears first).
  const codecReturnTo = useRef<string | null>(null);
  /** Ask before the Anima's clone, which `provider` cannot speak with, leaves it. */
  const askCodecChange = (
    provider: keyof typeof PROVIDER_NAMES,
    clone: PyVoiceContent,
    returnTo: string,
    run: () => Promise<void>,
  ) => {
    codecReturnTo.current = returnTo;
    setCodecChange({
      title: t("voices.cloneCodec.title", {
        provider: PROVIDER_NAMES[provider],
      }),
      description: t("voices.cloneCodec.description", {
        name: clone.name,
        provider: PROVIDER_NAMES[provider],
      }),
      confirmLabel: t("voices.cloneCodec.confirm"),
      returnTo,
      run,
    });
  };

  /** Remove the equipped clone of another codec, then continue. */
  const askToReplaceClone = (
    provider: keyof typeof PROVIDER_NAMES,
    run: () => Promise<void>,
  ): boolean => {
    const codec = CLONE_CODECS[provider];
    if (!codec || !boundVoice || boundVoice.codec === codec) return false;
    askCodecChange(provider, boundVoice, "anima-tts-provider", async () => {
      if (!loadout.data) throw new Error("Voice settings busy");
      await selectVoice.mutateAsync({
        clone: null,
        expectedRevision: loadout.data.revision,
      });
      await run();
    });
    return true;
  };

  const saveGeminiVoice = async (voice: GeminiVoice) => {
    if (disabled || pending.current) throw new Error("Voice settings busy");
    pending.current = true;
    setSaving(true);
    try {
      await updateAnimaPreferences({ speech: { gemini: { voice } } });
      toast.success(t("voices.gemini.saved"));
    } catch (error) {
      toast.error(t("voices.gemini.saveFailed"));
      throw error;
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const saveProvider = async (provider: string, asked = false) => {
    if (
      provider !== "pocket_tts" &&
      provider !== "elevenlabs" &&
      !(provider === "gemini" && geminiTts) &&
      !(provider === "audiocpp" && audiocppServerSet)
    )
      return;
    if (disabled || pending.current) return;
    // A clone serves one provider; switching asks before removing the other kind.
    if (
      !asked &&
      askToReplaceClone(provider, () => saveProvider(provider, true))
    )
      return;
    pending.current = true;
    setSaving(true);
    try {
      // Loadout is outside the chat route; the next chat mount reads this override.
      // Never copy the app's enable flag or the other provider's voice settings.
      await updateAnimaPreferences({ speech: { tts_provider: provider } });
      toast.success(t("voices.provider.saved"));
    } catch {
      toast.error(t("voices.provider.saveFailed"));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const savePocketVoice = async (voice: string) => {
    if (
      pocketDisabled ||
      pending.current ||
      runtime.isEncodingVoice ||
      !loadout.data
    )
      throw new Error("Voice settings busy");
    pending.current = true;
    setSaving(true);
    try {
      if (voice.startsWith("clone:")) {
        const clone = clones.find((item) => `clone:${item.item_id}` === voice);
        if (!clone)
          throw new Error(
            "This saved voice is unavailable. Refresh the library.",
          );
        await selectVoice.mutateAsync({
          clone,
          expectedRevision: loadout.data.revision,
        });
      } else {
        // Save the fallback before removing the catalog: on failure the visible
        // clone binding still wins, so we never claim a preset is selected early.
        await updateAnimaPreferences({
          speech: {
            tts_pocket_anima_voice: voice,
            tts_pocket_anima_custom_voice_available: isPocketCustomVoice(voice),
          },
        });
        if (selectedCloneId) {
          await selectVoice.mutateAsync({
            clone: null,
            expectedRevision: loadout.data.revision,
          });
        }
        const state = downloads.availability(voice);
        if (state?.status === "not_installed" || state?.status === "failed")
          downloads.install(state.assetId);
      }
    } catch (error) {
      toast.error(t("voices.pocket.selectFailed"));
      throw error;
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const saveAudiocppVoice = async (choice: AudiocppAnimaVoice) => {
    if (disabled || pending.current) throw new Error("Voice settings busy");
    pending.current = true;
    setSaving(true);
    try {
      // The whole entry is replaced, so a voice of the previous model never lingers.
      await updateAnimaPreferences({ speech: { audiocpp: choice } });
      toast.success(t("voices.audiocpp.saved"));
    } catch (error) {
      toast.error(t("voices.audiocpp.saveFailed"));
      throw error;
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const equipAudiocppClone = async (clone: PyVoiceContent | null) => {
    if (!loadout.data) throw new Error("Voice settings busy");
    const equip = async () => {
      if (!loadout.data) throw new Error("Voice settings busy");
      await selectVoice.mutateAsync({
        clone,
        expectedRevision: loadout.data.revision,
      });
    };
    // A Pocket clone in the slot is replaced only after asking.
    if (boundVoice && boundVoice.codec !== AUDIOCPP_VOICE_CLONE_CODEC) {
      await new Promise<void>((resolve, reject) => {
        askCodecChange(
          "audiocpp",
          boundVoice,
          "anima-audiocpp-voice",
          async () => {
            await equip();
            resolve();
          },
        );
        cancelCodecChange.current = () => reject(new Error("cancelled"));
      });
      return;
    }
    try {
      await equip();
    } catch (error) {
      // The section then keeps the previous voice; it reports nothing itself.
      toast.error(t("voices.cloneCodec.failed"));
      throw error;
    }
  };

  const confirmCodecChange = async () => {
    if (!codecChange) return;
    setChangingCodec(true);
    try {
      await codecChange.run();
      cancelCodecChange.current = null;
      setCodecChange(null);
    } catch {
      toast.error(t("voices.cloneCodec.failed"));
    } finally {
      setChangingCodec(false);
    }
  };

  return (
    <div className="space-y-6 px-3">
      <ConfirmDeleteDialog
        open={codecChange !== null}
        onOpenChange={(open) => {
          if (open || changingCodec) return;
          cancelCodecChange.current?.();
          cancelCodecChange.current = null;
          setCodecChange(null);
        }}
        title={codecChange?.title ?? ""}
        description={codecChange?.description ?? ""}
        confirmLabel={codecChange?.confirmLabel}
        pending={changingCodec}
        onConfirm={() => void confirmCodecChange()}
        returnFocus={() =>
          codecReturnTo.current
            ? document.getElementById(codecReturnTo.current)
            : null
        }
      />
      {/* One confirmation deletes a clone from either section that lists them. */}
      {configuredProvider === "pocket_tts" ||
      (configuredProvider === "audiocpp" && audiocppSupported) ? (
        <ContentDeleteDialog
          item={deletingClone}
          onClose={() => setDeletingClone(null)}
        />
      ) : null}
      <section
        className="space-y-2"
        aria-label={t("voices.provider.sectionLabel")}
      >
        <div className="flex items-center justify-between gap-4">
          <label
            htmlFor="anima-tts-provider"
            className="shrink-0 text-sm font-semibold"
          >
            {t("voices.provider.label")}
          </label>
          <Select
            // An inherited value stays unselected so choosing that same provider
            // still pins it to this Anima. Legacy Browser remains visible only.
            value={savedProvider === "browser" ? "" : (savedProvider ?? "")}
            onValueChange={(provider) => void saveProvider(provider)}
            disabled={disabled}
          >
            <SelectTrigger
              id="anima-tts-provider"
              aria-label={t("voices.provider.label")}
              className="w-48 min-w-0"
            >
              <SelectValue
                placeholder={
                  providerLabel
                    ? savedProvider
                      ? providerLabel
                      : t("voices.provider.appDefault", {
                          provider: providerLabel,
                        })
                    : t("voices.provider.choose")
                }
              >
                {savedProvider ? providerLabel : undefined}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="pocket_tts">
                {PROVIDER_NAMES.pocket_tts}
              </SelectItem>
              <SelectItem value="elevenlabs">
                {PROVIDER_NAMES.elevenlabs}
              </SelectItem>
              {geminiTts ? (
                <SelectItem value="gemini">{PROVIDER_NAMES.gemini}</SelectItem>
              ) : null}
              {audiocppServerSet ? (
                <SelectItem value="audiocpp">
                  {PROVIDER_NAMES.audiocpp}
                </SelectItem>
              ) : null}
            </SelectContent>
          </Select>
        </div>
        {effectivePreferences.speech?.tts_enabled !== true ? (
          <p className="text-muted-foreground text-xs">
            {t("voices.provider.speechOff")}
          </p>
        ) : null}
        <SpeechLanguageNotice
          direction="textToSpeech"
          provider={activeProvider}
        />
      </section>
      {configuredProvider === "pocket_tts" ? (
        <section
          className="space-y-3"
          aria-label={t("voices.pocket.sectionLabel")}
        >
          <ProviderHeading
            name={PROVIDER_NAMES.pocket_tts}
            active={activeProvider === "pocket_tts"}
          />
          <PocketVoicePicker
            value={selectedVoice}
            disabled={pocketDisabled || runtime.isEncodingVoice}
            unavailableSelection={
              selectedCloneId && !selectedClone
                ? t("voices.pocket.savedUnavailable")
                : undefined
            }
            onDeleteClone={(id, focus) => {
              const clone = clones.find(
                (candidate) => `clone:${candidate.item_id}` === id,
              );
              // The confirmation names this Anima if it uses the clone.
              if (clone)
                setDeletingClone({
                  itemId: clone.item_id,
                  kind: "voice",
                  name: clone.name,
                  revision: clone.revision_sha256,
                  focus,
                });
            }}
            clones={clones.map(voiceCloneSampleSource.bind(null, apiClient))}
            hasCustomVoice={runtime.hasCustomVoice}
            onSelect={savePocketVoice}
            availability={downloads.availability}
            onDownload={downloads.install}
            onRemove={downloads.remove}
            downloadBusy={downloads.busy}
            downloadBlockedReason={downloads.blockedReason}
            downloadError={downloads.error}
            retryAssetIds={downloads.retryAssetIds}
            operatorManaged={downloads.operatorManaged}
            downloadsEnded={downloads.downloadsEnded}
          />
          {!selectedCloneId &&
          pocketVoiceNotProvided(
            download,
            downloads.operatorManaged || downloads.downloadsEnded,
          ) ? (
            // Speech falls back to the default voice; nothing installs it here.
            <p role="status" className="text-muted-foreground text-xs">
              {downloads.operatorManaged
                ? t("voices.pocket.notProvided", {
                    voice: pocketVoiceLabel(pocketVoice),
                  })
                : t("voices.pocket.notDownloadable", {
                    voice: pocketVoiceLabel(pocketVoice),
                  })}
            </p>
          ) : !selectedCloneId && download?.status === "downloading" ? (
            <p role="status" className="text-muted-foreground text-xs">
              {t("voices.pocket.downloading", {
                voice: pocketVoiceLabel(pocketVoice),
                percent: formatters.number(download.progress ?? 0, {
                  style: "percent",
                }),
              })}
            </p>
          ) : !selectedCloneId && download?.status === "failed" ? (
            <p role="alert" className="text-destructive text-xs">
              {t("voices.pocket.downloadFailed", {
                voice: pocketVoiceLabel(pocketVoice),
              })}
            </p>
          ) : null}
          {library.isError || loadout.isError ? (
            <div role="alert" className="space-y-2 text-xs">
              <p className="text-destructive">
                {t("voices.pocket.libraryFailed")}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void library.refetch();
                  void loadout.refetch();
                }}
              >
                {t("actions.retry")}
              </Button>
            </div>
          ) : null}
          {selectedCloneId &&
          !selectedClone &&
          !library.isPending &&
          !library.isError ? (
            <p role="alert" className="text-destructive text-xs">
              {t("voices.pocket.selectedUnavailable")}
            </p>
          ) : null}
          <VoiceCloneLibrary
            disabled={
              isLoading || isUpdating || saving || !animaId || library.isError
            }
            onBusyChange={setCloning}
          />
        </section>
      ) : null}
      {configuredProvider === "elevenlabs" ? (
        <section
          className="space-y-3"
          aria-label={t("voices.elevenLabs.sectionLabel")}
        >
          <ProviderHeading
            name={PROVIDER_NAMES.elevenlabs}
            active={activeProvider === "elevenlabs"}
          />
          <ElevenLabsVoiceForm
            key={`${animaId}:${savedElevenLabs}`}
            savedVoiceId={savedElevenLabs}
            disabled={disabled}
            onSave={async (voiceId) => {
              if (disabled || pending.current) return;
              pending.current = true;
              setSaving(true);
              try {
                await updateAnimaPreferences({
                  speech: {
                    elevenlabs: { primary_voice: { voice_id: voiceId } },
                  },
                });
                toast.success(t("voices.elevenLabs.saved"));
              } finally {
                pending.current = false;
                setSaving(false);
              }
            }}
          />
        </section>
      ) : null}
      {configuredProvider === "audiocpp" && audiocppSupported ? (
        <section
          className="space-y-3"
          aria-label={t("voices.audiocpp.sectionLabel")}
        >
          <ProviderHeading
            name={PROVIDER_NAMES.audiocpp}
            active={activeProvider === "audiocpp"}
          />
          <AudiocppVoiceSection
            choice={audiocppChoice}
            boundCloneId={selectedCloneId}
            serverSet={audiocppServerSet}
            disabled={disabled || !loadout.data}
            onSave={saveAudiocppVoice}
            onEquipClone={equipAudiocppClone}
            onDeleteClone={(clone, focus) =>
              setDeletingClone({
                itemId: clone.item_id,
                kind: "voice",
                name: clone.name,
                revision: clone.revision_sha256,
                focus,
              })
            }
          />
        </section>
      ) : null}
      {configuredProvider === "gemini" && geminiTts ? (
        <section
          className="space-y-3"
          aria-label={t("voices.gemini.sectionLabel")}
        >
          <ProviderHeading
            name={PROVIDER_NAMES.gemini}
            active={activeProvider === "gemini"}
          />
          <GeminiVoicePicker
            value={selectedGeminiVoice ?? geminiTts.default_voice}
            voices={geminiTts.voices}
            modelId={geminiModelId}
            disabled={disabled}
            sampleSource={(voice) =>
              geminiVoiceSampleSource(apiClient, geminiModelId, voice)
            }
            onSelect={saveGeminiVoice}
          />
        </section>
      ) : null}
    </div>
  );
}

function ProviderHeading({ name, active }: { name: string; active: boolean }) {
  const { t } = useTranslation("animas");
  return (
    <div className="flex items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">{name}</h3>
      {active ? (
        <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs">
          {t("voices.provider.active")}
        </span>
      ) : null}
    </div>
  );
}

/** A keyed draft follows persisted changes while ordinary rerenders preserve typing. */
function ElevenLabsVoiceForm({
  savedVoiceId,
  disabled,
  onSave,
}: {
  savedVoiceId: string;
  disabled: boolean;
  onSave: (id: string) => Promise<void>;
}) {
  const { t } = useTranslation("animas");
  const [value, setValue] = useState(savedVoiceId);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (disabled) return;
    const id = value.trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
      setError(t("voices.elevenLabs.invalidId"));
      return;
    }
    setError(null);
    try {
      await onSave(id);
    } catch {
      setError(t("voices.elevenLabs.saveFailed"));
    }
  };
  return (
    <form onSubmit={(event) => void submit(event)} className="space-y-2">
      <label
        htmlFor="anima-elevenlabs-voice"
        className="text-muted-foreground text-xs"
      >
        {t("voices.elevenLabs.idLabel")}
      </label>
      <div className="flex items-center gap-2">
        <Input
          id="anima-elevenlabs-voice"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          disabled={disabled}
          placeholder={t("voices.elevenLabs.idPlaceholder")}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? "anima-elevenlabs-error" : undefined}
        />
        <Button
          type="submit"
          variant="outline"
          disabled={disabled || value.trim() === savedVoiceId}
        >
          {t("actions.save")}
        </Button>
      </div>
      {error ? (
        <p
          id="anima-elevenlabs-error"
          role="alert"
          className="text-destructive text-xs"
        >
          {error}
        </p>
      ) : null}
    </form>
  );
}
