import { describe, expect, it, vi } from "vitest";
import {
  AudiocppSetup,
  type AudiocppSetupRunner,
} from "../src/main-process/audiocpp/setup.js";

const FOLDER = "/Users/owner/audio models";
const SCAN = {
  schema_version: 1,
  config: "absent",
  config_matches: false,
  config_safe: true,
  default_backend: "metal",
  models: [
    {
      id: "pocket",
      file: "PocketTTS-GGUF/english/pocket-tts-english-q8_0.gguf",
      family: "pocket_tts",
      name: "PocketTTS",
      variant: "English",
      streaming: true,
    },
  ],
  skipped: [{ file: "mystery.gguf", reason: "unknown" }],
  truncated: false,
  pocket_packages: [
    {
      folder: "PocketTTS-GGUF/english",
      voices: { missing: ["eve"], unavailable: ["noah"] },
    },
  ],
};
const WRITTEN = {
  schema_version: 1,
  status: "written",
  config_path: `${FOLDER}/animama-tts.json`,
  port: 8091,
  models: ["pocket"],
};

function setup({
  reports = {} as Partial<Record<"scan" | "write" | "voices", unknown>>,
} = {}) {
  const run = vi.fn<AudiocppSetupRunner>(async (operation) =>
    JSON.stringify(
      reports[operation] ??
        (operation === "scan"
          ? SCAN
          : operation === "write"
            ? WRITTEN
            : {
                schema_version: 1,
                pocket_packages: [
                  {
                    folder: "PocketTTS-GGUF/english",
                    voices: { installed: ["eve"] },
                  },
                ],
              }),
    ),
  );
  return { run, setup: new AudiocppSetup({ run }) };
}

describe("the server's models folder", () => {
  it("scans the folder and returns only relative names", async () => {
    const { setup: subject, run } = setup();

    const scan = await subject.scanFolder(FOLDER);

    expect(run).toHaveBeenCalledWith("scan", FOLDER, []);
    expect(scan).toEqual({
      folderName: "audio models",
      config: "absent",
      configMatches: false,
      configSafe: true,
      models: [
        {
          id: "pocket",
          file: "PocketTTS-GGUF/english/pocket-tts-english-q8_0.gguf",
          name: "PocketTTS",
          variant: "English",
        },
      ],
      skipped: [{ file: "mystery.gguf", reason: "unknown" }],
      truncated: false,
      pocketPackages: [
        {
          folder: "PocketTTS-GGUF/english",
          voices: { missing: ["eve"], unavailable: ["noah"] },
        },
      ],
    });
    expect(JSON.stringify(scan)).not.toContain("/Users/owner");
  });

  it("writes with the owner's backend, replacing only when asked", async () => {
    const { setup: subject, run } = setup();

    const result = await subject.writeConfigIn(FOLDER, {
      backend: "metal",
      replace: false,
    });
    await subject.writeConfigIn(FOLDER, { backend: "vulkan", replace: true });

    expect(run).toHaveBeenNthCalledWith(1, "write", FOLDER, [
      "--backend",
      "metal",
    ]);
    expect(run).toHaveBeenNthCalledWith(2, "write", FOLDER, [
      "--backend",
      "vulkan",
      "--replace",
    ]);
    expect(result).toEqual({
      status: "written",
      port: 8091,
      models: ["pocket"],
    });
  });

  it("reports an existing config so the owner can be asked", async () => {
    const { setup: subject } = setup({
      reports: { write: { schema_version: 1, status: "exists" } },
    });
    await expect(
      subject.writeConfigIn(FOLDER, { backend: "metal", replace: false }),
    ).resolves.toEqual({ status: "exists" });
  });

  it("copies voices, replacing different files only when asked", async () => {
    const { setup: subject, run } = setup();

    const result = await subject.installVoicesIn(FOLDER, { replace: false });
    await subject.installVoicesIn(FOLDER, { replace: true });

    expect(run).toHaveBeenNthCalledWith(1, "voices", FOLDER, []);
    expect(run).toHaveBeenNthCalledWith(2, "voices", FOLDER, ["--replace"]);
    expect(result).toEqual({
      pocketPackages: [
        { folder: "PocketTTS-GGUF/english", voices: { installed: ["eve"] } },
      ],
    });
  });

  it("turns the command's error code into the thrown code", async () => {
    const { setup: subject } = setup({
      reports: { scan: { schema_version: 1, error: "folder_invalid" } },
    });

    await expect(subject.scanFolder(FOLDER)).rejects.toThrow("folder_invalid");
  });

  it.each([
    [
      "an absolute file",
      { ...SCAN, skipped: [{ file: "/etc/passwd", reason: "unknown" }] },
    ],
    [
      "a parent path",
      { ...SCAN, skipped: [{ file: "../x.gguf", reason: "unknown" }] },
    ],
    [
      "a drive path",
      { ...SCAN, skipped: [{ file: "C:/x.gguf", reason: "unknown" }] },
    ],
    [
      "an unknown reason",
      { ...SCAN, skipped: [{ file: "x.gguf", reason: "odd" }] },
    ],
    [
      "a bad voice ID",
      {
        ...SCAN,
        pocket_packages: [{ folder: "p", voices: { missing: ["../eve"] } }],
      },
    ],
    [
      "an unknown state",
      { ...SCAN, pocket_packages: [{ folder: "p", voices: { odd: ["eve"] } }] },
    ],
    ["another schema", { ...SCAN, schema_version: 2 }],
  ])("refuses a report with %s", async (_label, report) => {
    const { setup: subject } = setup({ reports: { scan: report } });

    await expect(subject.scanFolder(FOLDER)).rejects.toThrow(
      "audiocpp_setup_report_invalid",
    );
  });

  it("keeps a POSIX file name with a backslash, which is only shown", async () => {
    const { setup: subject } = setup({
      reports: {
        scan: {
          ...SCAN,
          skipped: [{ file: "odd\\name.gguf", reason: "unknown" }],
        },
      },
    });

    await expect(subject.scanFolder(FOLDER)).resolves.toMatchObject({
      skipped: [{ file: "odd\\name.gguf", reason: "unknown" }],
    });
  });

  it("refuses a written report naming 8080 or a port out of range", async () => {
    for (const write of [
      { ...WRITTEN, port: 8080 },
      { ...WRITTEN, port: 70000 },
    ]) {
      const { setup: subject } = setup({ reports: { write } });
      await expect(
        subject.writeConfigIn(FOLDER, { backend: "metal", replace: false }),
      ).rejects.toThrow("audiocpp_setup_report_invalid");
    }
  });

  it.each([
    null,
    "metal",
    { backend: "opencl", replace: false },
    { backend: "metal", replace: "yes" },
    { backend: "metal", replace: false, folder: "/tmp" },
    { backend: "metal" },
  ])(
    "refuses the write request %j before running anything",
    async (request) => {
      const { setup: subject, run } = setup();

      await expect(subject.writeConfigIn(FOLDER, request)).rejects.toThrow(
        "ipc_arguments_invalid",
      );
      expect(run).not.toHaveBeenCalled();
    },
  );
});
