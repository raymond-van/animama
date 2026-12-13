import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  realpathSync,
  renameSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  audiocppBackends,
  type AudiocppBackend,
  type AudiocppFolderScan,
  type AudiocppProgramSource,
  type AudiocppServerStatus,
  type AudiocppStartResult,
} from "../../../../shared/desktop-runtime.js";
import { atomicWrite, readSmallJsonFile } from "../runtime/atomic-file.js";
import { RuntimeError, runtimeErrorCode } from "../runtime/errors.js";
import type { AudiocppSetup } from "./setup.js";

/**
 * Run the audio.cpp server the owner installed (spec #962 D23, plan Phase 8).
 *
 * Animama never bundles, builds or downloads audio.cpp. On the desktop it can
 * start the owner's own `audiocpp_server` with a config made from their models
 * folder, and stop it again. The command line forces `--host 127.0.0.1`, an
 * Animama-chosen `--port` and `--no-ui` whatever the config says, and never
 * passes `--ui-management` or `--cors-origins`. The server runs only while
 * Animama is open; on Windows it runs inside the process guard's job.
 *
 * Paths stay here: the renderer gets the program's folder and the models
 * folder's name for display, a state and a code. The server's own output, which
 * holds host paths, goes to a bounded log of its own, never to `main.log` or
 * the renderer.
 */

const CONFIG_NAME = "animama-tts.json";
const FIRST_PORT = 8091;
const PORT_TRIES = 100;
const AVOIDED_PORT = 8080; // llama.cpp's default
const HEALTH_TIMEOUT_MS = 60_000;
const HEALTH_POLL_MS = 500;
const STOP_GRACE_MS = 5_000;
const LOG_LIMIT_BYTES = 1024 * 1024;
const OUTPUT_TAIL_BYTES = 4096;
const SETTINGS_LIMIT_BYTES = 16 * 1024;
export const AUDIOCPP_TOKEN_CONNECTION = "ANIMAMA_CONNECTION_AUDIOCPP_API_KEY";

type Settings = {
  version: 1;
  program?: string;
  models?: string;
  backend?: AudiocppBackend;
  autostart: boolean;
  /** Whether the server ran when Animama last quit, for Start with Animama. */
  running: boolean;
  /** A server this app started and may have left behind after a crash. */
  pid?: number;
  config?: string;
};

export type AudiocppServerDependencies = {
  platform: NodeJS.Platform;
  /** `audiocpp-server.json` in the private profile. */
  settingsFile: string;
  /** `audiocpp-server.log` in the profile's logs folder. */
  logFile: string;
  /** Homebrew prefixes, searched before `PATH` on macOS. */
  homebrewPrefixes: string[];
  pathEnv: string | undefined;
  /** Make a config's scan, write and voice copy, on folders main names (never its picked one). */
  setup: Pick<
    AudiocppSetup,
    "scanFolder" | "writeConfigIn" | "installVoicesIn"
  >;
  /** Whether the embedded runtime exists (the feature needs its vault and command). */
  available(): boolean;
  /** The system's folder picker for the folder that holds `audiocpp_server`. */
  pickProgramFolder(): Promise<string | null>;
  /** The system's folder picker for the models folder. */
  pickModelsFolder(): Promise<string | null>;
  /** Run `<program> --help`; throws a `RuntimeError` code when it cannot run. */
  probeProgram(program: string): Promise<string>;
  /** Start the server without a shell (on Windows inside the process guard). */
  spawn(
    program: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    cwd: string,
  ): ChildProcess;
  isPortFree(port: number): Promise<boolean>;
  fetch: typeof fetch;
  /** Store the server's token for its origin in the vault, for the backend. */
  saveToken(origin: string, token: string): Promise<void>;
  /** A live process's command line, or `null`; POSIX only. */
  processCommand(pid: number): Promise<string | null>;
  onStatus(status: AudiocppServerStatus): void;
  sleep?(milliseconds: number): Promise<void>;
  /** How long to wait for `/health`; tests shorten it. */
  healthTimeoutMs?: number;
};

function isAbsoluteText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 4096 &&
    !value.includes("\0") &&
    path.isAbsolute(value)
  );
}

