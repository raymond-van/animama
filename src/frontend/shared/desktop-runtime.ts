/**
 * Public IPC contracts contain status only; credentials and host paths stay in
 * main. Built-in provider keys, in the order App Settings → API Keys lists them.
 */
export const credentialProviders = [
  "openai",
  "anthropic",
  "elevenlabs",
  "gemini",
] as const;
export type CredentialProvider = (typeof credentialProviders)[number];
/**
 * Environment name the backend reads for a model connection's managed key
 * (`ANIMAMA_CONNECTION_<ID>_API_KEY`); main stores at most
 * `maxConnectionCredentials` of them.
 */
export const connectionCredentialPattern =
  /^ANIMAMA_CONNECTION_[A-Z0-9_]{1,64}_API_KEY$/u;
export const maxConnectionCredentials = 32;
/**
 * The variable a connection key's origin travels under, beside the key:
 * `ANIMAMA_CONNECTION_<NAME>_ORIGIN` for `ANIMAMA_CONNECTION_<NAME>_API_KEY`.
 */
export function connectionOriginVariable(connection: string): string {
  return connection.replace(/_API_KEY$/u, "_ORIGIN");
}
/**
 * The origin (`scheme://host[:port]`) of an http(s) URL as `URL.origin` gives
 * it, or `null` for anything else. A connection key is saved with the origin
 * of its address, and the backend sends it nowhere else.
 */
export function httpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}
/** Largest renderer batch: every provider plus several connection keys. */
export const maxCredentialChanges = 8;
type CredentialState = {
  configured: boolean;
  updatedAt: string | null;
  restartRequired: boolean;
  error?: string;
};
export type ProviderCredentialStatus = CredentialState & {
  provider: CredentialProvider;
};
/** A saved model-connection key, named by its environment variable. */
export type ConnectionCredentialStatus = CredentialState & {
  connection: string;
};
export type CredentialStatus =
  | ProviderCredentialStatus
  | ConnectionCredentialStatus;
/** Narrow a status to a built-in provider key. */
export function isProviderCredential(
  status: CredentialStatus,
): status is ProviderCredentialStatus {
  return "provider" in status;
}
export type RuntimeStage =
  | "validating"
  | "vault"
  | "application"
  | "database"
  | "migrations"
  | "backend";
export type RuntimeStatus =
  | { state: "external" }
  | { state: "starting"; stage: RuntimeStage }
  | { state: "ready"; origin: string }
  | { state: "error"; code: string; backup?: string }
  | { state: "stopping" }
  | { state: "updating" }
  | { state: "stopped" };
export type RuntimeBridge = {
  status(): Promise<RuntimeStatus>;
  retry(): Promise<void>;
  openLogs(): Promise<void>;
  openBackups(): Promise<void>;
  quit(): Promise<void>;
  /**
   * The owner's Continue when startup stops with
   * `unprotected_storage_consent_required` (Linux without a secret store):
   * save keys without system protection and carry on starting.
   */
  acceptUnprotectedStorage(): Promise<void>;
  onStatus(callback: (status: RuntimeStatus) => void): () => void;
};
/**
 * What protects saved keys: the operating system's secret store, or, on a
 * Linux desktop without one, only the vault file's permissions.
 */
export type CredentialStorage = { protection: "system" | "unprotected" };
/**
 * One key change in a batch, for a built-in provider or a model connection;
 * an omitted value removes the saved key. A connection key is saved with the
 * origin (`scheme://host[:port]`) of the address it was entered for; the
 * backend sends it nowhere else.
 */
export type CredentialChange =
  | { provider: CredentialProvider; value?: string }
  | { connection: string; value?: string; origin?: string };
