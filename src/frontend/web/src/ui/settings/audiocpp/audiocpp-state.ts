import type {
  PyAudiocppModel,
  PyAudiocppServerRequest,
  PyAudiocppStatus,
} from "@animama/runtime-contracts/api-types";
import { getI18n } from "react-i18next";

import {
  apiErrorLine,
  apiErrorText,
  errorWording,
  readApiError,
} from "@/lib/errors/apiError";
import { keyOrigin } from "@/ui/settings/models/model-configuration-state";

/** The guide to running an audio.cpp server for Animama. */
export const AUDIOCPP_GUIDE_URL =
  "https://github.com/raymond-van/animama/blob/main/docs/backend/operations/local-models.md#run-an-audiocpp-server";

/** Example address for the empty field: audio.cpp's own default port. */
export const AUDIOCPP_ADDRESS_EXAMPLE = "http://127.0.0.1:8080";

/** What the owner is editing: the server's address and, on desktop, a new token. */
export type AudiocppDraft = { baseUrl: string; token: string };

export function draftFromStatus(status: PyAudiocppStatus): AudiocppDraft {
  return { baseUrl: status.base_url ?? "", token: "" };
}

/**
 * The save request for a draft, or `null` while the address is empty. The
 * saved Pocket model is kept; only the address changes here.
 */
export function audiocppRequest(
  draft: AudiocppDraft,
  status: PyAudiocppStatus,
): PyAudiocppServerRequest | null {
  const baseUrl = draft.baseUrl.trim();
  if (!baseUrl) return null;
  return { base_url: baseUrl, pocket_model_id: status.pocket_model_id ?? null };
}

/** The origin a token entered for `baseUrl` may be sent to, or `null` for no valid address. */
export function tokenOrigin(baseUrl: string | null | undefined): string | null {
  return keyOrigin(baseUrl);
}

/** A failed request's text, worded from its `audiocpp_*` or address code. */
export function audiocppErrorMessage(error: unknown): string {
  return apiErrorLine(apiErrorText(readApiError(error), "audiocpp"));
}

/** An `audiocpp_*` reason's wording, or `null` for none or an unworded one. */
export function audiocppReasonText(
  reason: string | null | undefined,
): string | null {
  return reason ? errorWording("audiocpp", reason) : null;
}

/** How the saved server looks now, as one line and its tone. */
export type AudiocppStatusLine = {
  text: string;
  tone: "ok" | "warning" | "error";
};

export function audiocppStatusLine(
  status: PyAudiocppStatus,
): AudiocppStatusLine | null {
  const t = getI18n().getFixedT(null, "voice");
  if (!status.configured) return null;
  const reason = audiocppReasonText(status.reason);
  if (reason) return { text: reason, tone: "error" };
  if (status.reachable)
    return {
      text: status.version
        ? t("audiocpp.server.connectedVersion", { version: status.version })
        : t("audiocpp.server.connected"),
      tone: "ok",
    };
  return { text: t("audiocpp.server.notAnswering"), tone: "error" };
}

/**
 * What the token state means for the owner. `managed` is true where the
 * desktop vault stores the token, so the text points at the field there and at
 * the environment variables on self-hosted web.
 */
export function audiocppTokenText(
  status: PyAudiocppStatus,
  managed: boolean,
): string {
  const t = getI18n().getFixedT(null, "voice");
  switch (status.token) {
    case "configured":
      return t("audiocpp.token.configured");
    case "other_address":
      return managed
        ? t("audiocpp.token.otherAddress")
        : t("audiocpp.token.otherAddressEnv", {
            origin: status.origin_credential_env,
          });
    case "no_origin":
      return managed
        ? t("audiocpp.token.noOrigin")
        : t("audiocpp.token.noOriginEnv", {
            origin: status.origin_credential_env,
          });
    default:
      return managed
        ? t("audiocpp.token.notSet")
        : t("audiocpp.token.notSetEnv", {
            key: status.managed_credential_env,
            origin: status.origin_credential_env,
          });
  }
}

/**
 * Whether to warn that the server takes requests from anything on this
 * computer: it listed its models although Animama sent no token. A server
 * built with `bearer_auth` answers `/health` without one but refuses the
 * model list, which shows as its `audiocpp_unauthorized` reason instead.
 */
export function warnsWithoutToken(status: PyAudiocppStatus): boolean {
  return (
    status.configured &&
    status.reachable === true &&
    !status.reason &&
    status.token !== "configured"
  );
}

/**
 * A model's name as the lists show it: the family's name and its variant,
 * which some family names already carry (BreezeTTS 2, Ming 3.0 TTS 0.5B).
 */
export function audiocppModelName(model: PyAudiocppModel): string {
  const { display_name: name, variant } = model;
  return variant && !name.includes(variant) ? `${name} ${variant}` : name;
}

/** The ISO 639-1 code of the language Animas speak under a UI Locale. */
export function speechLanguageCode(locale: string | null | undefined): string {
  if (!locale) return "en";
  return locale.split("-", 1)[0]!.toLowerCase();
}

/** A language tag such as `en`, `en-us` or `zh-Hans`, not a description. */
const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

/**
 * Whether the model may not speak `locale`'s language: its family lists
 * language tags and that one is not among them (spec D17). No warning is given
 * for a family Animama does not know, which lists none, or for one whose list
 * is not all tags ("auto", "80+ languages", language names), which cannot be
 * matched reliably.
 */
export function modelMissesLanguage(
  model: PyAudiocppModel,
  locale: string | null | undefined,
): boolean {
  const languages = model.languages ?? [];
  if (languages.length === 0) return false;
  if (!languages.every((language) => LANGUAGE_TAG.test(language))) return false;
  const code = speechLanguageCode(locale);
  return !languages.some((language) => speechLanguageCode(language) === code);
}