/** The saved settings, or defaults; anything malformed is dropped, not trusted. */
export function readAudiocppServerSettings(file: string): Settings {
  const defaults: Settings = { version: 1, autostart: true, running: false };
  const raw = readSmallJsonFile(file, SETTINGS_LIMIT_BYTES);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return defaults;
  return {
    version: 1,
    ...(isAbsoluteText(record.program) ? { program: record.program } : {}),
    ...(isAbsoluteText(record.models) ? { models: record.models } : {}),
    ...(audiocppBackends.includes(record.backend as AudiocppBackend)
      ? { backend: record.backend as AudiocppBackend }
      : {}),
    autostart: typeof record.autostart === "boolean" ? record.autostart : true,
    running: record.running === true,
    ...(Number.isInteger(record.pid) && (record.pid as number) > 1
      ? { pid: record.pid as number }
      : {}),
    ...(isAbsoluteText(record.config) ? { config: record.config } : {}),
  };
}

export class AudiocppServer {
  private settings: Settings;
  private state: "stopped" | "starting" | "running" | "failed" = "stopped";
  private port: number | null = null;
  private code: string | null = null;
  private tokenRequired = false;
  private child: ChildProcess | null = null;
  private exited: Promise<void> | null = null;
  /** Bumped by every Stop, so a start or exit from before it never reports a failure. */
  private attempt = 0;
  private busy = false;
  private logBytes = 0;
  private tail = "";

  constructor(private readonly dependencies: AudiocppServerDependencies) {
    this.settings = readAudiocppServerSettings(dependencies.settingsFile);
  }

  private get programName(): string {
    return this.dependencies.platform === "win32"
      ? "audiocpp_server.exe"
      : "audiocpp_server";
  }

  /** A regular, executable file not writable by others and owned by this user or root. */
  validProgram(file: string): boolean {
    try {
      const info = statSync(realpathSync(file));
      if (!info.isFile()) return false;
      if (this.dependencies.platform === "win32") return true;
      const uid = process.getuid?.();
      return (
        (info.mode & 0o111) !== 0 &&
        (info.mode & 0o022) === 0 &&
        (info.uid === 0 || info.uid === uid)
      );
    } catch {
      return false;
    }
  }

  /** The program the owner chose, else Homebrew's, else one on `PATH` (never on Windows). */
  program(): { file: string; source: AudiocppProgramSource } | null {
    if (this.settings.program && this.validProgram(this.settings.program))
      return { file: this.settings.program, source: "chosen" };
    if (this.dependencies.platform === "win32") return null;
    if (this.dependencies.platform === "darwin")
      for (const prefix of this.dependencies.homebrewPrefixes) {
        const file = path.join(prefix, "bin", this.programName);
        if (this.validProgram(file)) return { file, source: "homebrew" };
      }
    for (const folder of (this.dependencies.pathEnv ?? "").split(
      path.delimiter,
    )) {
      if (!path.isAbsolute(folder)) continue;
      const file = path.join(folder, this.programName);
      if (this.validProgram(file)) return { file, source: "path" };
    }
    return null;
  }

  /** The saved models folder, else Homebrew's default models folder when it exists. */
  modelsFolder(): string | null {
    if (this.settings.models) return this.settings.models;
    if (this.dependencies.platform !== "darwin") return null;
    for (const prefix of this.dependencies.homebrewPrefixes) {
      const folder = path.join(prefix, "var", "audio-cpp", "models");
      try {
        if (statSync(folder).isDirectory()) return folder;
      } catch {
        // Not installed under this prefix.
      }
    }
    return null;
  }

  status(): AudiocppServerStatus {
    if (!this.dependencies.available()) return { available: false };
    const program = this.program();
    const models = this.modelsFolder();
    return {
      available: true,
      state: this.state,
      port: this.port,
      code: this.code,
      program: program
        ? { source: program.source, folder: path.dirname(program.file) }
        : null,
      models: models ? path.basename(models) || models : null,
      autostart: this.settings.autostart,
      defaultBackend: this.dependencies.platform === "darwin" ? "metal" : null,
      backend: this.settings.backend ?? null,
      tokenRequired: this.tokenRequired,
    };
  }

  /** Pick the folder that holds `audiocpp_server` and confirm it is one. */
  chooseProgram(): Promise<AudiocppServerStatus> {
    return this.exclusive(async () => {
      const folder = await this.dependencies.pickProgramFolder();
      if (!folder) return this.status();
      const file = path.join(folder, this.programName);
      if (!this.validProgram(file))
        throw new RuntimeError("audiocpp_program_invalid");
      const help = await this.dependencies.probeProgram(file);
      if (!help.includes("audiocpp_server [--config"))
        throw new RuntimeError("audiocpp_program_invalid");
      this.save({ program: file });
      return this.broadcast();
    });
  }

