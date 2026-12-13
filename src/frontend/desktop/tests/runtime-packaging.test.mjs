import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { symlinksAvailable } from "./fixtures/symlinks.mjs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  assertInventory,
  assertPortablePath,
  inventoryId,
  inventoryTree,
} from "../scripts/runtime/inventory.mjs";
import {
  assertFrontendDependenciesCurrent,
  desktopRoot,
  frontendRoot,
  parseTarget,
  pnpmCommand,
  removeFinderMetadata,
  sha256,
} from "../scripts/runtime/common.mjs";
import { assertBundledImports } from "../scripts/runtime/js-audit.mjs";
import {
  javascriptLicenses,
  licenseRecordFiles,
  readLicenseRecord,
  readStaticLicenseNotice,
} from "../scripts/runtime/licenses.mjs";
import { checkSizes, validateSizeReport } from "../scripts/runtime/size.mjs";
import {
  isPublicReleaseRepository,
  releaseTagBase,
  sealedDistribution,
  selectedDistribution,
  validateReleasePolicy,
} from "../scripts/runtime/release-policy.mjs";
import { verifyScanReceipt } from "../scripts/runtime/publication.mjs";
import {
  candidateDistribution,
  updateFeed,
  writeArtifactIndex,
  verifyArtifactIndex,
  previewAssets,
  mayResumeRelease,
} from "../scripts/runtime/release-artifacts.mjs";
import {
  acceptsRequiredNameSmoke,
  classifySmokeRequest,
  manualMacChecks,
  validateManualAcceptance,
} from "../scripts/runtime/smoke-policy.mjs";
import { nestedCode } from "../scripts/runtime/macos-signing.mjs";
import { temporarySmokeProviderRemoved } from "../scripts/runtime/smoke-macos.mjs";
import {
  assertMacosMinimum,
  auditMacosMinimum,
} from "../scripts/runtime/macos-platform.mjs";
import {
  assertDesktopWebAssets,
  assertNoHomeDirectoryPaths,
  assertNoIncludedAliasCopies,
  excludeDesktopWebAssets,
  excludedDesktopWebAssets,
  includedAliasRoutes,
} from "../scripts/runtime/desktop-web.mjs";
import { homeDirectoryNeedles } from "../scripts/runtime/release-scan.mjs";
import { componentInventory } from "../scripts/runtime/inventory.mjs";
import { validateUpdateCandidate } from "../src/main-process/updates/policy.js";
import { renderRedistributionReview } from "../scripts/runtime/review-packet.mjs";

const roots = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "animama-manifest-"));
  roots.push(root);
  writeFileSync(path.join(root, "data.json"), "{}");
  chmodSync(path.join(root, "data.json"), 0o644);
  return root;
}

