import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readJson, sourceRoot } from "../scripts/runtime/common.mjs";
import {
  auditLinuxStage,
  compiledOnLinux,
  dynamicEntries,
  glibcMinimum,
  inspectElf,
  isElf,
  isLinuxHostLibrary,
  measureMinimumOs,
  unrecognizedHostLibraries,
  regularFiles,
  requiredGlibc,
} from "../scripts/runtime/linux-platform.mjs";
import { linuxPostgresClosure } from "../scripts/runtime/native-linux.mjs";
import {
  assertSandboxedDesktopEntry,
  developmentPackage,
} from "../scripts/runtime/package-development.mjs";
import {
  LINUX_GUARD_COMPILE,
  LINUX_PROCESS_GUARD,
} from "../scripts/runtime/process-guard.mjs";
import {
  appImageToolset,
  appImageToolsetRecord,
  linuxHostLibrariesRecord,
} from "../scripts/runtime/licenses.mjs";
import { LINUX_PROCESS_GUARD_PATH } from "../src/main-process/runtime/manifest.ts";

const roots = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "animama-elf-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
function write(root, name, content = ELF) {
  const file = path.join(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

// `readelf --dynamic --version-info --wide` for a real binary (Debian 12,
// binutils 2.40), shortened: the symbol table rows are not read.
const READELF = `
Dynamic section at offset 0x15c58 contains 27 entries:
  Tag        Type                         Name/Value
 0x0000000000000001 (NEEDED)             Shared library: [libpq.so.5]
 0x0000000000000001 (NEEDED)             Shared library: [libc.so.6]
 0x000000000000001d (RUNPATH)            Library runpath: [$ORIGIN/../lib]
 0x0000000000000000 (NULL)               0x0

Version symbols section '.gnu.version' contains 89 entries:
 Addr: 0x0000000000000e4a  Offset: 0x00000e4a  Link: 5 (.dynsym)
  000:   0 (*local*)       0 (*local*)       0 (*local*)       2 (GLIBC_2.17)
  02c:   4 (GLIBC_2.33)    2 (GLIBC_2.17)    2 (GLIBC_2.17)    2 (GLIBC_2.17)

Version needs section '.gnu.version_r' contains 2 entries:
 Addr: 0x0000000000000f00  Offset: 0x00000f00  Link: 6 (.dynstr)
  000000: Version: 1  File: ld-linux-x86-64.so.2  Cnt: 1
  0x0010:   Name: GLIBC_2.3  Flags: none  Version: 5
  0x0020: Version: 1  File: libc.so.6  Cnt: 4
  0x0030:   Name: GLIBC_2.33  Flags: none  Version: 4
  0x0040:   Name: GLIBC_2.9  Flags: none  Version: 6
  0x0050:   Name: GLIBC_2.2.5  Flags: none  Version: 3
  0x0060:   Name: GLIBC_2.17  Flags: none  Version: 2
`;

describe("Linux ELF inspection", () => {
  it("recognises ELF files by their magic, whatever their name", () => {
    const root = fixture();
    expect(isElf(write(root, "bin/postgres"))).toBe(true);
    expect(isElf(write(root, "lib/vector.so"))).toBe(true);
    expect(isElf(write(root, "share/x.sql", "SELECT 1;"))).toBe(false);
    expect(isElf(write(root, "empty", ""))).toBe(false);
    expect(regularFiles(root)).toEqual([
      "bin/postgres",
      "empty",
      "lib/vector.so",
      "share/x.sql",
    ]);
  });

  it("reads the highest C library version a binary needs, as numbers", () => {
    // 2.33, not 2.9: versions are compared numerically.
    expect(requiredGlibc(READELF)).toEqual([2, 33]);
    expect(glibcMinimum([2, 33])).toBe("glibc-2.33");
  });

  it("ignores versions a library defines itself and binaries that need none", () => {
    expect(
      requiredGlibc(`
Version definition section '.gnu.version_d' contains 2 entries:
  0x0000: Rev: 1  Flags: BASE  Index: 1  Cnt: 1  Name: libc.so.6
  0x001c: Rev: 1  Flags: none  Index: 2  Cnt: 1  Name: GLIBC_2.99
`),
    ).toBeNull();
    expect(
      requiredGlibc("There is no dynamic section in this file."),
    ).toBeNull();
  });

  it("counts the relative-relocation marker as the glibc version that reads it", () => {
    // A library built with DT_RELR needs glibc 2.36 even if every symbol it
    // names is older; distribution libraries copied into the backend carry it.
    expect(
      requiredGlibc(`
Version needs section '.gnu.version_r' contains 1 entry:
  000000: Version: 1  File: libc.so.6  Cnt: 3
  0x0010:   Name: GLIBC_ABI_DT_RELR  Flags: none  Version: 4
  0x0020:   Name: GLIBC_2.14  Flags: none  Version: 3
  0x0030:   Name: GLIBC_PRIVATE  Flags: none  Version: 2
`),
    ).toEqual([2, 36]);
    // Other libraries' version names are not the C library's.
    expect(
      requiredGlibc(`
Version needs section '.gnu.version_r' contains 2 entries:
  000000: Version: 1  File: libstdc++.so.6  Cnt: 2
  0x0010:   Name: GLIBCXX_3.4.32  Flags: none  Version: 3
  0x0020:   Name: CXXABI_1.3  Flags: none  Version: 2
  0x0030: Version: 1  File: libgcc_s.so.1  Cnt: 1
  0x0040:   Name: GCC_3.0  Flags: none  Version: 4
`),
    ).toBeNull();
  });

  it("reads readelf in the C locale, whatever the builder's language", () => {
    const calls = [];
    const result = inspectElf("/stage/postgres/bin/postgres", (...args) => {
      calls.push(args);
      return READELF;
    });
    expect(result).toEqual({
      glibc: [2, 33],
      needed: ["libpq.so.5", "libc.so.6"],
      runpaths: ["$ORIGIN/../lib"],
    });
    // Translated headings would parse as "needs nothing", which the audit
    // would accept.
    expect(calls).toEqual([
      [
        "readelf",
        [
          "--dynamic",
          "--version-info",
          "--wide",
          "/stage/postgres/bin/postgres",
        ],
        { capture: true, env: { LC_ALL: "C" } },
      ],
    ]);
  });

  it("reads needed libraries and both kinds of run path", () => {
    expect(dynamicEntries(READELF)).toEqual({
      needed: ["libpq.so.5", "libc.so.6"],
      runpaths: ["$ORIGIN/../lib"],
    });
    expect(
      dynamicEntries(
        " 0x000000000000000f (RPATH)              Library rpath: [$ORIGIN:/usr/lib/x]",
      ).runpaths,
    ).toEqual(["$ORIGIN", "/usr/lib/x"]);
    // An empty element is the current directory; it is kept so the audit can
    // refuse it.
    expect(
      dynamicEntries(
        " 0x000000000000001d (RUNPATH)            Library runpath: [$ORIGIN::/usr/lib]",
      ).runpaths,
    ).toEqual(["$ORIGIN", "", "/usr/lib"]);
  });
});

describe("Linux stage audit", () => {
  const systemLibraries = ["libc.so.6", "libm.so.6"];
  const buildPaths = ["/home/builder", "/var/tmp/animama-build"];
  function stage(files) {
    const root = fixture();
    for (const name of Object.keys(files)) write(root, name);
    const audit = (overrides = {}) =>
      auditLinuxStage(
        { runtime: root },
        { runtime: Object.keys(files) },
        {
          compiled: compiledOnLinux,
          systemLibraries,
          buildPaths,
          inspect: (file) => ({
            glibc: [2, 17],
            needed: [],
            runpaths: [],
            ...files[path.relative(root, file).split(path.sep).join("/")],
            ...overrides,
          }),
        },
      );
    return { root, audit };
  }

  it("names the files this build compiles itself", () => {
    expect(compiledOnLinux("runtime", "postgres/bin/postgres")).toBe(true);
    expect(
      compiledOnLinux("runtime", "postgres/lib/postgresql/vector.so"),
    ).toBe(true);
    expect(compiledOnLinux("runtime", LINUX_PROCESS_GUARD)).toBe(true);
    expect(compiledOnLinux("app", "dist/native/animama_input_hook.node")).toBe(
      true,
    );
    expect(compiledOnLinux("runtime", "backend/animama-runtime")).toBe(false);
    expect(compiledOnLinux("electron", "electron")).toBe(false);
    expect(LINUX_PROCESS_GUARD).toBe(LINUX_PROCESS_GUARD_PATH);
  });

  it("reports the stage's minimum system as the highest version any file needs", () => {
    const { audit } = stage({
      "postgres/bin/postgres": { glibc: [2, 34], needed: ["libc.so.6"] },
      "postgres/lib/libpq.so.5": { glibc: [2, 38] },
      "backend/_internal/libpython3.12.so": { glibc: [2, 17] },
      "bin/animama-process-guard": { glibc: null },
    });
    const report = audit();
    expect(report.minimum_os).toBe("glibc-2.38");
    expect(report.parts.runtime).toContainEqual({
      path: "postgres/bin/postgres",
      glibc: "2.34",
      needed: ["libc.so.6"],
      runpaths: [],
    });
  });

  it("lets a compiled file need only system libraries or one staged beside it", () => {
    const allowed = stage({
      "postgres/bin/pg_dump": {
        needed: ["libpq.so.5", "libc.so.6"],
        runpaths: ["$ORIGIN/../lib"],
      },
      "postgres/lib/libpq.so.5": { needed: ["libc.so.6", "libm.so.6"] },
    });
    expect(() => allowed.audit()).not.toThrow();
    const stray = stage({
      "postgres/bin/postgres": { needed: ["libc.so.6", "libicuuc.so.76"] },
    });
    expect(() => stray.audit()).toThrow(
      "postgres/bin/postgres: libicuuc.so.76 is not an allowed library",
    );
  });

  it("refuses a compiled file that searches anywhere but the stage", () => {
    for (const runpath of ["/opt/animama/lib", "/usr/lib", "lib"]) {
      const { audit } = stage({
        "postgres/bin/pg_dump": { runpaths: [runpath] },
      });
      expect(() => audit()).toThrow("is not relative to the stage");
    }
    const { audit } = stage({
      "postgres/bin/pg_dump": { runpaths: ["$ORIGIN/../../../lib"] },
    });
    expect(() => audit()).toThrow("leaves the stage");
  });

  it("refuses a compiled file that embeds a build-machine path", () => {
    const { root, audit } = stage({ "postgres/lib/postgresql/vector.so": {} });
    expect(() => audit()).not.toThrow();
    writeFileSync(
      path.join(root, "postgres/lib/postgresql/vector.so"),
      Buffer.concat([ELF, Buffer.from("/home/builder/animama/src/vector.c\0")]),
    );
    expect(() => audit()).toThrow("embeds the build path /home/builder");
  });

  it("lets Electron and the frozen backend search the stage and system folders only", () => {
    // A library copied from the system may search system library folders
    // and need any library; that is recorded, not refused.
    for (const runpath of [
      "/usr/lib/x86_64-linux-gnu",
      "/usr/lib",
      "/usr/lib64",
      "/lib/x86_64-linux-gnu",
      "/lib64",
    ]) {
      const system = stage({
        "backend/_internal/libssl.so.3": {
          needed: ["libcrypto.so.3", "libz.so.1"],
          runpaths: [runpath],
        },
      });
      expect(system.audit().parts.runtime[0].runpaths).toEqual([runpath]);
    }
    // Anywhere else could be created by another program, or is a leftover of
    // the machine a wheel was built on.
    for (const runpath of [
      "/tmp/build/lib",
      "/opt/python/cp312/lib",
      "/usr/libexec/x",
      "/libfoo",
      "relative/lib",
      // A system prefix does not excuse where the path really leads.
      "/usr/lib/../../tmp/evil",
      "/lib/../home/builder/lib",
      // An empty element means the current directory.
      "",
    ]) {
      const odd = stage({
        "backend/_internal/libodd.so": { runpaths: [runpath] },
      });
      expect(() => odd.audit()).toThrow("is not relative to the stage");
    }
    const leaked = stage({
      "backend/_internal/lib-dynload/_ssl.so": {
        runpaths: ["/var/tmp/animama-build/uv-python/lib"],
      },
    });
    expect(() => leaked.audit()).toThrow("is not relative to the stage");
    const escaping = stage({
      "backend/animama-runtime": { runpaths: ["${ORIGIN}/../../outside"] },
    });
    expect(() => escaping.audit()).toThrow("leaves the stage");
  });

  it("fails when nothing names a C library version, as on a non-glibc system", () => {
    const { audit } = stage({ "backend/animama-runtime": {} });
    expect(() => audit({ glibc: null })).toThrow("is this glibc?");
  });

  it("measures the minimum over whole folders before a manifest exists", () => {
    const one = fixture();
    const two = fixture();
    write(one, "postgres/bin/postgres");
    write(one, "web/index.html", "<html>");
    write(two, "electron");
    const versions = { postgres: [2, 34], electron: [2, 28] };
    expect(
      measureMinimumOs([one, two], (file) => ({
        glibc: versions[path.basename(file)],
      })),
    ).toBe("glibc-2.34");
  });
});

describe("Linux native lock and packaging", () => {
  const lock = readJson(
    path.join(sourceRoot, "native-components.linux-x64.lock.json"),
  );
  const mac = readJson(path.join(sourceRoot, "native-components.lock.json"));

  it("pins the same PostgreSQL and pgvector sources as macOS", () => {
    expect(lock.target).toBe("linux-x64");
    // The minimum is measured from the staged binaries.
    expect(lock.minimum_os).toBe("glibc");
    for (const component of ["postgresql", "pgvector"])
      for (const key of ["version", "url", "sha256", "license", "license_file"])
        expect(lock[component][key]).toBe(mac[component][key]);
    expect(lock.executables).toEqual(mac.executables);
    expect(lock.extensions).toEqual(mac.extensions);
    // No absolute run path from the build prefix; libpq is found beside bin/.
    expect(lock.postgresql.configure).toContain("--disable-rpath");
    expect(lock.postgresql.ldflags).toContain("$$ORIGIN/../lib");
    expect(lock.system_libraries).toContain("libc.so.6");
  });

  it("allows the input hook the system libraries of both its backends", () => {
    // X11 and XInput for an X11 session; GLib's D-Bus client for the desktop
    // portal on a Wayland one. Electron itself needs all of them.
    expect(lock.system_libraries).toEqual(
      expect.arrayContaining([
        "libX11.so.6",
        "libXi.so.6",
        "libgio-2.0.so.0",
        "libgobject-2.0.so.0",
        "libglib-2.0.so.0",
      ]),
    );
  });

  it("stages the server closure and nothing else from the installed tree", () => {
    const closure = linuxPostgresClosure(lock, [
      "vector.so",
      "pg_trgm.so",
      "plpgsql.so",
      "dict_snowball.so",
      "utf8_and_win.so",
      "euc2004_sjis2004.so",
      "postgres_fdw.so",
      "libpqwalreceiver.so",
      "pgxs",
    ]);
    expect(closure.map(([, staged]) => staged)).toEqual([
      "bin/initdb",
      "bin/pg_ctl",
      "bin/pg_dump",
      "bin/pg_isready",
      "bin/pg_restore",
      "bin/postgres",
      "lib/libpq.so.5",
      "lib/postgresql/dict_snowball.so",
      "lib/postgresql/euc2004_sjis2004.so",
      "lib/postgresql/pg_trgm.so",
      "lib/postgresql/plpgsql.so",
      "lib/postgresql/utf8_and_win.so",
      "lib/postgresql/vector.so",
    ]);
  });

  it("packages Linux as one AppImage beside the unpacked app", () => {
    const linux = developmentPackage(
      { platform: "linux", arch: "x64" },
      { installer: false, version: "0.1.6" },
    );
    expect(linux).toMatchObject({
      builder: "LINUX",
      targets: ["AppImage"],
      arch: "x64",
      runtime: "linux-unpacked/resources/runtime",
      fuses: "linux-unpacked/animama",
      artifact: "Animama-0.1.6-x86_64.AppImage",
    });
    expect(() =>
      developmentPackage(
        { platform: "linux", arch: "x64" },
        { installer: true, version: "0.1.6" },
      ),
    ).toThrow("--installer builds the Windows NSIS installer only");
  });

  it("keeps the macOS and Windows packages as they were", () => {
    expect(
      developmentPackage(
        { platform: "darwin", arch: "arm64" },
        { installer: false, version: "0.1.6" },
      ),
    ).toMatchObject({
      builder: "MAC",
      targets: ["dir"],
      arch: "arm64",
      config: {
        forceCodeSigning: false,
        mac: { identity: null, notarize: false },
      },
      app: "mac/Animama.app",
      runtime: "mac/Animama.app/Contents/Resources/runtime",
      fuses: "mac/Animama.app",
    });
    const windows = { platform: "win32", arch: "x64" };
    expect(
      developmentPackage(windows, { installer: false, version: "0.1.6" }),
    ).toMatchObject({
      builder: "WINDOWS",
      targets: ["dir"],
      runtime: "win-unpacked/resources/runtime",
      fuses: "win-unpacked/Animama.exe",
      artifact: undefined,
      config: {
        forceCodeSigning: false,
        win: { signExts: ["!.exe"] },
        extraMetadata: { name: "Animama" },
      },
    });
    expect(
      developmentPackage(windows, { installer: true, version: "0.1.6" }),
    ).toMatchObject({
      targets: ["nsis"],
      artifact: "Animama-0.1.6-x64-setup.exe",
    });
  });

  it("names the window class X11 gives the app in the AppImage's own entry", () => {
    // Electron takes the window class (and Wayland app ID) from package.json's
    // desktopName, else from its name; productName would change it too. The
    // entries pin the name, so neither may appear without updating them.
    const manifest = readJson(
      path.join(path.dirname(sourceRoot), "package.json"),
    );
    expect(manifest).not.toHaveProperty("desktopName");
    expect(manifest).not.toHaveProperty("productName");
    // electron-builder would write the product name, which no window has.
    const config = readFileSync(
      path.join(path.dirname(sourceRoot), "electron-builder.yml"),
      "utf8",
    );
    const packageName = manifest.name;
    expect(config).toMatch(
      new RegExp(
        `^linux:\\n(?:[ \\t].*\\n|\\n)*?[ \\t]+StartupWMClass: ${packageName}$`,
        "mu",
      ),
    );
  });

  it("records what electron-builder adds around the app in the AppImage", () => {
    // The launcher and a few desktop libraries come from electron-builder's
    // pinned toolset, outside the staged runtime's file inventory.
    expect(appImageToolset()).toBe("1.0.3");
    const record = appImageToolsetRecord("1.0.3");
    expect(record).toMatchObject({
      id: "appimage-toolset",
      version: "1.0.3",
      review: "pending",
    });
    expect(record.source).toContain("electron-builder-binaries");
    expect(record.source).toContain("1.0.3");
    for (const name of [
      "type2-runtime",
      "libfuse",
      "libnotify",
      "libappindicator",
      // The rest of what the launcher's own notice says it is built from.
      "squashfuse",
      "musl",
      "libzstd",
      "zlib",
    ])
      expect(`${record.name} ${record.license}`).toContain(name);
  });

  it("records the system libraries PyInstaller copies from the build machine", () => {
    // The frozen backend carries the builder's own copies of these three,
    // beside the libraries wheels bring under hashed names.
    for (const name of ["libstdc++.so.6", "libgcc_s.so.1", "libz.so.1"])
      expect(isLinuxHostLibrary(`backend/_internal/${name}`)).toBe(true);
    for (const name of [
      // A wheel's own copy, renamed by auditwheel, is that wheel's.
      "backend/_internal/libz-dd453c56.so.1.2.13",
      "backend/_internal/pillow.libs/libz.so.1",
      // The build interpreter's library is CPython's.
      "backend/_internal/libpython3.12.so.1.0",
      "backend/_internal/libstdc++.so.6.0.33",
      // PostgreSQL's closure is audited against the lock instead.
      "postgres/lib/libz.so.1",
      "backend/libz.so.1",
    ])
      expect(isLinuxHostLibrary(name)).toBe(false);

    // A host library this list does not know would fall silently into the
    // Python group; the stage names it instead.
    expect(
      unrecognizedHostLibraries([
        "backend/_internal/libstdc++.so.6",
        "backend/_internal/libz.so.1",
        "backend/_internal/libpython3.12.so.1.0",
        "backend/_internal/libz-dd453c56.so.1.2.13",
        "backend/_internal/libgfortran-83c28eba-468e71e5.so.5.0.0",
        "backend/_internal/libscipy_openblas64_-f48b354e.so",
        "backend/_internal/pillow.libs/libXau.so.6",
        "backend/_internal/numpy/core/_multiarray.cpython-312-x86_64-linux-gnu.so",
        "backend/_internal/base_library.zip",
        "backend/_internal/libX11.so.6",
        "backend/_internal/libexpat.so.1.9.1",
      ]),
    ).toEqual([
      "backend/_internal/libX11.so.6",
      "backend/_internal/libexpat.so.1.9.1",
    ]);

    const record = linuxHostLibrariesRecord();
    expect(record).toMatchObject({
      id: "linux-host-libraries",
      review: "pending",
    });
    for (const text of [
      "libstdc++",
      "libgcc_s",
      "GCC Runtime Library Exception",
      "zlib",
      "build machine",
    ])
      expect(`${record.name} ${record.license} ${record.version}`).toContain(
        text,
      );
  });

  it("compiles the guard fortified even where the compiler already defines it", () => {
    // Ubuntu's gcc predefines _FORTIFY_SOURCE; with -Werror a second
    // definition is an error unless the first is removed.
    const undefine = LINUX_GUARD_COMPILE.indexOf("-U_FORTIFY_SOURCE");
    const define = LINUX_GUARD_COMPILE.indexOf("-D_FORTIFY_SOURCE=2");
    expect(undefine).toBeGreaterThanOrEqual(0);
    expect(define).toBeGreaterThan(undefine);
    expect(LINUX_GUARD_COMPILE).toContain("-Werror");
  });

  it("refuses an AppImage whose own desktop entry turns the sandbox off", () => {
    expect(() =>
      assertSandboxedDesktopEntry(
        "[Desktop Entry]\nName=Animama\nExec=AppRun %U\nTerminal=false\n",
      ),
    ).not.toThrow();
    // What electron-builder's default toolset writes.
    expect(() =>
      assertSandboxedDesktopEntry(
        "[Desktop Entry]\nName=Animama\nExec=AppRun --no-sandbox %U\n",
      ),
    ).toThrow("disables the sandbox");
    expect(() =>
      assertSandboxedDesktopEntry("[Desktop Entry]\nName=Animama\n"),
    ).toThrow("exactly one Exec line");
  });
});