  /** Pick the models folder (Phase 7's picker and scan) and remember it. */
  chooseModels(): Promise<{
    status: AudiocppServerStatus;
    scan: AudiocppFolderScan | null;
  }> {
    return this.exclusive(async () => {
      const folder = await this.dependencies.pickModelsFolder();
      if (!folder) return { status: this.status(), scan: null };
      const scan = await this.dependencies.setup.scanFolder(folder);
      this.save({ models: folder });
      return { status: this.broadcast(), scan };
    });
  }

  /** The models folder's scan; read-only, so it may run during a start. */
  async scan(): Promise<AudiocppFolderScan | null> {
    const folder = this.modelsFolder();
    return folder ? this.dependencies.setup.scanFolder(folder) : null;
  }

  /** Copy Animama's Pocket voices into the models folder; `request` is validated there. */
  async installVoices(
    request: unknown,
  ): Promise<{ pocketPackages: AudiocppFolderScan["pocketPackages"] }> {
    const folder = this.modelsFolder();
    if (!folder) throw new RuntimeError("audiocpp_models_missing");
    return this.dependencies.setup.installVoicesIn(folder, request);
  }

  setAutostart(enabled: boolean): AudiocppServerStatus {
    this.save({ autostart: enabled });
    return this.broadcast();
  }

  /**
   * Write the config if the folder has none (or replace one naming other
   * models, when asked), start the server on loopback, wait for `/health`,
   * and keep the token if the server requires it.
   */
  start(
    request: { backend: AudiocppBackend; replace: boolean },
    options: { keepConfig?: boolean } = {},
  ): Promise<AudiocppStartResult> {
    return this.exclusive(async () => {
      if (this.state === "running" || this.state === "starting")
        return { outcome: "started", status: this.status() };
      const attempt = this.attempt;
      try {
        return await this.launch(request, options.keepConfig === true, attempt);
      } catch (error) {
        // The owner's Stop is not a failure, but a server it missed still goes.
        if (attempt !== this.attempt) {
          await this.kill();
          return { outcome: "failed", status: this.status() };
        }
        // End this attempt first, so the exit the kill causes is not its own failure.
        this.attempt += 1;
        await this.kill();
        this.fail(runtimeErrorCode(error));
        return { outcome: "failed", status: this.broadcast() };
      }
    });
  }

  private async launch(
    request: { backend: AudiocppBackend; replace: boolean },
    keepConfig: boolean,
    attempt: number,
  ): Promise<AudiocppStartResult> {
    const program = this.program();
    if (!program) throw new RuntimeError("audiocpp_program_missing");
    const models = this.modelsFolder();
    if (!models) throw new RuntimeError("audiocpp_models_missing");
    const scan = await this.dependencies.setup.scanFolder(models);
    if (scan.models.length === 0) throw new RuntimeError("no_models");
    if (scan.config === "refused") throw new RuntimeError("config_refused");
    const present = scan.config === "present";
    // A config that opens the WebUI, its management or CORS is never started;
    // at launch there is no one to ask, so it fails instead.
    if (present && !scan.configSafe && keepConfig)
      throw new RuntimeError("config_unsafe");
    const outdated = present && (!scan.configMatches || !scan.configSafe);
    if (outdated && !request.replace && !keepConfig)
      return { outcome: "config_outdated" };
    if (!present || (outdated && request.replace)) {
      const written = await this.dependencies.setup.writeConfigIn(models, {
        backend: request.backend,
        replace: present,
      });
      if (written.status === "exists") return { outcome: "config_outdated" };
    }
    const config = path.join(models, CONFIG_NAME);
    const port = await this.choosePort(config);
    // A Stop or quit while the folder was read: start nothing.
    if (attempt !== this.attempt)
      return { outcome: "failed", status: this.status() };
    const token = randomBytes(32).toString("base64url");
    this.state = "starting";
    this.code = null;
    this.port = port;
    this.tokenRequired = false;
    this.broadcast();

    const child = this.dependencies.spawn(
      program.file,
      [
        "--config",
        config,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--backend",
        request.backend,
        "--no-ui",
        // An empty value turns CORS off whatever the config says.
        "--cors-origins",
        "",
      ],
      // A build with `bearer_auth` requires this token; others ignore it.
      { AUDIOCPP_BEARER_AUTH_TOKEN: token },
      models,
    );
    const startedAt = Date.now();
    this.child = child;
    this.tail = "";
    child.stdout?.on("data", (data: Buffer) => this.record(data));
    child.stderr?.on("data", (data: Buffer) => this.record(data));
    this.exited = new Promise((resolve) => {
      const finished = (reason: string | null) => {
        if (this.child === child) {
          this.child = null;
          this.save({ pid: undefined });
          if (attempt === this.attempt && this.state !== "stopped") {
            this.fail(this.exitCode(reason, Date.now() - startedAt));
            this.broadcast();
          }
        }
        resolve();
      };
      child.once("exit", (_code, signal) => finished(signal));
      child.once("error", (error: NodeJS.ErrnoException) => {
        this.record(Buffer.from(error.code ?? "spawn_error"));
        finished(error.code === "EACCES" ? "EACCES" : null);
      });
    });
    this.save({ pid: child.pid, config });

    await this.waitHealthy(port, child);
    this.tokenRequired = await this.requiresToken(port);
    if (this.tokenRequired)
      await this.dependencies.saveToken(`http://127.0.0.1:${port}`, token);
    if (attempt !== this.attempt) {
      await this.kill();
      return { outcome: "failed", status: this.status() };
    }
    this.state = "running";
    this.save({ running: true, backend: request.backend });
    return { outcome: "started", status: this.broadcast() };
  }

