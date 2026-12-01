import { useId, useRef, useState, type FormEvent } from "react";
import { Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  localeNativeName,
  type UiLocale,
} from "@animama/runtime-contracts/locale";

import type {
  PyAudiocppModel,
  PyVoiceContent,
} from "@animama/runtime-contracts/api-types";
import {
  AUDIOCPP_VOICE_CLONE_CODEC,
  prepareAudiocppClone,
} from "@/lib/speech/audiocpp/audiocpp-clones";
import type { PreparedVoiceClone } from "@/lib/speech/pocket/voice-clones";
import { ContentSaveApiError } from "@/lib/content/contentSaveErrors";
import { failureLine } from "@/lib/errors/apiError";
import { conversationLocale } from "@/lib/speech/speech-language";
import {
  useAudiocppModels,
  useAudiocppVoices,
} from "@/query/hooks/useAudiocpp";
import { useVoiceClones } from "@/query/hooks/useVoiceClones";
import { useVoiceCloneActions } from "@/query/mutations/useVoiceCloneActions";
import { Button } from "@/ui/components/button";
import { Input } from "@/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/components/select";
import { Textarea } from "@/ui/components/textarea";
import type { DeleteFocusTargets } from "@/ui/components/useDeleteReturnFocus";
import {
  audiocppErrorMessage,
  audiocppModelName,
  audiocppReasonText,
  modelMissesLanguage,
} from "@/ui/settings/audiocpp/audiocpp-state";

/** An Anima's audio.cpp setting, `speech.audiocpp` (plan P11). */
export type AudiocppAnimaVoice = {
  model_id: string;
  voice?: { kind: "builtin"; id: string } | { kind: "clone" };
};

/** The Anima's `speech.audiocpp` setting, if it names a model. */
export function audiocppAnimaVoice(
  speech: { [key: string]: unknown } | undefined,
): AudiocppAnimaVoice | null {
  const value = speech?.audiocpp;
  if (!value || typeof value !== "object") return null;
  const modelId = (value as { model_id?: unknown }).model_id;
  if (typeof modelId !== "string" || !modelId) return null;
  const voice = (value as { voice?: unknown }).voice;
  if (voice && typeof voice === "object") {
    const kind = (voice as { kind?: unknown }).kind;
    const id = (voice as { id?: unknown }).id;
    if (kind === "builtin" && typeof id === "string")
      return { model_id: modelId, voice: { kind, id } };
    if (kind === "clone") return { model_id: modelId, voice: { kind } };
  }
  return { model_id: modelId };
}

/** Whether a clone carries the transcript a model such as Qwen3-TTS needs. */
export function cloneHasTranscript(clone: PyVoiceContent): boolean {
  return (
    clone.files?.some((file) => file.role === "reference_transcript") ?? false
  );
}

const MODEL_VOICE = "model";
const MODEL_TRIGGER_ID = "anima-audiocpp-model";
const CLONES_HEADING_ID = "anima-audiocpp-clones";
const SECTION_ID = "anima-audiocpp-section";

/**
 * Where focus goes once a clone is deleted: the clone list if clones remain,
 * else the model picker if it is enabled, else the section itself.
 */
function focusAfterDelete(): HTMLElement | null {
  const trigger = document.getElementById(MODEL_TRIGGER_ID);
  return (
    document.getElementById(CLONES_HEADING_ID) ??
    (trigger && !trigger.hasAttribute("disabled") ? trigger : null) ??
    document.getElementById(SECTION_ID)
  );
}

/** The voice choice's select value. */
function voiceValue(
  choice: AudiocppAnimaVoice | null,
  boundClone: PyVoiceContent | null,
): string {
  if (!choice?.voice) return MODEL_VOICE;
  if (choice.voice.kind === "builtin") return `builtin:${choice.voice.id}`;
  return boundClone ? `clone:${boundClone.item_id}` : "";
}

/**
 * The audio.cpp part of an Anima's voice (spec #962 R3–R5): one of the
 * server's models and one of its voices, a cloned voice, or the model's own.
 * Animama recommends no model. A clone is the Anima's equipped Voice content;
 * equipping it replaces a Pocket clone after asking.
 */