describe("desktop runtime packaging", () => {
  it.skipIf(!symlinksAvailable)(
    "includes bundled dependency notices without following symlinks or nested dependencies",
    () => {
      const root = fixture();
      for (const name of ["desktop", "web"]) {
        mkdirSync(path.join(root, name));
        writeFileSync(
          path.join(root, name, "package.json"),
          JSON.stringify({
            name,
            private: true,
            dependencies: { vendor: "1.0.0" },
          }),
        );
      }
      const vendor = path.join(root, "node_modules/vendor");
      mkdirSync(vendor, { recursive: true });
      writeFileSync(
        path.join(vendor, "package.json"),
        JSON.stringify({ name: "vendor", version: "1.0.0", license: "MIT" }),
      );
      for (const name of [
        "LICENSE",
        "lib-vendor/d3/LICENSE",
        "dist/bundle.js.LICENSE.txt",
        "dist/THIRD_PARTY_NOTICES.md",
        "dist/icons/copyright.js",
        "dist/icons/copyright.js.map",
        "node_modules/undeclared/LICENSE",
      ]) {
        mkdirSync(path.dirname(path.join(vendor, name)), { recursive: true });
        writeFileSync(path.join(vendor, name), name);
      }
      symlinkSync(
        path.join(root, "data.json"),
        path.join(vendor, "NOTICE.txt"),
      );
      symlinkSync(root, path.join(vendor, "linked"));
      const record = javascriptLicenses(root).records.find(
        (item) => item.name === "vendor",
      );
      expect(record.notices).toEqual([
        { path: "LICENSE", text: "LICENSE" },
        {
          path: "dist/THIRD_PARTY_NOTICES.md",
          text: "dist/THIRD_PARTY_NOTICES.md",
        },
        {
          path: "dist/bundle.js.LICENSE.txt",
          text: "dist/bundle.js.LICENSE.txt",
        },
        { path: "lib-vendor/d3/LICENSE", text: "lib-vendor/d3/LICENSE" },
      ]);
    },
  );

  it("loads every checked-in static license notice", () => {
    const policy = JSON.parse(
      readFileSync(
        new URL("../runtime/license-sources.json", import.meta.url),
        "utf8",
      ),
    );
    for (const group of policy.groups) {
      for (const name of group.notice_files ?? []) {
        const notice = readStaticLicenseNotice(name);
        expect(notice.path).toBe(name);
        expect(notice.text.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("ships the downloadable speech-to-text notices with every app", () => {
    // Speech models are downloaded later, but their notices are bundled.
    const policy = JSON.parse(
      readFileSync(
        new URL("../runtime/license-sources.json", import.meta.url),
        "utf8",
      ),
    );
    const notices = Object.fromEntries(
      policy.groups.map((group) => [group.id, group.notice_files]),
    );
    expect(notices["parakeet-input"]).toEqual([
      "parakeet-attribution.txt",
      "parakeet-onnx-asr-mit.txt",
    ]);
    expect(notices["parakeet-webgpu-input"]).toEqual([
      "parakeet-webgpu-attribution.txt",
    ]);
    expect(readStaticLicenseNotice("parakeet-onnx-asr-mit.txt").text).toContain(
      "MIT",
    );
    const sensevoice = [
      "sensevoice-attribution.txt",
      "sensevoice-funasr-model-license.txt",
    ];
    expect(notices["sensevoice-input"]).toEqual(sensevoice);
    expect(notices["sensevoice-webgpu-input"]).toEqual(sensevoice);
    expect(
      readStaticLicenseNotice("sensevoice-funasr-model-license.txt").text,
    ).toContain("FunASR Model Open Source License Agreement");
  });

  it("ships the Apache-2.0 terms of the bundled Chinese conversion tables", () => {
    // opencc-js's own scan finds only its MIT LICENSE; the tables it bundles
    // come from opencc-data under Apache-2.0.
    const policy = JSON.parse(
      readFileSync(
        new URL("../runtime/license-sources.json", import.meta.url),
        "utf8",
      ),
    );
    const group = policy.groups.find(
      (entry) => entry.id === "opencc-dictionary-data",
    );
    expect(group.notice_files).toEqual(["opencc-data-apache-2.0.txt"]);
    const notice = readStaticLicenseNotice("opencc-data-apache-2.0.txt").text;
    expect(notice).toContain("opencc-data");
    expect(notice).toContain("Apache License");
  });

  it("carries the adapted-code and Hey API records from licenses/third-party", () => {
    const policy = JSON.parse(
      readFileSync(
        new URL("../runtime/license-sources.json", import.meta.url),
        "utf8",
      ),
    );
    const group = policy.groups.find((item) => item.id === "adapted-code");
    expect(group.license_record_files).toEqual(
      expect.arrayContaining([
        "adapted-code.md",
        "code-hey-api-LICENSE.md",
        "code-shadcn-ui-LICENSE.md",
        "code-ai-elements-LICENSE.txt",
        "code-Apache-2.0.txt",
        "code-letta-LICENSE.txt",
        "code-openai-agents-LICENSE.txt",
      ]),
    );
    expect(licenseRecordFiles(policy)).toEqual(
      [...group.license_record_files].sort(),
    );
    for (const name of licenseRecordFiles(policy)) {
      const record = readLicenseRecord(name);
      expect(record.path).toBe(`licenses/third-party/${name}`);
      expect(record.text.trim().length).toBeGreaterThan(0);
    }
    expect(readLicenseRecord("code-hey-api-LICENSE.md").text).toContain(
      "Hey API",
    );
  });

  it.each([
    "../adapted-code.md",
    "art-NOTICES.md",
    "code-and-models.md",
    "code-x-LICENSE.md/../../LICENSE",
    "code-Hey-LICENSE.md",
  ])("rejects licence record path %s", (name) => {
    expect(() => readLicenseRecord(name)).toThrow(
      "Invalid licence record path",
    );
  });

  it("credits no excluded pack in the Included content attribution", () => {
    const text = readStaticLicenseNotice(
      "included-content-attribution.txt",
    ).text;
    expect(text).not.toMatch(/LeLu/iu);
    // Only CC0 derivatives of these packs ship, never their licence files.
    expect(text).not.toMatch(/packaged (?:License\.txt|LICENSE & CREDITS)/u);
  });

  it.each([
    "../notice.txt",
    "/notice.txt",
    "sub/notice.txt",
    "sub\\notice.txt",
    ".hidden.txt",
    "notice.html",
  ])("rejects unsafe static notice path %s", (name) => {
    expect(() => readStaticLicenseNotice(name)).toThrow(
      "Invalid static license notice path",
    );
  });

  it("inventories a clean desktop and web workspace without a retired server directory", () => {
    const root = fixture();
    for (const name of ["desktop", "web", "node_modules/shared-fixture"]) {
      const folder = path.join(root, name);
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        path.join(folder, "package.json"),
        JSON.stringify({
          name: path.basename(name),
          version: "1.0.0",
          license: "MIT",
          ...(name === "desktop" || name === "web"
            ? { dependencies: { "shared-fixture": "1.0.0" } }
            : {}),
        }),
      );
      writeFileSync(path.join(folder, "LICENSE"), "Fixture notice");
    }
    expect(existsSync(path.join(root, "server"))).toBe(false);
    const inventory = javascriptLicenses(root);
    expect(inventory.records.map((record) => record.id)).toEqual([
      "npm:desktop@1.0.0",
      "npm:shared-fixture@1.0.0",
      "npm:web@1.0.0",
    ]);
    expect(inventory.absentOptional).toEqual([]);
    expect(
      inventory.records.every((record) => record.notices.length === 1),
    ).toBe(true);
  });

  it("renders the exact active/deferred redistribution review state", () => {
    const root = fixture();
    const render = (report, measured) =>
      renderRedistributionReview({
        target: { output: root, runtime: path.join(root, "runtime") },
        manifest: { build_id: "build-1", files: [{ path: "one" }] },
        inventory: {
          pending_review: ["one"],
          records: [{ license: "MIT" }],
        },
        sizes: {
          installed_bytes: 10,
          download_bytes: 5,
          packs: { "expanded-included-content": measured },
        },
        packReport: {
          reports: [{ id: "expanded-included-content", ...report }],
        },
        inventorySha256: "b".repeat(64),
      });
    const active = render(
      {
        state: "redistribution_review_required",
        inventory_sha256: "a".repeat(64),
      },
      { installed_bytes: 4, download_bytes: 3 },
    );
    expect(active).toContain(
      "`expanded-included-content` | `redistribution_review_required`",
    );
    expect(active).toContain("`NOASSERTION` records: 0");
    const deferred = render(
      { state: "deferred" },
      { installed_bytes: null, download_bytes: null, state: "deferred" },
    );
    expect(deferred).toContain(
      "`expanded-included-content` | `deferred` | Not required",
    );
  });

  it("removes only the explicitly excluded legacy portraits from desktop web output", () => {
    const root = fixture();
    writeFileSync(path.join(root, "keep.png"), "approved");
    for (const name of excludedDesktopWebAssets)
      writeFileSync(path.join(root, name), "unapproved");
    expect(() => assertDesktopWebAssets(root)).toThrow(
      "Unapproved desktop public asset",
    );
    excludeDesktopWebAssets(root);
    expect(readFileSync(path.join(root, "keep.png"), "utf8")).toBe("approved");
    expect(() => assertDesktopWebAssets(root)).not.toThrow();
    excludeDesktopWebAssets(root);
  });
  it("rejects staged web files that contain the build user's home directory", async () => {
    const web = fixture();
    const needles = homeDirectoryNeedles("/Users/builder", "darwin");
    const manifest = (key) =>
      writeFileSync(
        path.join(web, ".vite/manifest.json"),
        JSON.stringify({
          [key]: { file: "assets/leaf-a1b2c3d4.webp", src: key },
        }),
      );
    mkdirSync(path.join(web, ".vite"));
    manifest("../../content/leaf.png");
    // Vendored files may carry their upstream authors' paths.
    writeFileSync(
      path.join(web, "tokenizer.model"),
      "/home/trainer/data/text.txt",
    );
    await expect(
      assertNoHomeDirectoryPaths(web, needles),
    ).resolves.toBeUndefined();

    manifest("/Users/builder/checkout/content/leaf.png");
    await expect(assertNoHomeDirectoryPaths(web, needles)).rejects.toThrow(
      "Staged web file contains the build user's home directory: .vite/manifest.json",
    );
  });
  it("keeps public stage scenes while rejecting Included alias copies", () => {
    const web = fixture();
    const publicRoot = fixture();
    for (const root of [web, publicRoot]) {
      mkdirSync(path.join(root, "background"), { recursive: true });
      writeFileSync(path.join(root, "background/cafe-light.webp"), "scene");
    }
    excludeDesktopWebAssets(web);
    expect(
      readFileSync(path.join(web, "background/cafe-light.webp"), "utf8"),
    ).toBe("scene");
    expect(() => assertNoIncludedAliasCopies(web, publicRoot)).not.toThrow();

    writeFileSync(path.join(web, "background/cafe-light.webp"), "changed");
    expect(() => assertNoIncludedAliasCopies(web, publicRoot)).toThrow(
      "compatibility alias: background/cafe-light.webp",
    );
    writeFileSync(path.join(web, "background/cafe-light.webp"), "scene");
    writeFileSync(path.join(web, "background/included.webp"), "appearance");
    expect(() => assertNoIncludedAliasCopies(web, publicRoot)).toThrow(
      "compatibility alias: background/included.webp",
    );
    rmSync(path.join(web, "background/included.webp"));
    for (const route of includedAliasRoutes.filter((r) => r !== "background")) {
      mkdirSync(path.join(web, route), { recursive: true });
      writeFileSync(path.join(web, route, "copied.png"), "duplicate");
      expect(() => assertNoIncludedAliasCopies(web, publicRoot)).toThrow(
        `compatibility alias: ${route}/copied.png`,
      );
      rmSync(path.join(web, route), { recursive: true });
    }
  });
  it.skipIf(!symlinksAvailable)(
    "rejects a symlinked compatibility route",
    () => {
      const web = fixture();
      symlinkSync(fixture(), path.join(web, "background"), "dir");
      expect(() => assertNoIncludedAliasCopies(web, fixture())).toThrow(
        "compatibility alias: background",
      );
    },
  );
  it.skipIf(process.platform !== "darwin")(
    "audits a real native binary whose name has spaces and parentheses",
    () => {
      const root = fixture();
      const source = path.join(root, "helper.c");
      writeFileSync(source, "int main(void) { return 0; }\n");
      const helper = "Electron Helper (GPU)";
      const compile = spawnSync(
        "/usr/bin/clang",
        [
          "-arch",
          "arm64",
          "-mmacosx-version-min=15.0",
          source,
          "-o",
          path.join(root, helper),
        ],
        { encoding: "utf8" },
      );
      expect({ status: compile.status, stderr: compile.stderr }).toEqual({
        status: 0,
        stderr: "",
      });
      expect(auditMacosMinimum(root, [helper], "15.0")).toEqual([
        { path: helper, minimum_macos: ["15.0"] },
      ]);
    },
  );

  it("checks the native deployment minimum independently of the SDK and host", () => {
    const modern =
      "\nLoad command 0\n cmd LC_BUILD_VERSION\n platform 1\n minos 14.0\n sdk 26.2\n";
    expect(() => assertMacosMinimum(modern, "13.0")).toThrow(
      "requires macOS 14.0",
    );
    expect(assertMacosMinimum(modern, "14.0.0")).toEqual(["14.0"]);
    expect(
      assertMacosMinimum(
        "\nLoad command 0\n cmd LC_VERSION_MIN_MACOSX\n version 10.15\n sdk 14.0\n",
        "13.0",
      ),
    ).toEqual(["10.15"]);
    expect(() =>
      assertMacosMinimum(modern.replace("minos 14.0", "minos 14.1"), "14.0"),
    ).toThrow("above advertised");
    expect(() =>
      assertMacosMinimum(modern.replace("platform 1", "platform 2"), "14.0"),
    ).toThrow("does not target macOS");
    expect(() => assertMacosMinimum("sdk 14.0", "13.0")).toThrow(
      "no macOS deployment",
    );
  });

  it("checks only arm64 native files and identifies the incompatible staged member", () => {
    const root = fixture();
    writeFileSync(
      path.join(root, "native.so"),
      Buffer.from("cffaedfe00000000", "hex"),
    );
    const runner = vi.fn(
      () =>
        "\nLoad command 0\n cmd LC_BUILD_VERSION\n platform 1\n minos 14.0\n sdk 26.2\n",
    );
    expect(() =>
      auditMacosMinimum(root, ["data.json", "native.so"], "13.0", runner),
    ).toThrow("native.so: Native binary requires macOS 14.0");
    expect(runner).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/otool",
      ["-arch", "arm64", "-l", "/dev/fd/3"],
      { capture: true, extraStdio: [expect.any(Number)] },
    );
  });

  it.each([
    { status: [{ provider: "openai", configured: false }], removed: true },
    { status: [], removed: false },
    { status: [{ provider: "openai", configured: true }], removed: false },
  ])(
    "claims smoke credential removal only for an unconfigured OpenAI status ($status)",
    async ({ status, removed }) => {
      vi.stubGlobal("window", {
        animamaDesktop: { credentials: { list: async () => status } },
      });
      await expect(temporarySmokeProviderRemoved()).resolves.toBe(removed);
    },
  );

  it("keeps public testing previews out of the stable feed and refuses mutation of stable releases", () => {
    const names = [
      "Animama-0.1.0-arm64.dmg",
      "expanded-included-content-0.1.0-data-only.tar.zst",
      "THIRD_PARTY_NOTICES.txt",
      "latest-mac.yml",
      "manual-acceptance.json",
      "smoke-name-report.json",
    ];
    expect(
      previewAssets({ files: names.map((name) => ({ name })) }).map(
        (file) => file.name,
      ),
    ).toEqual(names.slice(0, 3));
    const remote = { id: 1, tag_name: "v0.1.0", draft: true, prerelease: true };
    expect(mayResumeRelease(remote, "0.1.0")).toBe(true);
    expect(mayResumeRelease({ ...remote, draft: false }, "0.1.0")).toBe(true);
    expect(
      mayResumeRelease({ ...remote, draft: false, prerelease: false }, "0.1.0"),
    ).toBe(false);
    expect(mayResumeRelease(remote, "0.2.0")).toBe(false);
  });
  it("validates candidate coordinates, matching publisher/release URLs and explicit review without network access", () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const distributions = {
      r2: {
        base_url: "https://downloads.example.test/desktop",
        bucket: "example-releases",
      },
      github: { owner: "example", repo: "releases" },
    };
    const policy = {
      schema: "animama-release-policy/4",
      updates: "offered",
      channel: "stable",
      distributions,
      distribution_basis: {
        commercial: false,
        pocket_tts_onnx_license: "CC-BY-4.0",
      },
      redistribution_reviews: {
        "darwin-arm64": {
          inventory_sha256: "a".repeat(64),
          reviewed_by: "Fixture reviewer",
          reviewed_on: "2026-09-01",
        },
      },
    };
    const packs = {
      macos: {
        team_id: "TESTTEAM01",
        signing_identity: "Developer ID Application: Fixture (TESTTEAM01)",
      },
      packs: { "expanded-included-content": { release_status: "active" } },
    };
    const r2 = validateReleasePolicy(policy, packs, "0.1.0", {
      distribution: "r2",
    });
    expect(r2.activePackIds).toEqual(["expanded-included-content"]);
    expect(r2.distribution).toEqual({ name: "r2", ...distributions.r2 });
    expect(r2.packReleaseBase).toBe(
      "https://downloads.example.test/desktop/v0.1.0",
    );
    expect(r2.updatePolicy).toEqual({
      schema: "animama-update-policy/3",
      distribution: {
        kind: "r2",
        base_url: "https://downloads.example.test/desktop",
      },
      channel: "stable",
      updates: "offered",
      team_id: "TESTTEAM01",
    });
    const github = validateReleasePolicy(policy, packs, "0.1.0", {
      distribution: "github",
    });
    expect(github.packReleaseBase).toBe(
      "https://github.com/example/releases/releases/download/v0.1.0",
    );
    expect(github.updatePolicy.distribution).toEqual({
      kind: "github",
      owner: "example",
      repo: "releases",
    });
    // The final release seals the end of updates and offers no pack.
    const deferred = {
      ...packs,
      packs: Object.fromEntries(
        Object.keys(packs.packs).map((id) => [
          id,
          { release_status: "deferred" },
        ]),
      ),
    };
    const ended = validateReleasePolicy(
      { ...policy, updates: "ended" },
      deferred,
      "0.1.0",
      { distribution: "r2" },
    );
    expect(ended.updatePolicy.updates).toBe("ended");
    expect(ended.activePackIds).toEqual([]);
    expect(() =>
      validateReleasePolicy({ ...policy, updates: "ended" }, packs, "0.1.0"),
    ).toThrow("no feature pack can be active");
    const { updates: _updates, ...unsealed } = policy;
    for (const value of [
      unsealed,
      { ...policy, updates: "paused" },
      { ...policy, schema: "animama-release-policy/3" },
    ])
      expect(() => validateReleasePolicy(value, packs, "0.1.0")).toThrow(
        "intended installer/update destinations",
      );
    expect(() =>
      validateReleasePolicy({ ...policy }, { ...packs, packs: {} }, "0.1.0"),
    ).toThrow("explicit active or deferred");
    // The retired document pack is not a release input any more.
    expect(() =>
      validateReleasePolicy(
        policy,
        {
          ...packs,
          packs: {
            ...packs.packs,
            "document-processing": { release_status: "deferred" },
          },
        },
        "0.1.0",
      ),
    ).toThrow("explicit active or deferred");
    expect(() =>
      validateReleasePolicy({ ...policy, distributions: null }, packs, "0.1.0"),
    ).toThrow("intended installer/update destinations");
    for (const base_url of [
      "http://downloads.example.test/desktop",
      "https://downloads.example.test/desktop/",
      "https://downloads.example.test:8443/desktop",
      "https://user@downloads.example.test/desktop",
      "https://downloads.example.test/desktop?x=1",
    ])
      expect(() =>
        validateReleasePolicy(
          {
            ...policy,
            distributions: {
              ...distributions,
              r2: { ...distributions.r2, base_url },
            },
          },
          packs,
          "0.1.0",
        ),
      ).toThrow("intended installer/update destinations");
    expect(() =>
      validateReleasePolicy(
        {
          ...policy,
          distribution_basis: {
            ...policy.distribution_basis,
            commercial: true,
          },
        },
        packs,
        "0.1.0",
      ),
    ).toThrow("noncommercial installer/update policy");
    expect(() =>
      validateReleasePolicy(
        { ...policy, redistribution_reviews: {} },
        packs,
        "0.1.0",
      ),
    ).toThrow("human redistribution review");
    // A receipt binds one target's inventory; it never stands in for another.
    expect(() =>
      validateReleasePolicy(policy, packs, "0.1.0", { target: "win32-x64" }),
    ).toThrow("human redistribution review");
    expect(() =>
      validateReleasePolicy(
        {
          ...policy,
          redistribution_reviews: {
            ...policy.redistribution_reviews,
            "linux-x64": policy.redistribution_reviews["darwin-arm64"],
          },
        },
        packs,
        "0.1.0",
      ),
    ).toThrow("human redistribution review");
    expect(() =>
      validateReleasePolicy({ ...policy, token: "secret" }, packs, "0.1.0"),
    ).toThrow();
    expect(() =>
      validateReleasePolicy(
        policy,
        {
          ...packs,
          release_base_url:
            "https://github.com/other/repo/releases/download/v0.1.0",
        },
        "0.1.0",
      ),
    ).toThrow("derived from the selected distribution");
    expect(request).not.toHaveBeenCalled();
  });

  it("selects the build-time distribution from ANIMAMA_RELEASE_DISTRIBUTION, defaulting to R2", () => {
    expect(selectedDistribution({})).toBe("r2");
    expect(selectedDistribution({ ANIMAMA_RELEASE_DISTRIBUTION: "" })).toBe(
      "r2",
    );
    expect(
      selectedDistribution({ ANIMAMA_RELEASE_DISTRIBUTION: "github" }),
    ).toBe("github");
    expect(() =>
      selectedDistribution({ ANIMAMA_RELEASE_DISTRIBUTION: "s3" }),
    ).toThrow("ANIMAMA_RELEASE_DISTRIBUTION must be r2 or github");
  });

  it("derives a retained pack's release folder for either distribution", () => {
    expect(
      releaseTagBase(
        { name: "r2", base_url: "https://downloads.example.test/desktop" },
        "v0.1.0",
      ),
    ).toBe("https://downloads.example.test/desktop/v0.1.0");
    expect(
      releaseTagBase(
        { name: "github", owner: "example", repo: "releases" },
        "v0.1.0",
      ),
    ).toBe("https://github.com/example/releases/releases/download/v0.1.0");
  });

  it.each([
    ["private", new Response(JSON.stringify({ private: true }))],
    ["missing or hidden", new Response(null, { status: 404 })],
    ["unavailable", new Response(null, { status: 503 })],
    ["malformed", new Response("not JSON")],
    ["missing visibility", new Response("{}")],
  ])(
    "refuses publication when the anonymous repository is %s",
    async (_, response) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      await expect(
        isPublicReleaseRepository({ owner: "example", repo: "releases" }),
      ).resolves.toBe(false);
    },
  );

  it("checks publication visibility without authentication and fails closed on network errors", async () => {
    const request = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ private: false })));
    vi.stubGlobal("fetch", request);
    const repository = { owner: "example", repo: "releases" };
    await expect(isPublicReleaseRepository(repository)).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith(
      "https://api.github.com/repos/example/releases",
      {
        headers: { Accept: "application/vnd.github+json" },
        redirect: "error",
        signal: expect.any(AbortSignal),
      },
    );
    request.mockRejectedValue(new Error("offline"));
    await expect(isPublicReleaseRepository(repository)).resolves.toBe(false);
  });

  it("reaches native candidate packaging without querying a private GitHub repository", async () => {
    // Exercise the real candidate preflight, stopping before any native build/signing.
    const root = fixture();
    const output = path.join(root, "stage");
    const runtime = path.join(output, "runtime");
    const source = path.join(root, "inputs");
    mkdirSync(path.join(runtime, "licenses"), { recursive: true });
    mkdirSync(source);
    const json = (file, value) => writeFileSync(file, JSON.stringify(value));
    json(path.join(runtime, "licenses/inventory.json"), {});
    json(path.join(output, "audit-report.json"), {});
    json(path.join(root, "package.json"), { version: "0.1.0" });
    const github = { owner: "example", repo: "private-releases" };
    const r2 = {
      base_url: "https://downloads.example.test/desktop",
      bucket: "example-releases",
    };
    json(path.join(source, "release-policy.json"), {
      schema: "animama-release-policy/4",
      updates: "offered",
      distributions: { r2, github },
      channel: "stable",
      distribution_basis: {
        commercial: false,
        pocket_tts_onnx_license: "CC-BY-4.0",
      },
      redistribution_reviews: {
        "darwin-arm64": {
          inventory_sha256: sha256(
            path.join(runtime, "licenses/inventory.json"),
          ),
          reviewed_by: "Fixture reviewer",
          reviewed_on: "2026-09-01",
        },
      },
    });
    json(path.join(source, "feature-pack-releases.json"), {
      macos: {
        team_id: "TESTTEAM01",
        signing_identity: "Developer ID Application: Fixture (TESTTEAM01)",
      },
      packs: { "expanded-included-content": { release_status: "active" } },
    });
    json(path.join(runtime, "pack-catalog.json"), {
      entries: [{ id: "expanded-included-content", signing: null }],
    });
    json(path.join(runtime, "update-policy.json"), {
      schema: "animama-update-policy/3",
      distribution: { kind: "r2", base_url: r2.base_url },
      channel: "stable",
      updates: "offered",
      team_id: "TESTTEAM01",
    });
    const request = vi
      .fn()
      .mockResolvedValue(new Response("{}", { status: 404 }));
    vi.stubGlobal("fetch", request);
    vi.stubEnv("ANIMAMA_MACOS_NOTARY_PROFILE", "fixture-notary");
    vi.stubEnv("ANIMAMA_RELEASE_DISTRIBUTION", "");
    const stop = new Error("Stop at native builder boundary");
    const build = vi.fn().mockRejectedValue(stop);
    const run = vi.fn();
    vi.resetModules();
    vi.doMock("node:fs", async () => ({
      ...(await vi.importActual("node:fs")),
      statfsSync: () => ({ bavail: 16n * 1024n ** 3n, bsize: 1n }),
    }));
    vi.doMock("../scripts/runtime/common.mjs", async () => ({
      ...(await vi.importActual("../scripts/runtime/common.mjs")),
      desktopRoot: root,
      sourceRoot: source,
      parseTarget: () => ({ output, runtime }),
      run,
    }));
    vi.doMock("../scripts/runtime/icon.mjs", () => ({
      macIcon: "fixture.icns",
    }));
    vi.doMock("electron-builder", () => ({
      build,
      Arch: { arm64: "arm64" },
      Platform: { MAC: { createTarget: () => "fixture-target" } },
    }));
    const signMacApp = vi.fn();
    vi.doMock("../scripts/runtime/sign-macos.mjs", () => ({ signMacApp }));
    try {
      const { releaseMac } =
        await import("../scripts/runtime/release-macos.mjs");
      await expect(releaseMac()).rejects.toBe(stop);
      expect(request).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledWith(process.execPath, [
        path.join(root, "scripts/runtime/audit.mjs"),
        "--platform",
        "darwin",
        "--arch",
        "arm64",
      ]);
      expect(build).toHaveBeenCalledWith(
        expect.objectContaining({
          publish: "never",
          config: expect.objectContaining({
            forceCodeSigning: true,
            publish: [
              { provider: "generic", url: r2.base_url, channel: "latest" },
            ],
            mac: expect.objectContaining({
              identity: "Fixture (TESTTEAM01)",
            }),
          }),
        }),
      );
      const { macBuilderOptions, parseMacReleaseArgs } =
        await import("../scripts/runtime/release-macos.mjs");
      const submissionId = "a6210454-8054-477c-9b26-b752441828c8";
      expect(
        parseMacReleaseArgs(["--resume-app-notarization", submissionId]),
      ).toEqual({ submissionId, rehearsal: false });
      expect(parseMacReleaseArgs(["--signing-rehearsal"])).toEqual({
        submissionId: null,
        rehearsal: true,
      });
      expect(() =>
        parseMacReleaseArgs(["--signing-rehearsal", "--skip-review"]),
      ).toThrow("Expected no arguments");
      expect(() => parseMacReleaseArgs(["--resume"])).toThrow(
        "Expected no arguments",
      );
      expect(() =>
        parseMacReleaseArgs(["--resume-app-notarization", "not-a-uuid"]),
      ).toThrow("submission UUID");
      const resumed = macBuilderOptions({
        app: "/tmp/Animama.app",
        icon: "fixture.icns",
        release: {
          version: "0.1.0",
          distribution: { name: "github", ...github },
          publisher: {
            signing_identity: "Developer ID Application: Fixture (TESTTEAM01)",
          },
        },
      });
      expect(resumed.prepackaged).toBe("/tmp/Animama.app");
      expect(resumed.config.publish).toEqual([
        {
          provider: "github",
          ...github,
          private: false,
          releaseType: "release",
        },
      ]);
      expect(resumed.config.mac).not.toHaveProperty("sign");
      // A rehearsal needs neither a notarization profile nor a matching
      // review receipt, and still signs through the hook in rehearsal mode.
      const inventory = path.join(runtime, "licenses/inventory.json");
      json(inventory, { changed: true });
      await expect(releaseMac()).rejects.toThrow("Redistribution review");
      vi.stubEnv("ANIMAMA_MACOS_NOTARY_PROFILE", "");
      await expect(releaseMac()).rejects.toThrow(
        "notarization Keychain profile",
      );
      await expect(releaseMac(["--signing-rehearsal"])).rejects.toBe(stop);
      build.mock.lastCall[0].config.mac.sign({ app: "/tmp/Animama.app" });
      expect(signMacApp).toHaveBeenCalledWith("/tmp/Animama.app", {
        rehearsal: true,
      });
      json(inventory, {});
      vi.stubEnv("ANIMAMA_MACOS_NOTARY_PROFILE", "fixture-notary");
      // Any pack beyond the active ones, such as the retired document pack,
      // keeps a stale catalog out of the release.
      json(path.join(runtime, "pack-catalog.json"), {
        entries: ["document-processing", "expanded-included-content"].map(
          (id) => ({ id, signing: null }),
        ),
      });
      await expect(releaseMac()).rejects.toThrow(
        "deferred packs must be absent",
      );
      json(path.join(runtime, "pack-catalog.json"), {
        entries: [{ id: "expanded-included-content", signing: null }],
      });
      // An R2 stage cannot be packaged as a GitHub candidate, or vice versa.
      vi.stubEnv("ANIMAMA_RELEASE_DISTRIBUTION", "github");
      await expect(releaseMac()).rejects.toThrow(
        "ANIMAMA_RELEASE_DISTRIBUTION",
      );
      expect(build).toHaveBeenCalledTimes(2);
    } finally {
      for (const module of [
        "node:fs",
        "../scripts/runtime/common.mjs",
        "../scripts/runtime/icon.mjs",
        "electron-builder",
        "../scripts/runtime/sign-macos.mjs",
      ])
        vi.doUnmock(module);
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it.each(["--confirm-preview-publication", "--confirm-publication"])(
    "refuses %s for a private repository before preparing artifacts or uploading",
    async (operation) => {
      const github = {
        kind: "github",
        owner: "example",
        repo: "private-releases",
      };
      const request = vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({ private: true })));
      vi.stubGlobal("fetch", request);
      const verifyIndex = vi.fn();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const previousArgs = process.argv;
      const previousExitCode = process.exitCode;
      process.argv = [process.execPath, "publish-macos.mjs", operation];
      vi.resetModules();
      vi.doMock("../scripts/runtime/release-policy.mjs", () => ({
        isPublicReleaseRepository,
        loadReleasePolicy: () => ({
          distribution: {
            name: "github",
            owner: "example",
            repo: "private-releases",
          },
          updatePolicy: { distribution: github },
        }),
      }));
      vi.doMock("../scripts/runtime/release-artifacts.mjs", async () => ({
        ...(await vi.importActual("../scripts/runtime/release-artifacts.mjs")),
        candidateDistribution: () => github,
        verifyArtifactIndex: verifyIndex,
      }));
      try {
        await import("../scripts/runtime/publish-macos.mjs");
        expect(process.exitCode).toBe(1);
        expect(log).toHaveBeenCalledWith(
          "Publication requires an anonymously readable public release repository",
        );
        expect(verifyIndex).not.toHaveBeenCalled();
        expect(request).toHaveBeenCalledTimes(1);
        expect(request.mock.calls[0][1]).not.toHaveProperty("body");
      } finally {
        process.argv = previousArgs;
        process.exitCode = previousExitCode;
        log.mockRestore();
        vi.doUnmock("../scripts/runtime/release-policy.mjs");
        vi.doUnmock("../scripts/runtime/release-artifacts.mjs");
        vi.resetModules();
      }
    },
  );

  it.each([
    [
      "a candidate built for another distribution",
      "github",
      "r2",
      "built for a different distribution",
    ],
    [
      "a candidate that records no distribution",
      "github",
      null,
      "records none",
    ],
  ])(
    "refuses %s before any network request",
    async (_label, selected, built, message) => {
      const distributions = {
        r2: { kind: "r2", base_url: "https://downloads.example.test/desktop" },
        github: { kind: "github", owner: "example", repo: "releases" },
      };
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const previousArgs = process.argv;
      const previousExitCode = process.exitCode;
      process.argv = [
        process.execPath,
        "publish-macos.mjs",
        "--confirm-preview-publication",
      ];
      vi.resetModules();
      vi.doMock("../scripts/runtime/release-policy.mjs", () => ({
        isPublicReleaseRepository,
        loadReleasePolicy: () => ({
          distribution: { name: selected },
          updatePolicy: { distribution: distributions[selected] },
        }),
      }));
      vi.doMock("../scripts/runtime/release-artifacts.mjs", async () => ({
        ...(await vi.importActual("../scripts/runtime/release-artifacts.mjs")),
        candidateDistribution: () => (built ? distributions[built] : null),
      }));
      try {
        await import("../scripts/runtime/publish-macos.mjs");
        expect(process.exitCode).toBe(1);
        expect(log).toHaveBeenCalledWith(expect.stringContaining(message));
        expect(request).not.toHaveBeenCalled();
      } finally {
        process.argv = previousArgs;
        process.exitCode = previousExitCode;
        log.mockRestore();
        vi.doUnmock("../scripts/runtime/release-policy.mjs");
        vi.doUnmock("../scripts/runtime/release-artifacts.mjs");
        vi.resetModules();
      }
    },
  );

  it("checks an R2 candidate's public feed anonymously before any credential or report", async () => {
    const r2 = {
      kind: "r2",
      base_url: "https://downloads.example.test/desktop",
    };
    const request = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", request);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const verifyIndex = vi.fn();
    const previousArgs = process.argv;
    const previousExitCode = process.exitCode;
    process.argv = [
      process.execPath,
      "publish-macos.mjs",
      "--confirm-preview-publication",
    ];
    vi.resetModules();
    vi.doMock("../scripts/runtime/release-policy.mjs", () => ({
      isPublicReleaseRepository,
      loadReleasePolicy: () => ({
        version: "0.2.0",
        distribution: { name: "r2", ...r2, bucket: "example-releases" },
        updatePolicy: { distribution: r2 },
      }),
    }));
    vi.doMock("../scripts/runtime/release-artifacts.mjs", async () => ({
      ...(await vi.importActual("../scripts/runtime/release-artifacts.mjs")),
      candidateDistribution: () => r2,
      verifyArtifactIndex: verifyIndex,
    }));
    try {
      await import("../scripts/runtime/publish-macos.mjs");
      expect(process.exitCode).toBe(1);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("public R2 domain"),
      );
      expect(request).toHaveBeenCalledTimes(1);
      expect(String(request.mock.calls[0][0])).toMatch(
        /^https:\/\/downloads\.example\.test\/desktop\/latest-mac\.yml\?noCache=/u,
      );
      expect(request.mock.calls[0][1]).not.toHaveProperty("headers");
      expect(verifyIndex).not.toHaveBeenCalled();
    } finally {
      process.argv = previousArgs;
      process.exitCode = previousExitCode;
      log.mockRestore();
      vi.doUnmock("../scripts/runtime/release-policy.mjs");
      vi.doUnmock("../scripts/runtime/release-artifacts.mjs");
      vi.resetModules();
    }
  });

  it("publishes only artifacts covered by a passing pinned release scan", () => {
    const root = fixture();
    const files = [
      { name: "Animama-0.1.0-arm64.dmg", sha256: "a".repeat(64) },
      { name: "manual-acceptance.json", sha256: "b".repeat(64) },
    ];
    const receipt = {
      schema: "animama-release-scan/1",
      result: "pass",
      scanner: {
        name: "gitleaks",
        version: "8.30.1",
        canary: "detected",
        config_sha256: sha256(
          path.join(desktopRoot, "runtime/release-scan.gitleaks.toml"),
        ),
      },
      files: [{ name: "Animama-0.1.0-arm64.dmg", sha256: "a".repeat(64) }],
    };
    const write = (value) =>
      writeFileSync(
        path.join(root, "release-scan.json"),
        JSON.stringify(value),
      );
    expect(() => verifyScanReceipt(root, files)).toThrow(
      "passing release scan",
    );
    write(receipt);
    // Post-scan files (acceptance, smoke copies, regenerated index) are exempt.
    expect(() => verifyScanReceipt(root, files)).not.toThrow();
    write({ ...receipt, result: "fail" });
    expect(() => verifyScanReceipt(root, files)).toThrow(
      "passing release scan",
    );
    write({ ...receipt, scanner: { ...receipt.scanner, version: "8.0.0" } });
    expect(() => verifyScanReceipt(root, files)).toThrow(
      "passing release scan",
    );
    // A receipt produced with a different (possibly weakened) config is refused.
    write({
      ...receipt,
      scanner: { ...receipt.scanner, config_sha256: "d".repeat(64) },
    });
    expect(() => verifyScanReceipt(root, files)).toThrow(
      "passing release scan",
    );
    write(receipt);
    expect(() =>
      verifyScanReceipt(root, [{ ...files[0], sha256: "c".repeat(64) }]),
    ).toThrow("does not cover these exact artifacts");
  });

  it("signs a macOS rehearsal with no review receipt and nothing sent to Apple", async () => {
    const root = fixture();
    const source = path.join(root, "inputs");
    const app = path.join(root, "release/mac/Animama.app");
    const runtime = path.join(app, "Contents/Resources/runtime");
    mkdirSync(path.join(runtime, "licenses"), { recursive: true });
    mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
    mkdirSync(source);
    const json = (file, value) => writeFileSync(file, JSON.stringify(value));
    // A Mach-O magic number is all nestedCode needs to find native code.
    writeFileSync(
      path.join(app, "Contents/MacOS/Animama"),
      Buffer.from("cffaedfe00000000", "hex"),
    );
    json(path.join(root, "package.json"), { version: "0.1.0" });
    const r2 = {
      base_url: "https://downloads.example.test/desktop",
      bucket: "example-releases",
    };
    json(path.join(source, "release-policy.json"), {
      schema: "animama-release-policy/4",
      updates: "offered",
      distributions: { r2, github: { owner: "example", repo: "releases" } },
      channel: "stable",
      distribution_basis: {
        commercial: false,
        pocket_tts_onnx_license: "CC-BY-4.0",
      },
      redistribution_reviews: {},
    });
    json(path.join(source, "feature-pack-releases.json"), {
      macos: {
        team_id: "TESTTEAM01",
        signing_identity: "Developer ID Application: Fixture (TESTTEAM01)",
      },
      packs: {
        "expanded-included-content": { release_status: "deferred" },
      },
    });
    json(path.join(runtime, "licenses/inventory.json"), {});
    json(path.join(runtime, "update-policy.json"), {
      schema: "animama-update-policy/3",
      distribution: { kind: "r2", base_url: r2.base_url },
      channel: "stable",
      updates: "offered",
      team_id: "TESTTEAM01",
    });
    const files = inventoryTree(runtime);
    json(path.join(runtime, "manifest.json"), {
      app_version: "0.1.0",
      files,
      build_id: inventoryId(files),
    });
    const run = vi.fn();
    vi.resetModules();
    vi.doMock("../scripts/runtime/common.mjs", async () => ({
      ...(await vi.importActual("../scripts/runtime/common.mjs")),
      desktopRoot: root,
      sourceRoot: source,
      run,
    }));
    try {
      const { signMacApp } = await import("../scripts/runtime/sign-macos.mjs");
      signMacApp(app, { rehearsal: true });
      const commands = run.mock.calls.map(([command]) => command);
      expect(new Set(commands)).toEqual(new Set(["/usr/bin/codesign"]));
      // Nested code, the outer seal, its verification and each native leaf.
      expect(commands).toHaveLength(4);
      expect(
        existsSync(path.join(runtime, "licenses/REDISTRIBUTION_REVIEW.json")),
      ).toBe(false);
      expect(
        JSON.parse(
          readFileSync(path.join(root, "release/signing-report.json"), "utf8"),
        ),
      ).toMatchObject({
        release_ready: false,
        notarization: "not-submitted",
        staple: "none",
        gatekeeper: "not-assessed",
        native_files: ["Contents/MacOS/Animama"],
      });
    } finally {
      vi.doUnmock("../scripts/runtime/common.mjs");
      vi.resetModules();
    }
  });

  it("reads the distribution a runtime and a candidate were sealed for", () => {
    const root = fixture();
    const r2 = {
      kind: "r2",
      base_url: "https://downloads.example.test/desktop",
    };
    expect(candidateDistribution(root)).toBeNull();
    expect(() => sealedDistribution(root)).toThrow();
    writeFileSync(
      path.join(root, "update-policy.json"),
      JSON.stringify({ schema: "animama-update-policy/3", distribution: r2 }),
    );
    expect(sealedDistribution(root)).toEqual(r2);
    writeFileSync(
      path.join(root, "signing-report.json"),
      JSON.stringify({ release_ready: true, distribution: r2 }),
    );
    expect(candidateDistribution(root)).toEqual(r2);
    // A signing rehearsal's report never names a publishable distribution.
    writeFileSync(
      path.join(root, "signing-report.json"),
      JSON.stringify({ release_ready: false, distribution: r2 }),
    );
    expect(candidateDistribution(root)).toBeNull();
    writeFileSync(
      path.join(root, "signing-report.json"),
      JSON.stringify({ release_ready: true, distribution: { kind: "s3" } }),
    );
    expect(candidateDistribution(root)).toBeNull();
  });

  it("writes feed sizes and checksums from final bytes and detects later artifact replacement", async () => {
    const root = fixture();
    for (const extension of ["dmg", "zip"])
      writeFileSync(
        path.join(root, `Animama-0.1.0-arm64.${extension}`),
        `archive fixture ${extension}`,
      );
    const manifest = {
      app_version: "0.1.0",
      build_id: "a".repeat(64),
      minimum_os: "15.0",
    };
    const github = { kind: "github", owner: "example", repo: "releases" };
    const feed = await updateFeed(
      root,
      manifest,
      2000,
      { entries: [] },
      github,
    );
    // GitHub's provider supplies the tag from the release itself.
    expect(feed).not.toHaveProperty("tag");
    const candidate = validateUpdateCandidate(
      { ...feed, tag: "v0.1.0" },
      "0.0.9",
      github,
    );
    // R2 feeds sit above version folders and carry their own tag.
    const r2 = {
      kind: "r2",
      base_url: "https://downloads.example.test/desktop",
    };
    const r2Feed = await updateFeed(root, manifest, 2000, { entries: [] }, r2);
    expect(r2Feed.tag).toBe("v0.1.0");
    expect(r2Feed.files.map((file) => file.url)).toEqual([
      "v0.1.0/Animama-0.1.0-arm64.zip",
      "v0.1.0/Animama-0.1.0-arm64.dmg",
    ]);
    expect(r2Feed.path).toBe("v0.1.0/Animama-0.1.0-arm64.zip");
    expect(validateUpdateCandidate(r2Feed, "0.0.9", r2).downloadBytes).toBe(
      candidate.downloadBytes,
    );
    await expect(
      updateFeed(
        root,
        { app_version: "0.1.0", minimum_os: "13.0" },
        2000,
        { entries: [] },
        github,
      ),
    ).rejects.toThrow("macOS 15 runtime manifest");
    expect(candidate.downloadBytes).toBe(
      readFileSync(path.join(root, candidate.filename)).length,
    );
    writeArtifactIndex(
      root,
      "0.1.0",
      feed.files.map((file) => file.url),
    );
    expect(verifyArtifactIndex(root).files).toHaveLength(2);
    writeFileSync(path.join(root, candidate.filename), "replacement");
    expect(() => verifyArtifactIndex(root)).toThrow(
      "changed after verification",
    );
  });

  it("sanitizes network evidence while rejecting remote storage and second media hosts", () => {
    const origin = "http://127.0.0.1:41234";
    const local = classifySmokeRequest(
      `${origin}/v1/animas/private-owner/runtime/revisions/private-revision/files/private-file`,
      origin,
    );
    expect(local).toEqual({
      origin: "gateway",
      family: "typed-byte",
      forbidden: false,
    });
    for (const url of [
      "https://bucket.r2.cloudflarestorage.com/object?X-Amz-Signature=secret",
      "https://media.invalid/private-avatar.glb",
    ]) {
      const category = classifySmokeRequest(url, origin);
      expect(category.forbidden).toBe(true);
      expect(JSON.stringify(category)).not.toMatch(
        /secret|private-avatar|private-owner/u,
      );
    }
  });

  it("rejects obsolete or mismatched setup smoke evidence before publication", () => {
    const expected = {
      artifactSha256: "a".repeat(64),
      runtimeBuildId: "build-1",
    };
    const smoke = {
      passed: true,
      setup: "name",
      dmg_sha256: expected.artifactSha256,
      runtime_build_id: expected.runtimeBuildId,
      checks: {
        required_private_name: true,
        empty_name_rejected: true,
        blank_name_rejected: true,
        adult_confirmation_required: true,
        setup_steps: true,
        first_anima_chat: true,
        temporary_provider_removed: true,
        temporary_provider_removal_persists: true,
        exact_fuse_wire: true,
        publisher_signature: true,
        sealed_update_policy: true,
        debugging_switches_refused: true,
        copy_fuse_wire: true,
        copy_updates_unavailable: true,
        canonical_profile_untouched: true,
      },
    };
    const network = { violations: 0 };
    expect(acceptsRequiredNameSmoke(smoke, network, expected)).toBe(true);
    for (const invalid of [
      { ...smoke, setup: "skip" },
      { ...smoke, checks: { optional_name: true } },
      { ...smoke, checks: { ...smoke.checks, first_anima_chat: false } },
      { ...smoke, checks: { ...smoke.checks, setup_steps: false } },
      {
        ...smoke,
        checks: { ...smoke.checks, temporary_provider_removed: false },
      },
      {
        ...smoke,
        checks: { ...smoke.checks, temporary_provider_removal_persists: false },
      },
      { ...smoke, checks: { ...smoke.checks, exact_fuse_wire: false } },
      {
        ...smoke,
        checks: { ...smoke.checks, debugging_switches_refused: false },
      },
      { ...smoke, cleanup_required: "Manual key removal required" },
      { ...smoke, dmg_sha256: "b".repeat(64) },
      { ...smoke, runtime_build_id: "another-build" },
      { ...smoke, passed: false },
      null,
    ]) {
      expect(acceptsRequiredNameSmoke(invalid, network, expected)).toBe(false);
    }
    expect(acceptsRequiredNameSmoke(smoke, { violations: 1 }, expected)).toBe(
      false,
    );
  });

  it("does not substitute automated tests for exact native/manual artifact acceptance", () => {
    const accepted = {
      schema: "animama-macos-acceptance/1",
      app_version: "0.1.0",
      dmg_sha256: "a".repeat(64),
      reviewed_by: "Fixture reviewer",
      reviewed_on: "2026-09-01",
      prior_signed_version: "0.0.9",
      checks: Object.fromEntries(manualMacChecks.map((name) => [name, true])),
    };
    expect(
      validateManualAcceptance(accepted, "a".repeat(64), "0.1.0").checks
        .pocket_tts,
    ).toBe(true);
    expect(() =>
      validateManualAcceptance(accepted, "b".repeat(64), "0.1.0"),
    ).toThrow("exact DMG");
    expect(() =>
      validateManualAcceptance(
        { ...accepted, checks: { ...accepted.checks, microphone: false } },
        "a".repeat(64),
        "0.1.0",
      ),
    ).toThrow();
    expect(() =>
      validateManualAcceptance(
        { ...accepted, prior_signed_version: "0.2.0" },
        "a".repeat(64),
        "0.1.0",
      ),
    ).toThrow();
    // A build without active packs cannot exercise pack checks, so they are
    // neither required nor recorded.
    const packChecks = ["expanded_content", "pack_interruption"];
    const withoutPacks = {
      ...accepted,
      checks: Object.fromEntries(
        manualMacChecks
          .filter((name) => !packChecks.includes(name))
          .map((name) => [name, true]),
      ),
    };
    expect(() =>
      validateManualAcceptance(withoutPacks, "a".repeat(64), "0.1.0"),
    ).toThrow();
    expect(
      Object.keys(
        validateManualAcceptance(
          withoutPacks,
          "a".repeat(64),
          "0.1.0",
          "darwin-arm64",
          { packs: false },
        ).checks,
      ),
    ).toEqual(Object.keys(withoutPacks.checks));
  });

  it("orders native leaves before nested bundles so runtime hashes can be sealed last", () => {
    const root = fixture();
    for (const name of [
      "Contents/MacOS/Animama",
      "Contents/Frameworks/Helper.app/Contents/MacOS/Helper",
      "Contents/Resources/runtime/backend/native.so",
    ]) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), Buffer.from("feedfacf", "hex"));
    }
    const code = nestedCode(root, componentInventory(root));
    expect(code.native[0]).toBe(
      "Contents/Frameworks/Helper.app/Contents/MacOS/Helper",
    );
    expect(code.bundles).toEqual(["Contents/Frameworks/Helper.app"]);
    expect(code.native).toContain(
      "Contents/Resources/runtime/backend/native.so",
    );
  });

  it.each([
    [],
    ["--platform", "darwin", "--arch", "x64"],
    ["--platform", "../../", "--arch", "arm64"],
    ["--platform", "darwin", "--arch", "arm64", "--arhc", "arm64"],
  ])("rejects invalid target args before staging (%j)", (args) => {
    expect(() => parseTarget(args)).toThrow();
  });
  it.each(["/etc/passwd", "a/../b", "a//b", "a\\b", "a\u0000b", "C:/b"])(
    "rejects unsafe manifest paths (%s)",
    (name) => {
      expect(() => assertPortablePath(name)).toThrow();
    },
  );
  it("detects tampered and unexpected bytes", () => {
    const root = fixture();
    const inventory = inventoryTree(root);
    expect(assertInventory(root, inventory)).toEqual(inventory);
    writeFileSync(path.join(root, "data.json"), "changed");
    expect(() => assertInventory(root, inventory)).toThrow(
      "inventory mismatch",
    );
    writeFileSync(path.join(root, "data.json"), "{}");
    writeFileSync(path.join(root, "unexpected"), "new");
    expect(() => assertInventory(root, inventory)).toThrow(
      "inventory mismatch",
    );
  });
  it("removes Finder metadata and empty aliases without deleting application bytes", () => {
    const root = fixture();
    mkdirSync(path.join(root, "effects/vfx"), { recursive: true });
    writeFileSync(path.join(root, "effects/vfx/.DS_Store"), "metadata");
    removeFinderMetadata(root);
    expect(existsSync(path.join(root, "effects"))).toBe(false);
    expect(inventoryTree(root).map((file) => file.path)).toEqual(["data.json"]);
  });
  it.skipIf(!symlinksAvailable)(
    "rejects linked Finder metadata and staged links",
    () => {
      const root = fixture();
      symlinkSync(path.join(root, "data.json"), path.join(root, ".DS_Store"));
      expect(() => removeFinderMetadata(root)).toThrow("Non-regular");
      rmSync(path.join(root, ".DS_Store"));
      symlinkSync(path.join(root, "data.json"), path.join(root, "link"));
      expect(() => inventoryTree(root)).toThrow("Non-regular");
    },
  );
  // Windows has no POSIX execute bits.
  it.skipIf(process.platform === "win32")(
    "rejects executable-bit changes",
    () => {
      const root = fixture();
      const inventory = inventoryTree(root);
      chmodSync(path.join(root, "data.json"), 0o755);
      expect(() => assertInventory(root, inventory)).toThrow();
    },
  );
  it("does not allow a JS package to escape into developer node_modules", () => {
    const meta = (name, output = "dist/main.js") => ({
      inputs: {},
      outputs: { [output]: { imports: [{ path: name, external: true }] } },
    });
    for (const name of ["electron", "node:fs"])
      expect(() => assertBundledImports(meta(name))).not.toThrow();
    expect(() => assertBundledImports(meta("hono"))).toThrow(
      "Undeclared runtime import",
    );
    // A sandboxed preload has no Node modules to require.
    expect(() =>
      assertBundledImports(meta("electron", "dist/preload.cjs")),
    ).not.toThrow();
    expect(() =>
      assertBundledImports(meta("node:events", "dist/preload.cjs")),
    ).toThrow("Undeclared runtime import in dist/preload.cjs: node:events");
    expect(() =>
      assertBundledImports({
        inputs: { "node_modules/better-auth/index.js": {} },
        outputs: {},
      }),
    ).toThrow("Better Auth");
    for (const name of [
      "node_modules/hono/dist/index.js",
      "node_modules/@hono/node-server/dist/index.js",
      "../server/src/app.ts",
    ])
      expect(() =>
        assertBundledImports({ inputs: { [name]: {} }, outputs: {} }),
      ).toThrow("Hono");
  });
  it("stops staging when the frontend install does not match its lockfile", () => {
    // pnpm disables the check for commands its scripts run, as when
    // `pnpm desktop:mac:build` starts the stage.
    vi.stubEnv("pnpm_config_verify_deps_before_run", "false");
    const root = fixture();
    const { packageManager } = JSON.parse(
      readFileSync(path.join(frontendRoot, "package.json"), "utf8"),
    );
    const manifest = (dependencies) =>
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "probe",
          private: true,
          packageManager,
          dependencies,
        }),
      );
    writeFileSync(
      path.join(root, "pnpm-workspace.yaml"),
      'packages:\n  - "."\n',
    );
    manifest({});
    expect(() => assertFrontendDependenciesCurrent(root)).toThrow(
      "pnpm install --frozen-lockfile",
    );
    const [command, args] = pnpmCommand(["install", "--offline"]);
    expect(spawnSync(command, args, { cwd: root }).status).toBe(0);
    expect(() => assertFrontendDependenciesCurrent(root)).not.toThrow();
    // A pulled manifest change that was never installed.
    manifest({ "left-pad": "1.3.0" });
    expect(() => assertFrontendDependenciesCurrent(root)).toThrow(
      /does not satisfy.*pnpm install --frozen-lockfile/su,
    );
  });
  it("syncs the build interpreter with the core dependencies, the upload parsers and PyInstaller", async () => {
    const spawn = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
    vi.resetModules();
    vi.doMock("node:child_process", async () => ({
      ...(await vi.importActual("node:child_process")),
      spawnSync: spawn,
    }));
    // The private-interpreter check would otherwise create the shared build root.
    vi.doMock("node:fs", async () => ({
      ...(await vi.importActual("node:fs")),
      mkdirSync: vi.fn(),
      lstatSync: () => ({
        isDirectory: () => true,
        uid: process.getuid?.(),
        mode: 0o40755,
      }),
    }));
    vi.doMock("../scripts/runtime/windows-acl.mjs", async () => ({
      ...(await vi.importActual("../scripts/runtime/windows-acl.mjs")),
      assertPrivateWindowsDirectory: vi.fn(),
    }));
    try {
      const { readJson, sourceRoot, syncBuildEnvironment } =
        await import("../scripts/runtime/common.mjs");
      syncBuildEnvironment();
      expect(spawn).toHaveBeenCalledOnce();
      expect(spawn.mock.calls[0].slice(0, 2)).toEqual([
        "uv",
        [
          "sync",
          "--python",
          readJson(path.join(sourceRoot, "source-manifest.json")).python,
          "--frozen",
          "--no-default-groups",
          "--extra",
          "documents",
          "--group",
          "desktop-build",
        ],
      ]);
    } finally {
      for (const module of [
        "node:child_process",
        "node:fs",
        "../scripts/runtime/windows-acl.mjs",
      ])
        vi.doUnmock(module);
      vi.resetModules();
    }
  });
});