/** The provider name or connection variable a change or status refers to. */
export function credentialTarget(
  item: CredentialChange | CredentialStatus,
): string {
  return "provider" in item ? item.provider : item.connection;
}
export type CredentialsBridge = {
  /** Every provider's status, then each saved or failed connection key. */
  list(): Promise<CredentialStatus[]>;
  /**
   * Save or remove several keys and apply them to the running backend without
   * a restart. Returns every status; failed entries carry their own `error`.
   */
  apply(changes: CredentialChange[]): Promise<CredentialStatus[]>;
  /** How saved keys are protected, for a notice where keys are entered. */
  storage(): Promise<CredentialStorage>;
};
export const featurePackIds = ["expanded-included-content"] as const;
export type FeaturePackId = (typeof featurePackIds)[number];
export type FeaturePackStatus = {
  id: FeaturePackId;
  state:
    | "not_installed"
    | "downloading"
    | "verifying"
    | "installing"
    | "installed"
    | "failed"
    | "update_available";
  available: boolean;
  version?: string;
  activeVersion?: string;
  hasInstalledFiles?: boolean;
  assetVersion?: string;
  downloadBytes?: number;
  installedBytes?: number;
  minimumFreeBytes?: number;
  transferredBytes?: number;
  progress?: number;
  error?: string;
  blockers?: { kind: string; id: string; label: string }[];
};
export type FeaturePacksBridge = {
  list(): Promise<FeaturePackStatus[]>;
  install(id: FeaturePackId): Promise<void>;
  cancel(id: FeaturePackId): Promise<void>;
  remove(id: FeaturePackId): Promise<void>;
  onProgress(callback: (value: FeaturePackStatus) => void): () => void;
};
/** Main-window only: the shell follows the UI Locale the app applied. */
export type LocaleBridge = {
  /**
   * Report the applied UI Locale (a canonical tag from
   * `@animama/runtime-contracts/locale`, never the pseudo-locale). The shell
   * caches it for its startup page and relabels its menu and window titles;
   * main rejects other tags and other windows.
   */
  setApplied(locale: string): Promise<void>;
};
/**
 * Whether the OS opens the app at login. Packaged macOS and Windows apps and
 * a Linux AppImage offer it. `blockedBySystem` means the app asked to open at
 * login but that will not happen yet: the OS waits for the user to allow it,
 * or, on Linux, the AppImage has moved since the setting was turned on.
 */
export type LoginItemStatus =
  | { available: false }
  | { available: true; enabled: boolean; blockedBySystem: boolean };
/** Main-window only: the OS keeps the setting, so the shell stores nothing. */
export type LoginItemBridge = {
  status(): Promise<LoginItemStatus>;
  setEnabled(enabled: boolean): Promise<LoginItemStatus>;
};
/** A ggml backend for the owner's audio.cpp server; it must match their build. */
export type AudiocppBackend = "metal" | "cpu" | "vulkan" | "cuda";
export const audiocppBackends: readonly AudiocppBackend[] = [
  "metal",
  "cpu",
  "vulkan",
  "cuda",
];
/** A Pocket voice's state in a server's `embeddings/` folder. */
export type AudiocppVoiceState =
  | "installed"
  | "replaced"
  | "present"
  | "missing"
  | "different"
  | "failed"
  | "refused"
  | "unavailable";
/** A folder holding a Pocket model, relative to the models folder, with its voices by state or an error code. */
export type AudiocppPocketPackage = {
  folder: string;
  voices: Partial<Record<AudiocppVoiceState, string[]>>;
  error?: string;
};
/** What the models folder holds and a config made from it would name. File names are relative to that folder. */
export type AudiocppFolderScan = {
  /** The folder's own name, for display. */
  folderName: string;
  config: "absent" | "present" | "refused";
  /** Whether an existing config names exactly the models found. */
  configMatches: boolean;
  /** Whether an existing config leaves the WebUI, its management and CORS off. */
  configSafe: boolean;
  models: {
    id: string;
    file: string;
    name: string;
    variant: string | null;
  }[];
  skipped: {
    file: string;
    reason: "unknown" | "ambiguous" | "link" | "language";
  }[];
  truncated: boolean;
  pocketPackages: AudiocppPocketPackage[];
};
export type AudiocppConfigResult =
  | { status: "exists" }
  | {
      status: "written" | "replaced";
      port: number;
      models: string[];
    };