export function AudiocppVoiceSection({
  choice,
  boundCloneId,
  serverSet,
  disabled,
  onSave,
  onEquipClone,
  onDeleteClone,
}: {
  choice: AudiocppAnimaVoice | null;
  /** The Voice content in the Anima's voice slot, of any codec. */
  boundCloneId: string | null;
  /** Whether the owner's server is set; without one the section says so and asks it nothing. */
  serverSet: boolean;
  disabled: boolean;
  onSave: (choice: AudiocppAnimaVoice) => Promise<void>;
  /** Equip an audio.cpp clone (or remove the slot's content with `null`). */
  onEquipClone: (clone: PyVoiceContent | null) => Promise<void>;
  /** Open a clone's delete confirmation, returning focus as `focus` says. */
  onDeleteClone: (clone: PyVoiceContent, focus: DeleteFocusTargets) => void;
}) {
  const { t, i18n } = useTranslation("animas");
  const modelsQuery = useAudiocppModels(serverSet);
  // A disabled query keeps its cached list, so a forgotten server's models
  // must not stay on offer.
  const modelsData = serverSet ? modelsQuery.data : undefined;
  const models = modelsData?.models ?? [];
  const model = models.find((item) => item.id === choice?.model_id) ?? null;
  const voices = useAudiocppVoices(model?.id ?? null, Boolean(model));
  const library = useVoiceClones({ codec: AUDIOCPP_VOICE_CLONE_CODEC });
  const clones = library.data ?? [];
  const boundClone =
    clones.find((clone) => clone.item_id === boundCloneId) ?? null;
  // Animas speak the UI Locale's language (ADR 0024), English by default.
  const language: UiLocale = conversationLocale(i18n.resolvedLanguage) ?? "en";

  const saveModel = async (modelId: string) => {
    const next = models.find((item) => item.id === modelId);
    if (!next) return;
    // A built-in voice of another model may not exist here; a clone still
    // applies where the model clones and has the transcript it needs.
    const keepClone =
      choice?.voice?.kind === "clone" &&
      next.clone &&
      (next.reference_text !== "required" ||
        (boundClone !== null && cloneHasTranscript(boundClone)));
    await onSave(
      keepClone
        ? { model_id: modelId, voice: { kind: "clone" } }
        : { model_id: modelId },
    );
  };

  const saveVoice = async (value: string) => {
    if (!model) return;
    if (value === MODEL_VOICE) {
      await onSave({ model_id: model.id });
    } else if (value.startsWith("builtin:")) {
      await onSave({
        model_id: model.id,
        voice: { kind: "builtin", id: value.slice("builtin:".length) },
      });
    } else if (value.startsWith("clone:")) {
      const clone = clones.find((item) => `clone:${item.item_id}` === value);
      if (!clone) return;
      if (clone.item_id !== boundCloneId) await onEquipClone(clone);
      await onSave({ model_id: model.id, voice: { kind: "clone" } });
    }
  };

  return (
    <div id={SECTION_ID} tabIndex={-1} className="space-y-3 outline-none">
      {!serverSet ? (
        <p role="alert" className="text-destructive text-xs">
          {audiocppReasonText("audiocpp_server_not_set")}
        </p>
      ) : null}
      {modelsQuery.isError ? (
        <p role="alert" className="text-destructive text-xs">
          {audiocppErrorMessage(modelsQuery.error)}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="anima-audiocpp-model" className="text-sm">
          {t("voices.audiocpp.model")}
        </label>
        <Select
          value={model?.id ?? ""}
          // The parent reports a failed save; a dismissed confirmation is none.
          onValueChange={(value) => void saveModel(value).catch(() => {})}
          disabled={disabled || !modelsData}
        >
          <SelectTrigger
            id={MODEL_TRIGGER_ID}
            aria-label={t("voices.audiocpp.model")}
            className="w-56 min-w-0"
          >
            <SelectValue placeholder={t("voices.audiocpp.chooseModel")} />
          </SelectTrigger>
          <SelectContent>
            {models.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {audiocppModelName(item)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {choice && !model && modelsData ? (
        <p role="alert" className="text-destructive text-xs">
          {t("voices.audiocpp.modelGone", { model: choice.model_id })}
        </p>
      ) : null}
      {modelsData && models.length === 0 ? (
        <p className="text-muted-foreground text-xs">
          {t("voices.audiocpp.noModels")}
        </p>
      ) : null}
      {model && modelMissesLanguage(model, language) ? (
        <p className="text-warning text-xs">
          {t("voices.audiocpp.languageNotice", {
            model: audiocppModelName(model),
            language: localeNativeName(language),
          })}
        </p>
      ) : null}
      {model ? (
        <VoiceChoice
          model={model}
          voices={voices.data?.voices ?? []}
          clones={clones}
          value={voiceValue(choice, boundClone)}
          disabled={disabled || voices.isPending}
          onChange={(value) => void saveVoice(value).catch(() => {})}
        />
      ) : null}
      {model && voices.isError ? (
        <p role="alert" className="text-destructive text-xs">
          {audiocppErrorMessage(voices.error)}
        </p>
      ) : null}
      {model &&
      choice?.voice?.kind === "clone" &&
      !boundClone &&
      !library.isPending ? (
        <p role="alert" className="text-destructive text-xs">
          {t("voices.audiocpp.cloneMissing")}
        </p>
      ) : null}
      {clones.length > 0 ? (
        <AudiocppCloneList
          clones={clones}
          disabled={disabled}
          onDelete={onDeleteClone}
        />
      ) : null}
      {model?.clone ? (
        <AudiocppCloneForm
          disabled={disabled}
          transcriptRequired={model.reference_text === "required"}
        />
      ) : null}
    </div>
  );
}

/**
 * The owner's audio.cpp clones, whatever model this Anima uses, each with a
 * delete button that opens the shared confirmation (which names the Animas
 * that use it).
 */
function AudiocppCloneList({
  clones,
  disabled,
  onDelete,
}: {
  clones: PyVoiceContent[];
  disabled: boolean;
  onDelete: (clone: PyVoiceContent, focus: DeleteFocusTargets) => void;
}) {
  const { t } = useTranslation("animas");
  return (
    <section
      className="space-y-1"
      aria-label={t("voices.picker.clonesHeading")}
    >
      <h4
        id={CLONES_HEADING_ID}
        tabIndex={-1}
        className="text-sm font-medium outline-none"
      >
        {t("voices.picker.clonesHeading")}
      </h4>
      <ul className="divide-border divide-y">
        {clones.map((clone) => (
          <li
            key={clone.item_id}
            className="flex items-center justify-between gap-2 py-1"
          >
            <span className="min-w-0 truncate text-sm">{clone.name}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-destructive hover:text-destructive"
              aria-label={t("voices.picker.delete", { name: clone.name })}
              disabled={disabled}
              onClick={(event) => {
                const opener = event.currentTarget;
                onDelete(clone, {
                  kept: () =>
                    opener.isConnected ? opener : focusAfterDelete(),
                  deleted: focusAfterDelete,
                });
              }}
            >
              <Trash2 className="size-4" />
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The model's own voice, its voices on the server, and the owner's audio.cpp clones. */
function VoiceChoice({
  model,
  voices,
  clones,
  value,
  disabled,
  onChange,
}: {
  model: PyAudiocppModel;
  voices: string[];
  clones: PyVoiceContent[];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation("animas");
  const needsTranscript = model.reference_text === "required";
  return (
    <div className="flex items-center justify-between gap-4">
      <label htmlFor="anima-audiocpp-voice" className="text-sm">
        {t("voices.audiocpp.voice")}
      </label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          id="anima-audiocpp-voice"
          aria-label={t("voices.audiocpp.voice")}
          className="w-56 min-w-0"
        >
          <SelectValue placeholder={t("voices.audiocpp.chooseVoice")} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={MODEL_VOICE}>
            {t("voices.audiocpp.modelVoice")}
          </SelectItem>
          {voices.map((voice) => (
            <SelectItem key={voice} value={`builtin:${voice}`}>
              {voice}
            </SelectItem>
          ))}
          {model.clone
            ? clones.map((clone) => (
                <SelectItem
                  key={clone.item_id}
                  value={`clone:${clone.item_id}`}
                  // Qwen3-TTS and others need the recording's transcript.
                  disabled={needsTranscript && !cloneHasTranscript(clone)}
                >
                  {needsTranscript && !cloneHasTranscript(clone)
                    ? t("voices.audiocpp.cloneNeedsTranscript", {
                        name: clone.name,
                      })
                    : t("voices.audiocpp.clone", { name: clone.name })}
                </SelectItem>
              ))
            : null}
        </SelectContent>
      </Select>
    </div>
  );
}

/**
 * Save a recording as an audio.cpp clone: the browser writes a short WAV
 * reference from it, kept with the typed transcript and the original.
 */
function AudiocppCloneForm({
  disabled,
  transcriptRequired,
}: {
  disabled: boolean;
  transcriptRequired: boolean;
}) {
  const { t } = useTranslation("animas");
  const formId = useId();
  const actions = useVoiceCloneActions();
  const input = useRef<HTMLInputElement>(null);
  const prepared = useRef<PreparedVoiceClone | null>(null);
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [transcript, setTranscript] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const missingTranscript = transcriptRequired && !transcript.trim();

  const reset = () => {
    prepared.current = null;
    setError(null);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (disabled || busy || !file || missingTranscript) return;
    setBusy(true);
    setError(null);
    try {
      prepared.current ??= await prepareAudiocppClone({
        name,
        file,
        transcript,
      });
      await actions.saveVoiceClone.mutateAsync(prepared.current);
      prepared.current = null;
      setName("");
      setFile(null);
      setTranscript("");
      if (input.current) input.current.value = "";
      toast.success(t("voices.audiocpp.cloneSaved"));
    } catch (cause) {
      setError(
        cause instanceof ContentSaveApiError
          ? cause.message
          : failureLine(cause, t("voices.audiocpp.cloneSaveFailed")),
      );
    } finally {
      setBusy(false);
    }
  };

  const locked = disabled || busy;
  // The same name field and upload control as Pocket voice cloning.
  return (
    <form className="space-y-2 pt-2" onSubmit={(event) => void save(event)}>
      <h4 className="text-sm font-medium">{t("voices.audiocpp.newClone")}</h4>
      <p className="text-muted-foreground text-xs">
        {t("voices.audiocpp.cloneHelp")}
      </p>
      <Input
        aria-label={t("voices.audiocpp.cloneName")}
        placeholder={t("voices.cloning.namePlaceholder")}
        value={name}
        maxLength={120}
        disabled={locked}
        onChange={(event) => {
          reset();
          setName(event.target.value);
        }}
      />
      <label
        htmlFor={`${formId}-transcript`}
        className="text-muted-foreground block text-xs"
      >
        {transcriptRequired
          ? t("voices.audiocpp.transcriptRequired")
          : t("voices.audiocpp.transcriptOptional")}
      </label>
      <Textarea
        id={`${formId}-transcript`}
        value={transcript}
        rows={3}
        disabled={locked}
        onChange={(event) => {
          reset();
          setTranscript(event.target.value);
        }}
      />
      {error ? (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={locked}
          onClick={() => input.current?.click()}
        >
          {file ? t("voices.cloning.change") : t("voices.cloning.upload")}
        </Button>
        <span
          className="text-muted-foreground min-w-0 flex-1 truncate text-xs"
          title={file?.name}
        >
          {file?.name}
        </span>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={locked || !file || missingTranscript}
        >
          {busy
            ? t("voices.audiocpp.cloneSaving")
            : t("voices.audiocpp.cloneSave")}
        </Button>
        <input
          ref={input}
          type="file"
          accept=".wav,.mp3,.ogg,audio/wav,audio/mpeg,audio/ogg"
          className="hidden"
          aria-label={t("voices.cloning.fileLabel")}
          onChange={(event) => {
            const next = event.currentTarget.files?.[0];
            // Clear the input so choosing the same file again still reports it.
            event.currentTarget.value = "";
            if (next) {
              reset();
              setFile(next);
            }
          }}
        />
      </div>
    </form>
  );
}