describe("size gates", () => {
  const report = {
    target: "darwin-arm64",
    app_version: "0.1.0",
    installed_bytes: 100,
    download_bytes: 50,
    components: [{ name: "electron", installed_bytes: 100 }],
    packs: {},
  };
  const budgets = {
    core: { installed_bytes: 100, download_bytes: 50 },
    regression_percent: 5,
    packs: {},
  };
  const noApprovals = { schema: "animama-size-approvals/1", approvals: [] };
  const baseline = { targets: {} };
  it("compares each target only with its own released baseline", () => {
    const released = {
      targets: {
        "darwin-arm64": { app_version: "0.0.9", components: { electron: 90 } },
      },
    };
    const check = (overrides, record = released) =>
      checkSizes(
        { ...report, ...overrides },
        budgets,
        record,
        { exceptions: [] },
        noApprovals,
      );
    // A target that has never been released is held to the hard caps alone.
    expect(check({ target: "win32-x64" })).toMatchObject({
      failures: [],
      regression_baseline: "not-yet-released",
    });
    // 100 bytes is more than 5% above the released 90.
    expect(check({})).toMatchObject({
      failures: ["electron: 100 bytes exceeds 94"],
      regression_baseline: "0.0.9",
    });
    expect(
      check({ components: [{ name: "electron", installed_bytes: 94 }] }),
    ).toMatchObject({ failures: [], regression_baseline: "0.0.9" });
    expect(
      check(
        {},
        { targets: { "darwin-arm64": { components: { electron: 90 } } } },
      ).failures,
    ).toContain("Released baseline has no exact app version for darwin-arm64");
    expect(
      check({
        components: [{ name: "web_javascript", installed_bytes: 1 }],
      }).failures,
    ).toEqual(["Released baseline is missing web_javascript"]);
  });
  it("has no invented released baseline and enforces hard caps", () => {
    expect(
      checkSizes(report, budgets, baseline, { exceptions: [] }, noApprovals)
        .failures,
    ).toEqual([]);
    expect(
      checkSizes(
        { ...report, installed_bytes: 101 },
        budgets,
        baseline,
        { exceptions: [] },
        noApprovals,
      ).failures,
    ).toHaveLength(1);
  });
  it("rejects an unapproved or expired regression exception", () => {
    const previous = {
      targets: {
        "darwin-arm64": { app_version: "0.0.9", components: { electron: 90 } },
      },
    };
    const exception = {
      id: "SIZE-TEST",
      component: "electron",
      target: "darwin-arm64",
      approved_byte_ceiling: 100,
      rationale: "Runtime security update",
      author: "owner",
      approval_date: "2026-09-01",
      last_applicable_app_version: "0.1.0",
    };
    expect(
      checkSizes(
        report,
        budgets,
        previous,
        { exceptions: [exception] },
        noApprovals,
        "2026-09-01",
      ).failures,
    ).toHaveLength(1);
    expect(
      checkSizes(
        report,
        budgets,
        previous,
        { exceptions: [exception] },
        { ...noApprovals, approvals: [{ ...exception, decision: "approved" }] },
        "2026-09-01",
      ).failures,
    ).toEqual([]);
    expect(
      checkSizes(
        { ...report, app_version: "0.2.0" },
        budgets,
        previous,
        { exceptions: [exception] },
        { ...noApprovals, approvals: [{ ...exception, decision: "approved" }] },
        "2026-09-01",
      ).failures,
    ).toHaveLength(1);
  });
  it("reads durable approval inputs without any private planning checkout", () => {
    expect(validateSizeReport(report).failures).toEqual([]);
  });
  it("refuses a pack without a reviewed budget, such as the retired document pack", () => {
    const pack = { installed_bytes: null, download_bytes: null };
    expect(
      validateSizeReport({
        ...report,
        packs: { "expanded-included-content": pack },
      }).failures,
    ).toEqual([]);
    expect(() =>
      validateSizeReport({
        ...report,
        packs: { "document-processing": pack },
      }),
    ).toThrow("Unknown pack budget: document-processing");
  });
  it("rejects malformed approval records and an approval for different bytes", () => {
    expect(() =>
      checkSizes(report, budgets, baseline, { exceptions: [] }, "SIZE-TEST"),
    ).toThrow("animama-size-approvals/1");
    const exception = {
      id: "SIZE-TEST",
      component: "core.installed",
      target: report.target,
      approved_byte_ceiling: 101,
      rationale: "Reviewed native dependency",
      author: "owner",
      approval_date: "2026-09-01",
      last_applicable_app_version: "0.1.0",
    };
    const approvals = {
      ...noApprovals,
      approvals: [
        { ...exception, approved_byte_ceiling: 100, decision: "approved" },
      ],
    };
    expect(
      checkSizes(
        { ...report, installed_bytes: 101 },
        budgets,
        baseline,
        { exceptions: [exception] },
        approvals,
        "2026-09-01",
      ).failures,
    ).toHaveLength(1);
  });
});