  /** Stop the server; `forQuit` keeps Start with Animama's memory that it ran. */
  async stop(
    options: { forQuit?: boolean } = {},
  ): Promise<AudiocppServerStatus> {
    this.attempt += 1;
    await this.kill();
    this.state = "stopped";
    this.port = null;
    this.code = null;
    this.tokenRequired = false;
    if (!options.forQuit) this.save({ running: false });
    return this.broadcast();
  }

  /**
   * Start again at launch if the server ran when Animama quit and Start with
   * Animama is on. An existing config is used as it is.
   */
  async restoreAtLaunch(): Promise<void> {
    await this.stopLeftover();
    if (!this.settings.autostart || !this.settings.running) return;
    const backend =
      this.dependencies.platform === "darwin" ? "metal" : this.settings.backend;
    if (!backend) return;
    await this.start({ backend, replace: false }, { keepConfig: true });
  }

  /**
   * A server this app started may outlive a crash on macOS (Windows' guard
   * ends it). Stop it only while that PID still runs this config.
   */
  async stopLeftover(): Promise<void> {
    const { pid, config } = this.settings;
    if (!pid || this.dependencies.platform === "win32" || this.child) return;
    const command = await this.dependencies.processCommand(pid);
    if (
      command &&
      config &&
      command.includes("audiocpp_server") &&
      command.includes(config)
    )
      await this.endLeftover(pid);
    this.save({ pid: undefined });
  }