/** Where the `audiocpp_server` Animama would run came from. */
export type AudiocppProgramSource = "homebrew" | "path" | "chosen";
/**
 * The owner's audio.cpp server as the desktop app runs it (spec #962 D23).
 * Paths stay in main: `folder` is the program's folder and `models` the models
 * folder's name, both only for display. `code` names why it is not running.
 */
export type AudiocppServerStatus =
  | { available: false }
  | {
      available: true;
      state: "stopped" | "starting" | "running" | "failed";
      port: number | null;
      code: string | null;
      program: { source: AudiocppProgramSource; folder: string } | null;
      models: string | null;
      autostart: boolean;
      /** `metal` on macOS; elsewhere the owner chooses. */
      defaultBackend: AudiocppBackend | null;
      /** The backend last started with, to preselect the owner's choice. */
      backend: AudiocppBackend | null;
      /** Whether the running server requires the token Animama gave it. */
      tokenRequired: boolean;
    };
export type AudiocppStartResult =
  | { outcome: "started" | "failed"; status: AudiocppServerStatus }
  /** The folder's config names other models; ask before replacing it. */
  | { outcome: "config_outdated" };
/** Main-window only (D23): run the audio.cpp the owner installed. No method takes a path. */
export type AudiocppServerBridge = {
  status(): Promise<AudiocppServerStatus>;
  chooseProgram(): Promise<AudiocppServerStatus>;
  chooseModels(): Promise<{
    status: AudiocppServerStatus;
    scan: AudiocppFolderScan | null;
  }>;
  /** Scan the saved models folder again; `null` without one. */
  scan(): Promise<AudiocppFolderScan | null>;
  /** Copy Animama's Pocket voices into the server's models folder. */
  installVoices(request: {
    replace: boolean;
  }): Promise<{ pocketPackages: AudiocppPocketPackage[] }>;
  start(request: {
    backend: AudiocppBackend;
    replace: boolean;
  }): Promise<AudiocppStartResult>;
  stop(): Promise<AudiocppServerStatus>;
  setAutostart(enabled: boolean): Promise<AudiocppServerStatus>;
  onStatus(callback: (status: AudiocppServerStatus) => void): () => void;
};
/**
 * A Linux AppImage's application-menu entry, which exists only if the owner
 * turns it on. `stale` means the entry names a file that is no longer the
 * running AppImage; turning it on again repoints it.
 */
export type MenuEntryStatus =
  | { available: false }
  | { available: true; enabled: boolean; stale: boolean };
/** Main-window only: the entry file itself is the stored state. */
export type MenuEntryBridge = {
  status(): Promise<MenuEntryStatus>;
  setEnabled(enabled: boolean): Promise<MenuEntryStatus>;
};
/** Application-menu items that act in the main window's web app. */
export type MenuCommand = "check-for-updates" | "import-anima";
/** Commands chosen from the application menu; main sends them to the main window only. */
export type MenuBridge = {
  onCommand(callback: (command: MenuCommand) => void): () => void;
};
export type UpdatesBridge = {
  status(): Promise<UpdateStatus>;
  check(): Promise<UpdateStatus>;
  download(): Promise<UpdateStatus>;
  restart(): Promise<void>;
  onStatus(callback: (status: UpdateStatus) => void): () => void;
};
export type UpdateStatus =
  | { state: "unavailable" | "idle" | "checking" | "up_to_date" }
  | {
      state: "available" | "downloaded";
      version: string;
      downloadBytes: number;
      minimumFreeBytes: number;
    }
  | {
      state: "downloading";
      version: string;
      downloadBytes: number;
      minimumFreeBytes: number;
      progress: number;
    }
  | { state: "restarting"; version: string }
  | {
      state: "error";
      code: string;
      retry: "check" | "download" | "restart";
      version?: string;
    };
