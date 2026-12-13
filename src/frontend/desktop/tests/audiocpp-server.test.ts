import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AudiocppFolderScan,
  AudiocppServerStatus,
} from "../../shared/desktop-runtime.js";
import {
  AudiocppServer,
  audiocppStartRequest,
  readAudiocppServerSettings,
  type AudiocppServerDependencies,
} from "../src/main-process/audiocpp/server.js";

const FAKE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures/fake-audiocpp-server.mjs",
);

let root: string;
let servers: AudiocppServer[] = [];

function scan(overrides: Partial<AudiocppFolderScan> = {}): AudiocppFolderScan {
  return {
    folderName: "models",
    config: "absent",
    configMatches: false,
    configSafe: true,
    models: [
      {
        id: "qwen3-1.7b-customvoice",
        file: "Qwen/qwen.gguf",
        name: "Qwen3-TTS",
        variant: "1.7B CustomVoice",
      },
    ],
    skipped: [],
    truncated: false,
    pocketPackages: [],
    ...overrides,
  };
}

/** A free loopback port, to hand to the server as its config's port. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function make({
  mode = "ok",
  folderScan = scan(),
  settings,
  platform = process.platform,
  port,
  extra = {},
}: {
  mode?: string;
  folderScan?: AudiocppFolderScan;
  settings?: object;
  platform?: NodeJS.Platform;
  /** A free port the config names; the only one the stub calls free. */
  port?: number;
  extra?: Partial<AudiocppServerDependencies>;
} = {}) {
  const program = path.join(root, "bin/audiocpp_server");
  const models = path.join(root, "models");
  const argsFile = path.join(root, "args.jsonl");
  const settingsFile = path.join(root, "audiocpp-server.json");
  // The owner's models folder is saved unless a test says otherwise.
  writeFileSync(
    settingsFile,
    JSON.stringify({ version: 1, models, ...settings }),
  );
  if (port !== undefined)
    writeFileSync(
      path.join(models, "animama-tts.json"),
      JSON.stringify({ port }),
    );
  const statuses: AudiocppServerStatus[] = [];
  const spawned: { env: NodeJS.ProcessEnv }[] = [];
  const setup = {
    scanFolder: vi.fn(async (folder: string) => {
      void folder;
      return folderScan;
    }),
    installVoicesIn: vi.fn(async (folder: string, request: unknown) => {
      void folder;
      void request;
      return { pocketPackages: [] };
    }),
    writeConfigIn: vi.fn(async (folder: string, request: unknown) => {
      void folder;
      void request;
      return {
        status: "written" as const,
        port: 8091,
        models: ["qwen3-1.7b-customvoice"],
        commands: { shell: "audiocpp_server" },
      };
    }),
  };
  const saveToken = vi.fn(async () => undefined);
  const dependencies: AudiocppServerDependencies = {
    platform,
    settingsFile,
    logFile: path.join(root, "audiocpp-server.log"),
    homebrewPrefixes: [],
    pathEnv: path.join(root, "bin"),
    setup,
    available: () => true,
    pickProgramFolder: async () => path.join(root, "bin"),
    pickModelsFolder: async () => models,
    probeProgram: async () => "audiocpp_server [--config <server.json>]",
    spawn: (file, args, env, cwd) => {
      spawned.push({ env });
      return spawn(process.execPath, [FAKE, ...args], {
        cwd,
        env: {
          ...process.env,
          ...env,
          FAKE_MODE: mode,
          FAKE_ARGS_FILE: argsFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
    isPortFree: async (candidate) => port === undefined || candidate === port,
    fetch: (input, init) => fetch(input, init),
    saveToken,
    processCommand: async () => null,
    onStatus: (status) => statuses.push(status),
    sleep: (ms) =>
      new Promise((resolve) => setTimeout(resolve, Math.min(ms, 50))),
    healthTimeoutMs: 1_500,
    ...extra,
  };
  const server = new AudiocppServer(dependencies);
  servers.push(server);
  return {
    server,
    setup,
    statuses,
    spawned,
    saveToken,
    models,
    argsFile,
    settingsFile,
  };
}

const states = (statuses: AudiocppServerStatus[]) =>
  statuses.map((status) => (status.available ? status.state : "unavailable"));
const lastArgs = (file: string) =>
  JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!) as string[];

beforeEach(() => {
  // macOS puts tmpdir under /var, a link; private state refuses linked paths.
  root = mkdtempSync(path.join(realpathSync(tmpdir()), "audiocpp-server-"));
  mkdirSync(path.join(root, "bin"));
  mkdirSync(path.join(root, "models"));
  writeFileSync(path.join(root, "bin/audiocpp_server"), "#!/bin/sh\n");
  chmodSync(path.join(root, "bin/audiocpp_server"), 0o755);
});
afterEach(async () => {
  for (const server of servers) await server.stop();
  servers = [];
  rmSync(root, { recursive: true, force: true });
});

describe("Start server (D23)", () => {
  it("writes a config when the folder has none and starts on loopback with --no-ui", async () => {
    const port = await freePort();
    const { server, setup, statuses, argsFile, models, settingsFile } = make({
      port,
    });

    const result = await server.start({ backend: "metal", replace: false });

    expect(result).toMatchObject({
      outcome: "started",
      status: { state: "running", port },
    });
    expect(setup.writeConfigIn).toHaveBeenCalledWith(models, {
      backend: "metal",
      replace: false,
    });
    expect(lastArgs(argsFile)).toEqual([
      "--config",
      path.join(models, "animama-tts.json"),
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--backend",
      "metal",
      "--no-ui",
      "--cors-origins",
      "",
    ]);
    expect(states(statuses)).toEqual(["starting", "running"]);
    expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toMatchObject({
      running: true,
      backend: "metal",
      pid: expect.any(Number),
    });
  });

  it("uses an existing config that names these models as it is", async () => {
    const { server, setup } = make({
      folderScan: scan({ config: "present", configMatches: true }),
      port: await freePort(),
    });

    await expect(
      server.start({ backend: "metal", replace: false }),
    ).resolves.toMatchObject({ outcome: "started" });
    expect(setup.writeConfigIn).not.toHaveBeenCalled();
  });

  it("asks before replacing a config that names other models", async () => {
    const port = await freePort();
    const { server, setup, models } = make({
      folderScan: scan({ config: "present", configMatches: false }),
      port: port,
    });

    await expect(
      server.start({ backend: "metal", replace: false }),
    ).resolves.toEqual({ outcome: "config_outdated" });
    expect(setup.writeConfigIn).not.toHaveBeenCalled();

    await server.start({ backend: "metal", replace: true });
    expect(setup.writeConfigIn).toHaveBeenCalledWith(models, {
      backend: "metal",
      replace: true,
    });
  });

  it("keeps the token only when the server requires it", async () => {
    const port = await freePort();
    const auth = make({
      mode: "auth",
      port: port,
    });
    const started = await auth.server.start({
      backend: "metal",
      replace: false,
    });

    expect(started).toMatchObject({ status: { tokenRequired: true } });
    const token = auth.spawned[0]!.env.AUDIOCPP_BEARER_AUTH_TOKEN;
    expect(token).toMatch(/^[\w-]{43}$/u);
    expect(auth.saveToken).toHaveBeenCalledWith(
      `http://127.0.0.1:${port}`,
      token,
    );
    await auth.server.stop();

    const port2 = await freePort();
    const open = make({ port: port2 });
    await open.server.start({ backend: "metal", replace: false });
    expect(open.saveToken).not.toHaveBeenCalled();
    expect(open.server.status()).toMatchObject({ tokenRequired: false });
  });

  it("reports a busy port and a server that never answers", async () => {
    const port = await freePort();
    const busy = make({
      mode: "in-use",
      port: port,
    });
    await expect(
      busy.server.start({ backend: "metal", replace: false }),
    ).resolves.toMatchObject({
      outcome: "failed",
      status: { state: "failed", code: "port_in_use" },
    });

    const silentPort = await freePort();
    const silent = make({
      mode: "silent",
      port: silentPort,
    });
    await expect(
      silent.server.start({ backend: "metal", replace: false }),
    ).resolves.toMatchObject({
      status: { state: "failed", code: "health_timeout" },
    });
    // Ending the server for the timeout is not reported as its own exit.
    expect(
      silent.statuses.some(
        (status) => status.available && status.code === "server_exited",
      ),
    ).toBe(false);
  });

  it("does not count the owner's Stop during a start as a failure", async () => {
    const port = await freePort();
    const { server } = make({
      mode: "silent",
      port: port,
    });

    const starting = server.start({ backend: "metal", replace: false });
    await vi.waitFor(() =>
      expect(server.status()).toMatchObject({ state: "starting" }),
    );
    await server.stop();

    await expect(starting).resolves.toMatchObject({
      status: { state: "stopped" },
    });
  });

  it("forgets that it ran on Stop, but not on quit", async () => {
    const port = await freePort();
    const { server, settingsFile } = make({
      port: port,
    });
    await server.start({ backend: "metal", replace: false });

    await server.stop({ forQuit: true });
    expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toMatchObject({
      running: true,
    });
    expect(server.status()).toMatchObject({ state: "stopped", port: null });

    await server.stop();
    expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toMatchObject({
      running: false,
    });
  });

  it("starts again at launch with the config as it is, when Start with Animama is on", async () => {
    const port = await freePort();
    const relaunch = make({
      settings: { autostart: true, running: true, backend: "vulkan" },
      platform: "linux",
      folderScan: scan({ config: "present", configMatches: false }),
      port: port,
    });

    await relaunch.server.restoreAtLaunch();

    expect(relaunch.server.status()).toMatchObject({ state: "running" });
    expect(relaunch.setup.writeConfigIn).not.toHaveBeenCalled();
    await relaunch.server.stop();

    const off = make({
      settings: { autostart: false, running: true, backend: "cpu" },
    });
    await off.server.restoreAtLaunch();
    expect(off.server.status()).toMatchObject({ state: "stopped" });
  });

  it("starts nothing when Stop arrives while the folder is read", async () => {
    let release: (value: AudiocppFolderScan) => void = () => undefined;
    const { server, setup, spawned } = make({ port: await freePort() });
    setup.scanFolder.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve)),
    );

    const starting = server.start({ backend: "metal", replace: false });
    await vi.waitFor(() => expect(setup.scanFolder).toHaveBeenCalled());
    await server.stop({ forQuit: true });
    release(scan());

    await expect(starting).resolves.toMatchObject({
      status: { state: "stopped" },
    });
    expect(spawned).toEqual([]);
  });

  it("never starts a config that opens the WebUI, its management or CORS", async () => {
    const port = await freePort();
    const unsafe = scan({
      config: "present",
      configMatches: true,
      configSafe: false,
    });
    const asked = make({ folderScan: unsafe, port });
    await expect(
      asked.server.start({ backend: "metal", replace: false }),
    ).resolves.toEqual({ outcome: "config_outdated" });
    await asked.server.start({ backend: "metal", replace: true });
    expect(asked.setup.writeConfigIn).toHaveBeenCalledWith(asked.models, {
      backend: "metal",
      replace: true,
    });
    await asked.server.stop();

    const relaunch = make({
      folderScan: unsafe,
      port,
      settings: { autostart: true, running: true },
      platform: "darwin",
    });
    await relaunch.server.restoreAtLaunch();
    expect(relaunch.server.status()).toMatchObject({
      state: "failed",
      code: "config_unsafe",
    });
    expect(relaunch.spawned).toEqual([]);
  });

  it("reports a server that stops on its own", async () => {
    const { server, statuses } = make({
      mode: "crash",
      port: await freePort(),
    });
    await server.start({ backend: "metal", replace: false });
    await vi.waitFor(() =>
      expect(server.status()).toMatchObject({
        state: "failed",
        code: "server_exited",
      }),
    );
    expect(states(statuses)).toEqual(["starting", "running", "failed"]);
  });

  it("copies Pocket voices into the server's models folder only", async () => {
    const { server, setup, models } = make();
    await server.installVoices({ replace: false });
    expect(setup.installVoicesIn).toHaveBeenCalledWith(models, {
      replace: false,
    });
  });

  it("stops a server left behind by a crash only while it still runs this config", async () => {
    const config = path.join(root, "models/animama-tts.json");
    // The leftover exits at SIGTERM: signal 0 then finds no process.
    const kill = vi
      .spyOn(process, "kill")
      .mockImplementation((_pid, signal) => {
        if (signal === 0)
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
      });
    try {
      const same = make({
        settings: { pid: 424242, config },
        platform: "darwin",
        extra: {
          processCommand: async () =>
            `/opt/homebrew/bin/audiocpp_server --config ${config}`,
        },
      });
      await same.server.stopLeftover();
      expect(kill).toHaveBeenCalledWith(424242, "SIGTERM");

      kill.mockClear();
      const other = make({
        settings: { pid: 424243, config },
        platform: "darwin",
        extra: { processCommand: async () => "/usr/bin/some-other-program" },
      });
      await other.server.stopLeftover();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

describe("the program", () => {
  it("is found on PATH, and a group-writable one is refused", () => {
    const { server } = make({ platform: "linux" });
    expect(server.status()).toMatchObject({
      program: { source: "path", folder: path.join(root, "bin") },
    });
    chmodSync(path.join(root, "bin/audiocpp_server"), 0o775);
    expect(server.status()).toMatchObject({ program: null });
  });

  it("is found in a Homebrew prefix on macOS before PATH", () => {
    const brew = path.join(root, "brew");
    mkdirSync(path.join(brew, "bin"), { recursive: true });
    mkdirSync(path.join(brew, "var/audio-cpp/models"), { recursive: true });
    writeFileSync(path.join(brew, "bin/audiocpp_server"), "#!/bin/sh\n");
    chmodSync(path.join(brew, "bin/audiocpp_server"), 0o755);
    const { server } = make({
      platform: "darwin",
      extra: { homebrewPrefixes: [brew] },
    });

    expect(server.status()).toMatchObject({
      program: { source: "homebrew", folder: path.join(brew, "bin") },
      models: "models",
      defaultBackend: "metal",
    });
  });

  it("is chosen through the picker only when --help names audiocpp_server", async () => {
    const { server, settingsFile } = make({ platform: "linux" });
    await expect(server.chooseProgram()).resolves.toMatchObject({
      program: { source: "chosen" },
    });
    expect(readAudiocppServerSettings(settingsFile)).toMatchObject({
      program: path.join(root, "bin/audiocpp_server"),
    });

    const impostor = make({
      platform: "linux",
      extra: { probeProgram: async () => "some other tool" },
    });
    await expect(impostor.server.chooseProgram()).rejects.toThrow(
      "audiocpp_program_invalid",
    );
  });

  it("is required before a start", async () => {
    const { server } = make({ platform: "win32" });
    await expect(
      server.start({ backend: "cpu", replace: false }),
    ).resolves.toMatchObject({
      outcome: "failed",
      status: { state: "failed", code: "audiocpp_program_missing" },
    });
  });
});

describe("settings and requests", () => {
  it("drops malformed settings instead of trusting them", () => {
    const file = path.join(root, "settings.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        program: "relative/audiocpp_server",
        models: 7,
        backend: "opencl",
        autostart: "yes",
        pid: -1,
      }),
    );
    expect(readAudiocppServerSettings(file)).toEqual({
      version: 1,
      autostart: true,
      running: false,
    });
  });

  it.each([
    null,
    { backend: "metal" },
    { backend: "opencl", replace: false },
    { backend: "metal", replace: false, program: "/tmp/x" },
  ])("refuses the start request %j", (request) => {
    expect(() => audiocppStartRequest(request)).toThrow(
      "ipc_arguments_invalid",
    );
  });
});