  /** SIGTERM, then wait up to the grace period for the PID to go before SIGKILL. */
  private async endLeftover(pid: number): Promise<void> {
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return; // Already gone.
    }
    const sleep = this.dependencies.sleep ?? defaultSleep;
    for (let waited = 0; waited < STOP_GRACE_MS && alive(); waited += 100)
      await sleep(100);
    if (alive())
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone in the meantime.
      }
  }

  private async kill(): Promise<void> {
    const child = this.child;
    const exited = this.exited;
    if (!child || !exited) return;
    child.kill("SIGTERM");
    const sleep = this.dependencies.sleep ?? defaultSleep;
    const done = await Promise.race([
      exited.then(() => true),
      sleep(STOP_GRACE_MS).then(() => false),
    ]);
    if (!done) {
      child.kill("SIGKILL");
      await Promise.race([exited, sleep(2_000)]);
    }
  }

  private async choosePort(config: string): Promise<number> {
    const saved = readSmallJsonFile(config, 1024 * 1024) as {
      port?: unknown;
    } | null;
    const preferred = saved?.port;
    if (
      Number.isInteger(preferred) &&
      (preferred as number) >= 1024 &&
      (preferred as number) <= 65535 &&
      preferred !== AVOIDED_PORT &&
      (await this.dependencies.isPortFree(preferred as number))
    )
      return preferred as number;
    for (let port = FIRST_PORT; port < FIRST_PORT + PORT_TRIES; port += 1)
      if (port !== AVOIDED_PORT && (await this.dependencies.isPortFree(port)))
        return port;
    throw new RuntimeError("no_free_port");
  }

  private async waitHealthy(port: number, child: ChildProcess): Promise<void> {
    const sleep = this.dependencies.sleep ?? defaultSleep;
    const deadline =
      Date.now() + (this.dependencies.healthTimeoutMs ?? HEALTH_TIMEOUT_MS);
    while (Date.now() < deadline) {
      if (this.child !== child)
        throw new RuntimeError(this.code ?? "server_exited");
      try {
        const response = await this.dependencies.fetch(
          `http://127.0.0.1:${port}/health`,
          { signal: AbortSignal.timeout(2_000) },
        );
        if (response.ok) return;
      } catch {
        // Not listening yet.
      }
      await sleep(HEALTH_POLL_MS);
    }
    throw new RuntimeError("health_timeout");
  }

  /** A server built with `bearer_auth` refuses a request without the token. */
  private async requiresToken(port: number): Promise<boolean> {
    try {
      const response = await this.dependencies.fetch(
        `http://127.0.0.1:${port}/v1/models`,
        { signal: AbortSignal.timeout(5_000) },
      );
      return response.status === 401;
    } catch {
      return false;
    }
  }

  /** Why the server ended: an exit signal, or `EACCES` when it could not be run. */
  private exitCode(signal: string | null, elapsedMs: number): string {
    if (/address already in use|10048/iu.test(this.tail)) return "port_in_use";
    if (signal === "EACCES") return "audiocpp_program_invalid";
    // macOS ends a blocked, unsigned binary before it prints anything.
    if (
      this.dependencies.platform === "darwin" &&
      signal === "SIGKILL" &&
      this.tail === "" &&
      elapsedMs < 5_000
    )
      return "audiocpp_program_blocked";
    return "server_exited";
  }

  private fail(code: string): void {
    this.state = "failed";
    this.code = code;
    this.port = null;
    this.tokenRequired = false;
  }

  /** The server's own output: a bounded log file and a short in-memory tail. */
  private record(data: Buffer): void {
    const text = data.toString("utf8");
    this.tail = (this.tail + text).slice(-OUTPUT_TAIL_BYTES);
    try {
      if (this.logBytes === 0 && existsSync(this.dependencies.logFile))
        this.logBytes = statSync(this.dependencies.logFile).size;
      if (this.logBytes + data.length > LOG_LIMIT_BYTES) {
        renameSync(this.dependencies.logFile, `${this.dependencies.logFile}.1`);
        this.logBytes = 0;
      }
      appendFileSync(this.dependencies.logFile, data);
      this.logBytes += data.length;
    } catch {
      // The log is a convenience; the server keeps running without it.
    }
  }

  private save(patch: Partial<Settings>): void {
    this.settings = { ...this.settings, ...patch };
    for (const key of Object.keys(patch) as (keyof Settings)[])
      if (patch[key] === undefined) delete this.settings[key];
    try {
      atomicWrite(
        this.dependencies.settingsFile,
        `${JSON.stringify(this.settings)}\n`,
      );
    } catch {
      // Settings apply for this session even if they cannot be saved.
    }
  }

  private broadcast(): AudiocppServerStatus {
    const status = this.status();
    this.dependencies.onStatus(status);
    return status;
  }

  /** One owner action at a time; Stop is separate so it can end a slow start. */
  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.busy) throw new RuntimeError("audiocpp_server_busy");
    this.busy = true;
    try {
      return await operation();
    } finally {
      this.busy = false;
    }
  }
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Validate a start request: exactly a known backend and a boolean. */
export function audiocppStartRequest(value: unknown): {
  backend: AudiocppBackend;
  replace: boolean;
} {
  const request =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  if (
    !request ||
    Object.keys(request).sort().join() !== "backend,replace" ||
    !audiocppBackends.includes(request.backend as AudiocppBackend) ||
    typeof request.replace !== "boolean"
  )
    throw new RuntimeError("ipc_arguments_invalid");
  return {
    backend: request.backend as AudiocppBackend,
    replace: request.replace,
  };
}
