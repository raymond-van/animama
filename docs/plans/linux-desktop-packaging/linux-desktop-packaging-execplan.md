# Self-contained Linux desktop app, built from source

Source agreement: [#920](https://github.com/raymond-van/animama/issues/920), published
2026-11-24T18:42:42Z and accepted by the owner that day;
[linux-desktop-packaging-spec.md](linux-desktop-packaging-spec.md) is its snapshot.
Authorized scope: Phases 1–6 (owner, 2026-11-24), Phase 8 (owner,
2026-11-30) and Phase 7. Gates G1–G4 ran on 2026-12-01 in an Arch Linux VM in
place of the reference machine, with the owner's window time reduced to a
smoke check (Decision Log).

## Purpose and context

On a Linux x64 desktop, a documented source build should produce one AppImage
that runs Animama with its own embedded services. The spec's requirements
R1–R14, constraints C1–C11 and acceptance A1–A12 are authoritative; this plan
does not restate them.

Task branch `build/linux-desktop-packaging`, base `f612be08d`. One branch and
one pull request. The change is in `src/frontend/desktop`, with small web
settings changes, documentation and one decision record. The backend's
behavior, the API, generated clients and the database are untouched.

### Two hosts

- **macOS host**: where the code is written. It runs the desktop and web unit
  tests, type checks and builds.
- **Reference system**: the owner's EndeavourOS machine with i3 on X11 (spec
  D3). Runtime staging refuses to cross-build, so only this machine can
  stage, audit, package or run the Linux app.

Phases 1–6 are written and tested on the macOS host. Everything that needs
the reference system is an owner and hardware gate (G1–G4). A step that needs
the reference system is never marked passed from macOS: a macOS check
establishes platform-independent logic only.

### How this branch picks up Windows 10 support

Windows 10 support ([#913](https://github.com/raymond-van/animama/issues/913),
[pull request 918](https://github.com/raymond-van/animama/pull/918), branch
`build/windows-10-support`) is not merged and edits files
this plan also edits: `manifest.ts` (`runtimePlatform`,
`supportsRuntimePlatform`), the `unsupported_runtime_platform` text in the
five shell locales, `tests/runtime-state.test.ts`, `source-manifest.json`,
the desktop documents and the README. This plan is written against the state
after that work merges.

Before Phase 1's first edit, the branch merges `origin/main` once `main`
contains that merge. If the owner authorizes work before then (PD1), the
branch instead merges `origin/build/windows-10-support` at its current head,
merges it again whenever it changes, and merges `origin/main` after it lands.
Ordinary merges only; the other branch and its worktree are never edited.

The draft pull request opens with the first phase commit and closes #920 when
it merges. It stays a draft until `main` contains Windows 10 support.

Windows 10 support reached `main` on 2026-11-25. On 2026-11-26 the branch
merged `origin/main` at `be048d5b3` as `d3d27742d`, so the pull request now
shows this work alone. "Merge of `main`" under the final integration review
records the conflicts, checks and review. A second merge on 2026-11-28
(`a9834ae96` as `9a2fd8fc1`) brought in the commits the macOS and Windows
0.1.7 releases were built from, so the Linux gates run on that code. A third
on 2026-11-30 (`1abeb548d` as `2a905656c`) cleared two new conflicts.

### Where Linux is refused or missing today

Paths are under `src/frontend/desktop` unless stated.

| Place | Today |
| --- | --- |
| `scripts/runtime/common.mjs` | `parseTarget` accepts two targets; `nativeLockFile` gives every non-Windows target the macOS lock; `buildRoot` and the uv cache are macOS paths off Windows |
| `scripts/runtime/release-policy.mjs` | `stagedUpdatePolicy` throws for any target outside `RELEASE_TARGETS`, and always requires a macOS publisher |
| `scripts/runtime/native.mjs`, `process-guard.mjs` | PostgreSQL built for macOS and Windows; the guard for Windows |
| `scripts/runtime/audit.mjs` | Chooses the Windows or macOS platform audit; hardcodes the Electron binary path |
| `scripts/before-build.mjs`, `scripts/runtime/package-development.mjs` | Package macOS and Windows only |
| `electron-builder.yml`, `package.json` (`dist:linux`) | A leftover shell-only AppImage entry that the packaging gate rejects |
| `runtime/desktop-runtime.schema.json`, `runtime/source-manifest.json` | Enumerate `darwin` and `win32` |
| `src/main-process/runtime/manifest.ts` | `supportsRuntimePlatform` is false for Linux |
| `src/main-process/runtime/paths.ts` | Data root is Electron's `appData`, which is `~/.config` on Linux |
| `src/main-process/runtime/processes.ts` | Non-Windows services are spawned directly; any live recorded process blocks the next launch |
| `src/main-process/runtime/vault.ts`, `recovery.ts` | No notion of an unprotected store; recovery text for macOS and Windows only |
| `src/main-process/login-item/login-item.ts` | Unavailable on Linux |
| `src/main-process/pip/pip-window-manager.ts`, `quick-chat/quick-chat-window-manager.ts` | `clickThroughSupported` is false on Linux |
| `native/global-input-hook` | `hook_unsupported.cc` on Linux |

### Approach in brief

- **Target (R1, C1).** `linux-x64` joins the staging, audit and packaging
  tables. It is never a release target: no publisher, no redistribution
  review, no feed.
- **Minimum system (C3, PD6).** The stage measures the highest C library
  version its binaries require and writes it to the manifest as
  `minimum_os: "glibc-<major>.<minor>"`. Startup compares it with the
  running C library and reports `unsupported_runtime_platform` when older.
- **Data root (R3).** `$XDG_DATA_HOME/Animama`, else `~/.local/share/Animama`.
- **Process ownership (R4, PD2).** A first-party Linux process guard with the
  same lifeline contract as the Windows guard, so the existing guarded launch
  path in `processes.ts` serves both.
- **Credentials (R5, PD3).** The app selects the Secret Service on desktops
  Electron does not recognise, decides from the ciphertext whether the vault
  is protected, and asks for consent on the startup page before creating an
  unprotected vault.
- **Sandbox (R6, PD4).** A packaged Linux app started with the sandbox
  disabled shows a native message and exits before any service starts.
- **Launcher (C5, PD5).** electron-builder's static AppImage launcher, with
  the legacy one as the fallback if the reference system rejects it.
- **Features (R8–R10, R14).** See the feasibility notes. Launch at login and
  the menu entry share one desktop-entry module.

## Feasibility notes for R8–R10

The spec asks for a note on each feature and the owner's decision to
implement or defer (D5). Sources are Electron 45.3.1's documentation and
source, the X Input 2 protocol, and the XDG autostart and portal
specifications.

### R8 Press to talk

- **X11.** XInput 2 raw key and button events on the root window reach a
  listening client whichever application has focus, and are listen-only. A
  new `hook_linux.cc` implements the existing five-function hook interface on
  its own thread and display connection. It links `libX11` and `libXi`, which
  Electron's own dependencies already bring. Mouse buttons work the same way.
  Cost: one native source of a few hundred lines, a key-code table and a
  portable matcher test. Build prerequisite: the X11 and XInput headers.
- **Wayland.** There is no listen-only access to input. The desktop portal
  offers press and release, but only on KDE Plasma 5.27 and later, GNOME 48
  and later and Hyprland, for keys only, with the desktop choosing the
  trigger. Using it needs a D-Bus client and a second settings flow. Under
  XWayland the hook would see keys only while an X11 window has focus.
- **Recommendation.** Implement on X11. On Wayland report the feature
  unavailable with that reason; a portal version is a later issue.

### R9 Click-through

- **X11.** The managers already decide interactivity in the main process
  from the cursor position, which Electron reports for the whole screen on
  X11, and `setIgnoreMouseEvents(true)` is supported on Linux. Its `forward`
  option is not, but the code relies on it only for mouse moves in the page;
  hover and Avatar look-at come from the poll. Cost: lift the Linux gate for
  X11 sessions and add tests. Risk: how i3 treats the windows, checked at G4.
- **Wayland.** An app cannot read the cursor position outside its own
  windows, and `setShape` does nothing there, so a window that ignored the
  mouse could not become interactive again.
- **Recommendation.** Implement on X11. Keep it off on Wayland, documented.

### R10 Launch at login

- **Approach.** An XDG autostart entry in `$XDG_CONFIG_HOME/autostart` whose
  `Exec` is the AppImage's path, which the launcher provides as `APPIMAGE`.
  Status compares that path with the running file. The same module writes the
  R14 menu entry.
- **Limits.** KDE Plasma, GNOME, XFCE and systemd's generator process
  autostart entries on either session type. i3 does so only through a helper
  such as `dex`, which its default configuration runs; Sway and Hyprland do
  not by default. The app cannot detect this, so the documentation states it.
- **Recommendation.** Implement.

### R8 on Wayland through the desktop portal (2026-11-30)

Added when the owner brought
[#976](https://github.com/raymond-van/animama/issues/976) into this plan.
Sources: the XDG Desktop Portal documentation for
`org.freedesktop.portal.GlobalShortcuts` (interface version 2) and
`org.freedesktop.host.portal.Registry`, and the XDG shortcuts specification.

- **Approach.** A second Linux backend in the input-hook addon. On a Wayland
  session it opens its own D-Bus connection with GDBus, creates a portal
  session, binds one shortcut and turns the portal's `Activated` and
  `Deactivated` signals into the hook's down and up. Electron's own
  `globalShortcut` cannot serve: it reports the press only (spec C6).
- **Who chooses the key.** The desktop. The app sends the recorded key as
  `preferred_trigger` (`CTRL+SHIFT+a` form, xkbcommon key names). KDE and
  GNOME may show their own dialog and may bind something else; the portal
  answers with a `trigger_description`, which the app shows. A session can
  bind once, so a newly recorded key means a new session, and a desktop may
  keep its earlier choice. Hyprland binds nothing by itself: the user adds a
  `global` bind to its configuration.
- **Limits.** Keys only: the portal has no mouse buttons. Only desktops
  whose portal offers the interface (KDE Plasma 5.27 and later, GNOME 48 and
  later, Hyprland). The bind is asynchronous and may wait on a dialog, so
  the hook reports a binding state as well as down and up.
- **App identity.** The portal ties a session to an application ID. For an
  app outside a sandbox that is the systemd scope's name, or whatever the
  app registers through the host Registry, which must be the basename of an
  installed `.desktop` file and must be registered before any other portal
  call on that connection. An AppImage has such a file only while the R14
  menu entry is on. What each desktop does with an empty or unmatched ID is
  not documented and is the main unknown.
- **Cost.** One native source of a few hundred lines, a key-name table, a
  fake portal for tests, a status field with its settings text, and one new
  build prerequisite: the GLib development headers.
- **Testing.** No machine in this plan has the portal: the reference session
  is X11 and WSLg's compositor offers none. The client is tested against a
  fake portal on a private session bus. A real desktop is checked by the
  issue's reporter on Hyprland, recorded as theirs. Wayland stays unclaimed
  (D11).

## Progress

- [x] Phase 1: Linux admitted as a runtime target. Implemented from
      `b7c69ecca`. Phase checks pass; review #1 found one required and four
      optional items, all dispositioned; recheck #2 passed. The full pre-push
      suite has not been run.
- [x] Phase 2: process ownership. Implemented from `af1994f91`; phase checks
      pass; review #1 found five required and five optional items, all
      dispositioned; recheck #2 passed. The full pre-push suite has not been
      run.
- [x] Phase 3: credential storage and the sandbox. Implemented from
      `c42246a40`; phase checks pass; review #1 found two required and five
      optional items; recheck #2 found one of them unresolved; recheck #3
      passed after the second and last repair round. The full pre-push suite
      has not been run.
- 2026-11-24, whole desktop suite in a one-off Linux container at
  `4f8a9f8c1` (`node:24-bookworm`, aarch64, gcc 12.2, glibc 2.36; not the
  reference system): 46 files passed, 2 skipped; 748 tests passed, 29
  skipped.
- [x] Phase 4: desktop integration (R9, R10, R11 wording, R14). Implemented
      from `9a3bc9171`; phase checks pass; review #1 passed with six optional
      items, four of them applied. The owner accepted PD10 with the plan. The
      full pre-push suite has not been run.
- [x] Phase 5: stage, audit and package tooling. Implemented from
      `3eed0188d`; phase checks pass; review #3 passed after two repair
      rounds. Unit-tested on macOS; the PostgreSQL build, the guard build and
      the ELF audit also ran in a Linux container. No stage, audit or package
      has run. The full pre-push suite has not been run.
- [x] Phase 6: Press to talk on X11. Implemented from `13f63b958`; phase
      checks pass. Review #3, the last the review bound allows, found the
      code and its comments accurate and one sentence of this plan's
      Decision Log overstated. That sentence was corrected after it, and the
      owner accepted the correction on 2026-11-24 in place of a further
      recheck. The owner accepted PD10 with the plan. The hook also ran
      against a virtual X server in a Linux container. The full pre-push
      suite has not been run.
- 2026-11-30, rehearsal on WSL2 at `ad8fec26d` (Ubuntu 24.04, x86_64; not
  the reference system, and no gate is marked by it): the stage, the audit
  and the AppImage package passed on their first Linux x64 run, and the app
  started and ran. See "Rehearsal on WSL2" after the gates.
- [x] Gates G1–G4, run on 2026-12-01 in an Arch Linux VM in place of the
      reference machine, with the owner's window time reduced to a smoke
      check (Decision Log). Passed as scoped; G2 step 1's journey, G2 step 5
      and G4 steps 2–4 were not run. See "Gate receipts: Arch Linux VM".
- [ ] Gate G5, macOS and Windows unchanged. Added by the integration review
      (FI-F1) and taken up by the owner on 2026-11-24. Step 1, the macOS
      build, passed at `6a77da29f` and again after each merge of `main`,
      last at `2a905656c`. Phase 8 changed shared shell code after that run,
      so step 1 is due again. Step 2 waits for the Windows host.
- [x] Phase 8: Press to talk on Wayland through the desktop portal (#976).
      Authorized 2026-11-30; implemented from `45faddbdd` on the WSL2 host.
      Phase checks, the native build and the stage pass. Review #1 found
      three required and eleven optional items, all dispositioned; recheck
      #2 passed with two optional notes; recheck #3 passed after the second
      and last repair round. No real desktop portal has been exercised: the
      reporter's Hyprland check is outstanding. The full pre-push suite has
      not been run.
- A published Linux download: considered on 2026-11-30 and set aside on
  2026-12-01; Linux stays a build from source (Decision Log).
- [x] Phase 7: documentation and decision record. Written 2026-12-01 after
      G1, with G1's three prerequisite findings; ADR 0042. Light tier: the
      final integration review covers it.
- [x] Final integration review and the single full pre-push run, on
      2026-12-01. Integration Review #2 (whole plan, Phase 7 folded) found
      four required items, all repaired; recheck #3 passed. The pre-push run
      passed except one backend test that also fails on `main` on this host
      (see "Pre-push run").

## Surprises & Discoveries

- 2026-11-30, WSL2 rehearsal. PyInstaller copies the builder's own
  `libstdc++.so.6`, `libgcc_s.so.1` and `libz.so.1` into the frozen backend,
  and no licence record names them. The copied `libstdc++` needs glibc 2.38,
  the same floor the locally built PostgreSQL sets on that builder.
- 2026-11-30, WSL2 rehearsal. On a Wayland session the Press to talk reason
  is raised as an error each time the Anima changes, not shown once where
  the shortcut is set.
- 2026-11-30, WSL2 rehearsal. Electron turns WebGL off under WSLg and the
  Anima view has no fallback, so a system without WebGL shows "The page
  could not load" for every Anima. Any platform would.
- 2026-11-30, WSL2 rehearsal. The static AppImage launcher's own notice
  lists libzstd and zlib beside musl, libfuse and squashfuse; the
  `appimage-toolset` licence record names only the last three.
- 2026-11-26, merging `main`. On Linux the vault gate asks the encryptor
  what would protect a value before the vault is opened, so an encryptor
  that fails altogether stops in recovery. `main`'s new behaviour, starting
  without the ChatGPT plan key when the vault cannot save one, is therefore
  reached on Linux only when the gate passes and the later write fails. Its
  test made every encryption fail and so failed on a Linux host; it now
  fails writes only.
- 2026-11-26. A draft pull request's hosted Validation run defers every
  product step and then reports failure by design ("Draft deferral is not
  acceptance"), so a red check on this draft says nothing about the code.
- 2026-11-24, planning. electron-builder 26.18.0's generated `AppRun` runs
  `unshare -Ur true` and appends `--no-sandbox` when it fails, on both
  AppImage toolsets, with no switch to turn it off. Its default desktop entry
  also carries `--no-sandbox`. Evidence: `appImageUtil.js` and
  `AppImageTarget.js` in the installed `app-builder-lib@26.18.0`. R6 therefore
  needs a check in the app, not only build configuration.
- 2026-11-24, planning. Electron selects the Linux secret store from the
  desktop's name. On i3 it selects `basic_text`, and the asynchronous
  `safeStorage` calls then encrypt with the built-in key while reporting
  encryption as available. Ciphertext begins `v10` under the built-in key and
  `v11` under a secret store. Evidence: Electron 45.3.1's `safeStorage`
  documentation and source. The reference session is such a desktop.
- 2026-11-24, planning. The default AppImage toolset embeds a launcher that
  needs `libfuse.so.2`. `toolsets.appimage` `1.0.2` and `1.0.3`, labelled
  beta, embed a static launcher that needs only `fusermount`.
- 2026-11-24, planning. Nothing stops the services on macOS when Electron
  dies. ADR 0013 says Windows lacks "macOS's parent-death handling", which
  the code does not have. Phase 7 corrects that sentence only if the owner
  wants an accepted ADR touched; otherwise the new ADR states the fact.
- 2026-11-24, planning. `stagedUpdatePolicy` throws for a target outside
  `RELEASE_TARGETS`, and `stage.mjs` always calls it.
- 2026-11-24, planning. `package.json` still has `dist:linux`, which runs
  electron-builder outside the staged flow and is refused by the packaging
  gate.

## Decision Log

- 2026-11-24, owner. Accepted the spec, decisions D1–D13 and proposals P1, P3,
  P6 and P7.
- 2026-11-03, owner standing instruction. The full pre-push suite runs once,
  on the final candidate and with the owner's go-ahead, rather than before
  each phase review. Phases run the checks their changes affect.

- 2026-11-24, owner. Agreed this plan as written, including PD1–PD10 below,
  and authorized Phases 1–6.
- 2026-11-24, agent, revising PD3 within the accepted outcome. Consent is
  not written to a separate `secrets/unprotected-storage.json`. Continue is
  held in memory for that launch and the vault it creates is the lasting
  record: an existing vault under the built-in key means the question was
  answered. One file fewer to keep consistent, and the spec's "asked once per
  data directory" still holds.
- 2026-11-24, agent, from review finding P1-F3. systemd ages out files in
  `/var/tmp` that go unused for about 30 days, so PD7's build root can lose
  parts of the build interpreter between builds. The root stays; a stage that
  fails on its interpreter recovers by deleting `/var/tmp/animama-build`.
  Phase 7 documents that. Raised for the owner in case another root is
  preferred.
- 2026-11-24, owner. The build root stays `/var/tmp/animama-build`, as PD7
  proposed.
- 2026-11-24, owner. Took up gate G5 and had its macOS step run at once
  rather than with the pre-push run.
- 2026-11-28, owner. R5's warning covers the ChatGPT plan sign-in, which
  `main` added after the spec was agreed: its session key lives in the
  vault, so the consent page names the sign-in and the ChatGPT plan card
  carries the unprotected-storage note. The published spec still words R5
  for provider keys and the database password; this entry extends it.
- 2026-11-24, agent, from review finding P6-F1. The Press to talk hook
  survives a lost X connection only when the loss is seen while the hook is
  idle, which is the usual case: the binding is released and the hook does
  not end the process. Whether the app then keeps running was not tested;
  Electron handles the loss of its own connection separately. A loss met
  inside an Xlib call ends the process at once, because Xlib then runs the
  process-wide IO error handler, which is the host's (Xlib's default or
  GDK's) and exits. The hook does not replace that handler. The embedded
  services stop either way through the process guard. Raised for the owner;
  an xcb rewrite would close the second case.
- 2026-11-24, owner. Accepted the corrected wording of the entry above in
  place of a further recheck, which closes Phase 6's review.
- 2026-11-30, owner. Press to talk on Wayland through the desktop portal
  ([#976](https://github.com/raymond-van/animama/issues/976)) joins this
  branch and pull request, which reverses PD10's deferral of a portal
  version. The repeated error found in the WSL2 rehearsal is fixed with it.
  Chosen with it: the portal client lives in the native input-hook addon and
  uses GDBus; the recorded key is sent as the preferred trigger and the
  desktop decides, with mouse buttons still unavailable on Wayland;
  acceptance is automated tests against a fake portal on a private session
  bus plus a manual check by the issue's reporter on Hyprland, and Wayland
  stays unclaimed (D11). The phase is planned after the rehearsal record.
- 2026-11-30, owner. Phase 8 is authorized with its open points OP1–OP5 as
  proposed. The comment on #976 (OP4) is still shown to the owner before it
  is posted.
- 2026-12-01, owner. Linux stays a build from source; no published download
  is planned. This reverses the entry of 2026-11-30 below and restores D1 and
  P6 as agreed. The reasons: a distributable AppImage would need a build on an
  older C library, a decision on running under Ubuntu's AppArmor restriction,
  release tooling, a redistribution review of the Linux inventory and
  acceptance on real hardware, and the owner has no Linux machine.
- 2026-12-01, owner. No issue for the backend test that fails on this host
  (`test_sigterm_stops_judging_and_kills_the_running_calls`); it is left as
  it is. Gate G5 (the macOS build again, and the Windows step) is left for
  now and is not a condition of this pull request.
- 2026-12-01, owner. There is no EndeavourOS or other Linux machine to run
  the gates on. Gates G1–G4 run in a virtual machine instead: the official
  Arch Linux cloud image under QEMU with KVM inside WSL2, its screen shown
  through WSLg, with i3 on X11 and GNOME Keyring unlocked at login.
  EndeavourOS is Arch with its own repository and installer, so the
  toolchain, C library and kernel are Arch's. This replaces D3's reference
  machine for the gates; the differences that remain (a virtual GPU, `startx`
  in place of a display manager, the keyring unlocked by the session rather
  than by PAM) are recorded with each gate.
- 2026-12-01, owner. The branch merges `origin/main` (#977 and #939) before
  the gates, so the gates, the integration review and the pre-push run name
  one commit that contains it.
- 2026-12-01, owner. The community receipt on the pull request, from #976's
  reporter (CachyOS, Hyprland on Wayland, GNOME Keyring), is supporting
  evidence beside the VM gates; it marks no gate by itself.
- 2026-12-01, owner. Licence records for the libraries PyInstaller copies
  from the build machine, and the launcher's full contents, are added now
  rather than at the redistribution review. No issue for a renderer without
  WebGL.
- 2026-11-30, owner. The description a Wayland desktop shows when it asks
  about the Press to talk binding stays English only (review finding
  P8-F10).
- 2026-11-30, owner. A Linux AppImage is to be offered as a download, which
  reverses D1 and, with it, P6: a published build needs the licence records
  completed and the owner's redistribution review (C2). Nothing is published
  from this branch or from the WSL2 rehearsal build. The download is built
  from the merged `main` commit after Phase 8, the gates and the merge, and
  the README's Download table gains its row then. How it is published (the
  release target tables, the review receipt, the destination, the version
  wording in About and D4's no-update rule) is a separate change to plan
  after this one merges; this plan's scope stays the source build.

Agent proposals, accepted by the owner with the plan on 2026-11-24:

- **PD1, starting before Windows 10 merges.** Stack on
  `origin/build/windows-10-support` as described above, so the macOS-side
  phases need not wait for that work's Windows gate. Alternative: wait for
  the merge.
- **PD2, Linux process guard.** A small C program,
  `native/process-guard/process_guard_linux.c`, with the Windows guard's
  contract: first output line `animama-process-guard pid=<pid>`, standard
  input as the lifeline, a graceful stop, then a kill after 15 seconds. It
  runs the service in its own process group, sends `SIGINT` on lifeline
  close (PostgreSQL's fast shutdown; a graceful stop for the server), and
  kills the group at the deadline or once the service exits. The kernel kills
  the service if the guard itself is killed. Alternative rejected: a wrapper
  that only arms a parent-death signal and execs the service. It is smaller,
  but nothing would escalate when a service ignores the signal, and the
  guarded launch path, handshake and process record would differ per
  platform. Known limit: unlike a Windows job, a killed guard does not take
  the service's own children with it; PostgreSQL's children exit when the
  postmaster dies, and A4 checks the rest.
- **PD3, credential protection.**
  - On Linux the app appends `--password-store=gnome-libsecret` before
    `ready`, unless the user passed that switch or the desktop is KDE, where
    Electron's own KWallet choice stands.
  - Protection is read from a probe encryption: `v11` means a secret store,
    anything else means unprotected. The format is Chromium's, not a
    documented API, so the check is commented for review on every Electron
    upgrade, as the existing "temporarily unavailable" match is.
  - Consent is a startup-page state: error code
    `unprotected_storage_consent_required`, with Continue and Quit. Continue
    records `secrets/unprotected-storage.json` in the data directory and
    retries. The record is removed when the vault moves under a secret store.
  - A `v11` vault opened while the probe is unprotected stops with
    `secure_storage_unavailable` before any decrypt or write.
- **PD4, sandbox refusal.** On a packaged Linux app, the switches
  `no-sandbox`, `disable-gpu-sandbox` and `disable-seccomp-filter-sandbox`
  are refused at `ready`, before the supervisor starts or a window opens: a
  native message box in the shell locale, then exit code 1. Other platforms
  are unchanged (C7).
- **PD5, launcher.** `toolsets.appimage: "1.0.3"` and `executableArgs: []`
  for the Linux target. If the static launcher fails at G1, fall back to the
  legacy launcher and document the FUSE 2 package.
- **PD6, minimum system.** As described under the approach. The Linux lock
  and source manifest carry the literal `glibc` where other targets carry a
  version, and the audit re-measures.
- **PD7, build root.** `/var/tmp/animama-build` on Linux, private to the
  builder and checked as today, so no home path is compiled in. The uv cache
  goes under `$XDG_CACHE_HOME`.
- **PD8, update policy.** A Linux stage seals an update policy with updates
  ended and no publisher. `RELEASE_TARGETS`, redistribution reviews and
  publication stay macOS and Windows only.
- **PD9, running the gates.** Preferably an agent session on the reference
  system, in a clone at the pull request's head, so failures are repaired
  where they occur. Otherwise the owner runs the listed commands and returns
  the receipts.
- **PD10, feasibility.** Implement R8 and R9 on X11 and R10 as described;
  Wayland reports R8 and R9 unavailable with a reason.

## Phased implementation

Preparation for every phase, from `src/frontend`:
`pnpm install --frozen-lockfile`. The worktree was created with Git LFS
smudging skipped; run `git lfs pull` before any runtime stage or full suite.
No Compose stack is needed. Real Electron windows are not driven from the
macOS host without asking the owner.

Every phase ends with `python3 scripts/public-release/check_source.py` from
the repository root after staging new files, because every new tracked file
needs an entry in `licenses/source-review.json`.

### Phase 1: Linux admitted as a runtime target

Review tier: high risk. It changes build and packaging tables and the startup
contract that decides whether the app runs.

Requirements: R1 (the refusals), R3, R11 (no feed), C1, C3 (startup half),
C7, the message item of R13. Acceptance: A9's test, A11, and the path rule of
A3. Starting source: the merge described under PD1.

Steps, tests first:

1. **Target parsing.** In `tests/runtime-packaging.test.mjs`, require
   `parseTarget` to accept `linux-x64` on a Linux x64 host and to refuse
   `linux-arm64` and any cross-build. Give `parseTarget` an injectable host
   so the test runs on macOS. Update `common.mjs`: the target list and its
   messages; `nativeLockFile` as an explicit per-target map that throws for
   an unknown target; the Linux build root and uv cache (PD7).
2. **Tables.** Add `linux-x64` to `source-manifest.json` and to
   `desktop-runtime.schema.json` (platform `linux`, pinned to `x64`), with
   tests that a Linux manifest validates and `linux` on `arm64` does not.
3. **Packaging gate.** In `tests/windows-native.test.mjs`, change the
   packaging-gate test: `linux-x64` is accepted, `linux-arm64` refused.
   Update `PACKAGED_TARGETS` and its message in `before-build.mjs`.
4. **Update policy (PD8).** Test that `stagedUpdatePolicy("linux-x64")`
   returns a policy with updates ended and no publisher, that the macOS and
   Windows results are unchanged, and that a `linux-x64` redistribution
   review is still refused. Implement in `release-policy.mjs`.
5. **Startup check (PD6).** In `tests/runtime-state.test.ts`: Linux x64 is a
   supported platform and Linux arm64 is not; a manifest minimum of
   `glibc-2.38` is met by a running `2.42` and by `2.38`, not by `2.37`, and
   not when the running C library is unknown; a malformed minimum is an
   invalid manifest. Implement in `manifest.ts`, reading the running version
   through an injectable function: Node's process report, with
   `getconf GNU_LIBC_VERSION` as the fallback. macOS and Windows comparisons
   keep their exact behavior.
6. **Data root.** New `tests/linux-storage.test.ts`: an absolute
   `XDG_DATA_HOME` is used; a relative or empty one is ignored; unset falls
   back to `~/.local/share`; the development override still wins; macOS and
   Windows roots are unchanged. Implement in `prepareDesktopIdentity`. Linux
   skips adoption of the pre-rename profile, which no packaged Linux build
   ever wrote.
7. **No feed.** Replace the inline platform choice in `main.ts`'s
   `initializeUpdates` with one tested function that returns no update
   platform for Linux, and test that nothing is opened without one.
8. **Message.** Update `unsupported_runtime_platform` in the five locale
   files to name Linux x64 and the older-system case.

Checks, from `src/frontend`: `pnpm desktop:test`, `pnpm check`,
`pnpm desktop:build`, `pnpm prettier:check`.

Not run in this phase: the full pre-push suite (Decision Log); any stage,
which needs the reference system.

Recovery: source-only; reverts with the commit.

Completion: the checks pass on a committed tree, the review finds no open
blocker, and the macOS and Windows expectations in the touched tests are
unchanged except where Linux was listed as refused.

Starting source: `b7c69ecca`, the merge of `origin/build/windows-10-support`
(`9d3cb6491`) into this branch under PD1.

Results:

- `parseTarget` takes an injectable host; `RUNTIME_TARGETS` in `common.mjs`
  is the one list the staging and packaging gates read.
- `manifest.ts` gained `validMinimumOs`, `meetsCLibrary` and
  `runningCLibrary`. `runtimePlatform("linux").minimumOs` is the marker
  `glibc`; a staged Linux manifest carries `glibc-<major>.<minor>`.
- `desktopDataRoot` in `paths.ts` holds the per-platform rule;
  `prepareDesktopIdentity` takes the platform as a parameter for tests.
- `hostUpdatePlatform` in `updates/policy.ts` replaces the inline choice in
  `main.ts`.
- `stagedUpdatePolicy("linux-x64")` returns `sourceBuildUpdatePolicy(...)`.

Test order: steps 2–8 were written test first and seen failing. Step 1's
`common.mjs` change was written before its tests, which were added
immediately after.

Check record (2026-11-24, macOS arm64 host, working directory `src/frontend`,
staged uncommitted work; trees are index hashes):

| Command | Result | Tree |
| --- | --- | --- |
| `pnpm desktop:test` | Pass: 41 files passed, 2 skipped; 692 tests passed, 14 skipped | `475c4c1a5eca` |
| `pnpm desktop:check` | Pass | `475c4c1a5eca` |
| `pnpm --filter animama-desktop prettier:check` | Pass | `475c4c1a5eca` |
| `python3 scripts/public-release/check_source.py` (repository root) | Pass | `475c4c1a5eca` |
| `pnpm check` | Pass | before a formatting-only change to `common.mjs` |
| `pnpm desktop:build` | Pass | same earlier tree |
| `pnpm exec vitest run tests/linux-storage.test.ts tests/linux-target.test.mjs tests/runtime-state.test.ts` (from `desktop`) | Pass: 3 files; 92 tests passed, 4 skipped | repair, see below |

The 14 skipped tests are suites that need a Windows host or a staged Windows
runtime (`process-guard.test.ts`, `windows-storage.test.ts`, three cases in
`runtime-state.test.ts`).

The repair check ran in the working tree while it also held Phase 2's
unstaged edits; the two repaired test files were identical in the index and
the working tree. The repaired Phase 1 index is tree `828f28bb3624`. Phase 2's
full run covers the combined tree.

Not run: the full pre-push suite (`make check-test`, `pnpm verify`,
`pnpm web:test:browser`), by the owner's standing instruction; any stage,
which needs the reference system.

#### Code Review #1 Findings

Reviewed source: staged tree `475c4c1a5eca` against `b7c69ecca`. High-risk
tier: one analysis reviewer and one checks reviewer.

Checks reviewer: confirmed the tree and reran `pnpm desktop:test`,
`pnpm desktop:check`, `pnpm check`, `pnpm desktop:build` and
`check_source.py`. All passed with the recorded counts.

Analysis reviewer:

- **P1-F1 (required).** `tests/linux-storage.test.ts` and
  `tests/linux-target.test.mjs` asserted POSIX path literals, while
  `desktopDataRoot` and `uvCacheDir` join with the host's separator. The two
  tests would fail on a Windows host, against C7 and A11.
- **P1-F2 (optional).** No test shows `verifyRuntime` raising
  `unsupported_runtime_platform` for an older C library; removing the Linux
  clause would leave every test green.
- **P1-F3 (optional, for the owner).** systemd ages `/var/tmp` at 30 days, so
  the build interpreter under PD7's root can be partly deleted.
- **P1-F4 (note).** `source-manifest.json`'s hash enters every target's
  licence inventory, so macOS and Windows inventories change by one hash. The
  Windows 10 work already changed that file.
- **P1-F5 (optional).** The schema test asserts the schema's JSON text, not a
  validation. The reviewer validated it separately: Linux x64 passes the rule
  and Linux arm64 fails it.

Checked without finding: macOS and Windows parity of the startup check, data
roots and uv cache; R3's four `XDG_DATA_HOME` cases; the single update gate;
the sealed Linux policy and its one reader; the refusals of R1; the
translations.

#### Code Review #1 Revisions

- **P1-F1: accepted.** The Linux expectations are built with `path.join`.
  Verified by the repair check above.
- **P1-F2: accepted.** A Linux-host-only case with a minimum of `glibc-999.0`
  was added to the manifest custody suite. It is skipped on macOS and Windows
  and first runs at G1.
- **P1-F3: partly accepted.** The comment in `common.mjs` states the limit and
  the recovery, and the Decision Log raises it for the owner. The root is
  unchanged.
- **P1-F4: recorded.** No change. No macOS or Windows stage output is claimed
  byte-identical; C7 concerns behavior.
- **P1-F5: rejected.** The desktop package has no JSON Schema validator, and
  adding a dependency for one test is not warranted. The reviewer's
  validation is the evidence.

Repair budget: one of two rounds used.

#### Code Review #2 Findings

Targeted recheck of the repair, staged tree `828f28bb3624` against
`475c4c1a5eca`. Result: pass, no regression.

- P1-F1 resolved: every expectation in both files matches under Windows path
  rules; the reviewer mirrored the two functions with `path.win32` and
  compared all 14 cases.
- P1-F2 resolved: `glibc-999.0` passes the manifest's validity block and
  reaches the C library comparison. The comparison against a real C library
  first runs on the reference system.
- P1-F3 resolved as dispositioned: the change is a comment.

The reviewer reran the three repaired test files on an export of the exact
tree: 3 files passed; 91 tests passed, 4 skipped. The implementer's count of
92 included one Phase 2 test in the working tree.

#### Code Review #2 Revisions

None needed.

### Phase 2: process ownership

Review tier: high risk. It adds a native helper and changes how services are
started, stopped and recognised after a crash.

Requirements: R4. Acceptance: the logic behind A4; A4 itself is gate G2.
Depends on Phase 1.

Steps, tests first:

1. **Guard behavior.** New `tests/process-guard-posix.test.ts` compiles
   `process_guard_linux.c` with the host's C compiler into a temporary folder
   and requires: the handshake line first; a graceful child stopped by
   closing the lifeline, with its exit status passed on; a child that ignores
   the signal killed at the deadline, together with a grandchild in its
   group; the same when the guard receives `SIGTERM`; the service's
   environment passed through unchanged; a usage error without `--`. The test
   build shortens the grace period with a compile-time definition. The suite
   runs on Linux and macOS and is skipped, with a logged reason, where no C
   compiler exists.
2. **Guard source (PD2).** Write `native/process-guard/process_guard_linux.c`
   in portable C. The Linux-only calls (child subreaper, parent-death signal)
   sit behind `#ifdef __linux__`, so macOS exercises everything else.
3. **Guarded launch.** In `tests/process-guard.test.ts` and
   `tests/runtime-supervisor.test.ts`, require that Linux launches go through
   the guard with the lifeline, that `runCommand` drops the handshake line,
   and that a missing guard is `process_guard_unavailable`. Generalise
   `spawnService`, `PROCESS_GUARD_PATH` and the supervisor's `useProcessGuard`
   call from "Windows" to "guarded platform". Windows behavior and paths are
   unchanged. `scripts/runtime/schema-fingerprint.ts` uses the guard on Linux
   too.
4. **Process record.** Test that on Linux a live recorded process blocks the
   next launch only while `/proc/<pid>/exe` is the recorded guard or service
   image, and that a process whose image cannot be read does not block.
   Implement beside the Windows image lookup, with an injectable reader.

Checks, from `src/frontend`: `pnpm desktop:test`, `pnpm desktop:check`,
`pnpm desktop:build`, `pnpm prettier:check`.

Limits to record: on macOS the test proves the portable logic. The
parent-death signal, the subreaper and the `/proc` lookup first run at G2.

Recovery: source-only.

Completion: the checks pass, the review finds no open blocker, and macOS and
Windows launches are shown unchanged by their existing tests.

Starting source: `af1994f91` (Phase 1).

Results:

- `native/process-guard/process_guard_linux.c` is the guard. It checks that
  the executable can be run before forking, so a missing service exits 3 with
  no handshake, and it holds the service behind a pipe until the handshake
  line is written, so that line is always first.
- `processes.ts` uses the guard whenever one is selected and requires one on
  Windows and Linux (`guardedPlatform`). macOS selects none and launches
  directly, as before. The process record compares images through an
  `ImageLookup`: Windows as before, Linux from `/proc/<pid>/exe`.
- `processGuardPath(platform)` in `manifest.ts` names the staged guard; the
  manifest check requires it on both guarded platforms and treats `bin/` as
  critical.
- The test fixture compiles the guard for the host on demand
  (`posixProcessGuard`), with a 1.5 second grace period. Generic launch tests
  use `hostProcessGuard`: the staged guard on Windows, the compiled one on
  Linux, none on macOS.

Test order: the guard's C source was drafted and exercised by hand before its
test file existed, while Phase 1's tree was frozen for review; the suite was
written next and passed on first run. The `processes.ts` and `manifest.ts`
changes were made against failing or newly added tests.

Check record (2026-11-24, macOS arm64 host; run on an export of the staged
tree, `git archive 05f00ef7fd13`, with the worktree's `node_modules` linked
in; working directory `src/frontend` of that export):

| Command | Result | Tree |
| --- | --- | --- |
| `pnpm desktop:test` | Pass: 43 files passed, 2 skipped; 706 tests passed, 16 skipped | `05f00ef7fd13` |
| `pnpm desktop:check` | Pass | `05f00ef7fd13` |
| `pnpm desktop:build` | Pass | `05f00ef7fd13` |
| `pnpm --filter animama-desktop prettier:check` | Pass | `05f00ef7fd13` |
| `python3 scripts/public-release/check_source.py` (repository root, worktree index) | Pass | `05f00ef7fd13` |

The two skips beyond Phase 1's fourteen are Linux-host-only: the guard being
killed outright, and Phase 1's older-C-library case.

Not run: the full pre-push suite, by the owner's standing instruction;
`pnpm check`, because no web, package or locale file changed; anything on
Linux. The parent-death signal, the child subreaper and the `/proc` lookup
have not run anywhere yet.

#### Code Review #1 Findings

Reviewed source: commit `c42246a40` against `af1994f91`. High-risk tier: one
analysis reviewer and one checks reviewer.

Checks reviewer, on an export of the commit: `pnpm desktop:test` (43 files
passed, 2 skipped; 706 passed, 16 skipped), `pnpm desktop:check` and
`pnpm desktop:build` pass and match the record; the two guard suites passed
three times in a row; the guard compiles without diagnostics under
`-std=c11 -O2 -Wall -Wextra -Werror`. It noted that the test fixture left a
temporary folder behind on every run.

Analysis reviewer, who also compiled and ran the guard in a Linux container
(gcc 12.2, glibc 2.36):

- **P2-F1 (required).** `tests/runtime-state.test.ts`, "reports PostgreSQL's
  refusal of an elevated token", starts a service with no guard selected, so
  it fails on a Linux host, where a guard is now required.
- **P2-F2 (required).** The Linux image comparison used the host's
  `path.resolve`, so the new process-record test fails on a Windows host.
- **P2-F3 (required).** The guard forked with its handlers installed and its
  signals unblocked. A stop arriving before the service reset them ran the
  guard's handler inside the service and was lost, so the service was killed
  at the deadline instead of stopping at once. Measured in the container:
  with the lifeline already closed, 15 of 30 runs.
- **P2-F4 (required).** The Linux-only test that kills the guard left the
  service's grandchild running, and no test cleaned up services or
  grandchildren after a failure.
- **P2-F5 (required).** A comment in `processes.ts` and in its test said an
  unmounted image reads as "(deleted)". It does not: only an unlinked file
  does; a lazily detached mount gives a mount-relative path.
- **P2-F6 (optional).** `terminate` waited 15 seconds, the guard's own grace,
  so Electron could kill the guard just as the guard was about to kill the
  service's group.
- **P2-F7 (optional).** Adopted orphans are waited for, never signalled.
- **P2-F8 (optional).** A `poll` failure returned without killing the
  service's group.
- **P2-F9 (optional).** A file that passes the run check but cannot be
  executed still gets a handshake before exit 127.
- **P2-F10 (optional).** A 1.5 second test grace could turn an expected
  graceful exit into a kill on a loaded host.

Confirmed sound: the handler is async-signal-safe; the handshake is always
the first line; the look, kill, reap sequence is safe against process ID
reuse; SIGINT to the service alone is right for the postmaster and for the
server; every former Windows branch in `processes.ts` is equivalent and
macOS never selects a guard; existing manifests are unaffected.

#### Code Review #1 Revisions

- **P2-F1: accepted.** The test selects `hostProcessGuard` and is skipped
  where no guard can be built.
- **P2-F2: accepted.** `path.posix.resolve`.
- **P2-F3: accepted.** The guard blocks its four signals across `fork`. The
  service restores default actions and then unblocks, so a pending stop ends
  it at once; the guard unblocks rather than restores its mask. New test:
  with no lifeline, 20 starts in a row must each end with 130 in under half
  the grace period. The old guard managed 1 of 20 on macOS; the repaired one
  20 of 20, and 30 of 30 twice in a Linux container.
- **P2-F4: accepted.** The suite records every service and grandchild it
  starts and kills them after each test.
- **P2-F5: accepted.** Both comments corrected. The consequence is a G2
  check: whether a lazily detached AppImage mount lets a second launch start
  while an earlier launch's services are still stopping.
- **P2-F6: accepted.** `stopTimeout()` gives a stop 22 seconds under the
  Linux guard and 15 elsewhere.
- **P2-F7: recorded.** PD2 states this limit. G2's termination harness is
  the check, including the server's parser child, which starts its own
  session.
- **P2-F8: accepted.** The group is killed before that return.
- **P2-F9: recorded.** No change: the main process sees the service exit
  127 at once.
- **P2-F10: accepted.** The test grace is 3 seconds.
- **Fixture leak (checks reviewer): accepted.** The compiled test guard is
  kept in the ignored build cache under a name made from its source, not in
  a new temporary folder per run.

Linux container run of the repaired guard (2026-11-24, `node:22-bookworm`,
aarch64, gcc 12.2, glibc 2.36, 1.5 second grace; not the reference system):
closed lifeline 30 of 30 and pipe closed after spawn 30 of 30 ended with 130;
a graceful service exited 7 after the handshake; a service ignoring the
signal was killed with its group after 1.8 seconds; killing the guard took
the service with it; an orphan in its own session was waited for.

Repair check (macOS arm64, export of staged tree `5ccde6a34b95`, working
directory `src/frontend`): `pnpm desktop:test` passes with 45 files passed,
2 skipped; 735 tests passed, 16 skipped. `pnpm desktop:check` and the desktop
`prettier:check` pass.

Repair budget: one of two rounds used.

#### Code Review #2 Findings

Targeted recheck of repair commit `9a3bc9171`. Result: pass, no regression.

- P2-F1 to P2-F6, P2-F8, P2-F10 and the fixture leak: resolved. P2-F7 and
  P2-F9: recorded, defensible.
- P2-F3 measured on Linux (`node:22-bookworm`, aarch64, 1.5 second grace):
  closed lifeline 60 of 60 ended with 130; a stop signal 0 to 3 milliseconds
  after spawn 178 of 180, the other two before the guard had installed its
  handlers and none slow; a service that exits at once 300 of 300 with no
  hang; an inherited blocked mask 80 of 80.
- The reviewer reran `pnpm desktop:test` on a macOS export (45 files passed,
  2 skipped; 735 passed, 16 skipped) and, in the Linux container, the guard,
  process-record and runtime-state suites, which passed.
- Three optional notes: the fixture's cache name should include the host; the
  deadline test should carry its own timeout; `runtime-state.test.ts` should
  reset the guard selection after each test.
- Outside Phase 2: at this commit 52 of 63 tests in
  `tests/runtime-supervisor.test.ts` fail on a Linux host, because Phase 3's
  gate sees that suite's fake encryption as unprotected.

#### Code Review #2 Revisions

The three optional notes are applied. The Linux-host failure belongs to
Phase 3 and is repaired there.

### Phase 3: credential storage and the sandbox

Review tier: high risk. It changes how keys are protected and adds a refusal
that guards the security boundary.

Requirements: R5, R6, C10, C11. Acceptance: the logic behind A5 and A6; both
are gates. Depends on Phase 1.

Steps, tests first:

1. **Store selection.** New `tests/linux-secret-store.test.ts`: no switch on
   macOS or Windows; `gnome-libsecret` on Linux for an unrecognised, GNOME or
   empty desktop name; nothing when the desktop is KDE or the user passed
   `--password-store`. Implement a pure function and call it in `main.ts`
   before `ready`.
2. **Protection and transitions.** In `tests/runtime-state.test.ts`, with a
   fake encryptor that emits `v10` or `v11` ciphertext, require every case of
   PD3: a new vault under a store; consent required with no store and no
   record; creation after consent; no second question on the next launch; a
   `v10` vault rewritten as `v11` when a store appears, and the record
   removed; a `v11` vault with no store stopping with
   `secure_storage_unavailable` and the file untouched; Quit leaving neither
   vault nor database; macOS and Windows unchanged. Implement in `vault.ts`
   and the supervisor's vault stage.
3. **Startup page.** In the recovery tests, require the consent state to
   show its text, Continue and Quit, no Retry, and Linux wording for
   `secure_storage_unavailable` and the fresh-profile advice. Add the
   `acceptUnprotectedStorage` action to the runtime preload and IPC, accepted
   only while that state is current. Add the shell strings in five locales.
4. **Notice beside the keys.** Add `credentials.storage()` to the bridge and
   shared types, returning whether the vault is protected. Web tests require
   the notice in `DesktopCredentialsPanel` and the first-run key step when
   unprotected, and its absence otherwise. Add the strings in five locales.
5. **Sandbox refusal (PD4).** New `tests/sandbox-guard.test.ts`: refused for
   each listed switch on a packaged Linux app; allowed unpackaged, on other
   platforms and without a switch; the refusal runs before the supervisor
   starts. Implement the check and its localized message box in `main.ts`.
6. **Vault harness.** Extend `scripts/native/vault-encryption-harness.ts` to
   report, on Linux, the selected store and whether the written vault is
   protected, and to fail when a store was expected and the vault is not.

Checks, from `src/frontend`: `pnpm desktop:test`, `pnpm web:test` for the
touched components, `pnpm check`, `pnpm desktop:build`, `pnpm prettier:check`.

Limits to record: whether Electron uses the Secret Service on i3 once the
switch is set is unverified until G3. If it does not, the reference session
runs the consent path, and the owner decides whether that is acceptable or a
different mechanism is needed.

Recovery: source-only. Consent leaves no file of its own (see the Decision
Log).

Completion: the checks pass and the review finds no open blocker.

Starting source: `c42246a40` (Phase 2).

Results:

- `vault.ts`: `linuxPasswordStore`, `currentProtection`, `storedProtection`,
  `linuxVaultGate` and `CredentialVault.protect()`.
- The supervisor's vault stage runs the gate on Linux, moves a vault under a
  secret store that has appeared, and exposes `acceptUnprotectedStorage()`
  and `credentialStorage()`.
- The startup page has a consent state for
  `unprotected_storage_consent_required`: its own title, Continue and Quit,
  no Retry, Logs or error code. `secure_storage_unavailable` and the
  fresh-profile advice have Linux wording.
- New IPC channels `animama:runtime:accept-unprotected-storage` (recovery
  and main callers, no arguments) and `animama:credentials:storage` (main
  window only, status only).
- `DesktopCredentialsPanel`, which the first-run key step also uses, shows
  the notice and withholds its "encrypted with secure storage" sentence when
  the vault is unprotected. Its query key is built from
  `queryKeys.desktopCredentials.all`, so `product-ui` is unchanged.
- `security/sandbox-guard.ts`; `main.ts` refuses first thing after `ready`
  with a native message box.
- The vault harness reports the selected store and the vault's protection on
  Linux; `ANIMAMA_VAULT_HARNESS_EXPECT=system|unprotected` makes it fail on
  any other outcome. It skips the legacy phases on Linux, which has no
  earlier release.

Test order: steps 1–3 and 5 were written test first and seen failing. The web
notice test (step 4) was written with the component change. The harness
(step 6) has no test: it runs only inside Electron on the gate host.

Check record (2026-11-24, macOS arm64 host; run on an export of the staged
tree, `git archive fff3afd02866`, with the worktree's `node_modules` linked
in; working directory `src/frontend` of that export):

| Command | Result | Tree |
| --- | --- | --- |
| `pnpm desktop:test` | Pass: 45 files passed, 2 skipped; 733 tests passed, 16 skipped | `fff3afd02866` |
| `pnpm check` | Pass | `fff3afd02866` |
| `pnpm desktop:build` | Pass | `fff3afd02866` |
| `pnpm prettier:check` | Pass | `fff3afd02866` |
| `pnpm exec vitest run src/ui/settings` (from `web`) | Pass: 18 files, 208 tests | `fff3afd02866` |
| `python3 scripts/public-release/check_source.py` (repository root, worktree index) | Pass | `fff3afd02866` |

Not run: the full pre-push suite, including the rest of `pnpm web:test`, by
the owner's standing instruction; anything on Linux. No real secret store,
`--password-store` switch or message box has been exercised.

#### Code Review #1 Findings

Reviewed source: commit `6765c0e37` against `c42246a40`. High-risk tier: one
analysis reviewer and one checks reviewer.

Checks reviewer, on an export of the commit: `pnpm desktop:test` (45 files
passed, 2 skipped; 733 passed, 16 skipped), `pnpm check`,
`pnpm desktop:build`, the settings web tests (18 files, 208 tests), the four
Phase 3 desktop test files (110 tests) and the i18n type check all pass and
match the record.

Analysis reviewer:

- **P3-F1 (required).** The model-connection dialog has its own key field,
  which showed no notice and still said "Encrypted on this computer" when the
  vault is unprotected. Panels given their own description kept the same
  sentence above the notice.
- **P3-F2 (required).** `secure_storage_unavailable` on Linux offered Retry
  and said "then retry", but Electron settles where its key comes from when
  it starts, so Retry in the same process would loop.
- **P3-F3 (optional).** If showing the sandbox message threw, the exit was
  skipped and the unsandboxed app went on to open its recovery window.
- **P3-F4 (optional).** The `--password-store` check missed Chromium's
  single-dash spelling, and KDE was recognised from `XDG_CURRENT_DESKTOP`
  only, where Chromium also reads `DESKTOP_SESSION` and `KDE_FULL_SESSION`.
- **P3-F5 (optional).** A comment claimed one invalidation refreshes both
  the key statuses and the protection status; it does not.
- **P3-F6 (optional, owner's call).** `--single-process` and
  `--in-process-gpu` also run content outside the sandbox and were not
  refused.
- **P3-F7 (optional).** This plan's recovery section still listed a consent
  record file.

Reviewed without finding: every combination of store, vault, database and
consent in the gate; the switch timing; the IPC caller and arity checks; the
startup page's state changes; the guard's placement; the translations; C7.
The reviewer found `ELECTRON_DISABLE_SANDBOX` in the Electron binary and
expects it to appear as the `no-sandbox` switch.

#### Code Review #1 Revisions

- **P3-F1: accepted.** `DesktopKeyStorageNote` shows the host's sentence, or
  the warning in its place when the vault is unprotected. The panel uses it
  for the default and for any host description, and the connection dialog
  uses it under its key field. That covers every "encrypted" sentence in the
  web catalogs.
- **P3-F2: accepted.** On Linux the code has no Retry, and its text in five
  locales says to quit and reopen.
- **P3-F3: accepted.** The exit is in a `finally`.
- **P3-F4: accepted.** `linuxPasswordStore` asks Chromium's own switch parser
  and recognises KDE from all three variables.
- **P3-F5: accepted.** Comment corrected.
- **P3-F6: accepted.** Both switches are refused. The message still names
  `--no-sandbox`, the case the launcher produces.
- **P3-F7: accepted.** Recovery section corrected.
- G2 step 4 now also starts the AppImage with `ELECTRON_DISABLE_SANDBOX=1`.
- **Linux-host failure (from Phase 2's recheck): accepted.** The supervisor
  suite's fake encryption now writes the `v11` prefix a secret store gives,
  so a Linux host runs those tests as a protected system. The one test that
  counts encryption calls on macOS and Windows is skipped on Linux.

Repair check (macOS arm64, working directory `src/frontend`, in the worktree
with the repairs staged): `pnpm desktop:test` passes with 46 files passed, 2
skipped; 761 tests passed, 16 skipped; `pnpm check` and `pnpm prettier:check`
pass; `pnpm exec vitest run src/ui/settings` from `web` passes with 20 files,
213 tests. Each repair's test was seen failing first.

Repair budget: one of two rounds used.

#### Code Review #2 Findings

Targeted recheck of repair commits `5738192d2` and `4f8a9f8c1`. Result: one
blocking finding remains.

- **P3-F1: not resolved.** The web search settings have a third key field
  (`web-search/WebSearchSettings.tsx`, the Brave key) that still printed
  `keys.encrypted` directly. The other four "encrypted" sentences reach the
  screen only through the panel's description, as claimed.
- P3-F2 to P3-F7 and the Linux-host fix: resolved. The reviewer forced
  `process.platform` to `linux` in an export: the supervisor suite passed
  (62 passed, 1 skipped) and its pre-repair version failed 52 tests, so the
  simulation reproduces the original failure.
- Optional: after a failed sandbox message the rethrown error reaches the
  ready handler's `catch`, which would construct a recovery window in the
  exiting process, because only `allowQuit` was set.
- The reviewer reran, on an export of `4f8a9f8c1`: `pnpm desktop:test` (46
  files passed, 2 skipped; 761 passed, 16 skipped), `pnpm check`, and the
  panel and model settings web tests (6 files, 126 tests).

#### Code Review #2 Revisions

- **P3-F1: accepted.** The Brave key field uses `DesktopKeyStorageNote`. A
  new test reads every component source and fails if `keys.encrypted` is
  rendered outside that note; it failed on the web search file before the
  fix.
- **Optional: accepted.** The refusal's exit also sets `quitting`, which
  `showRecovery` checks first.

Repair check (macOS arm64, working directory `src/frontend`, in the worktree,
which also held unstaged Phase 5 files that no test below reads):
`pnpm desktop:test` passes with 46 files passed, 2 skipped; 763 tests passed,
16 skipped; `pnpm check` passes; `pnpm exec vitest run src/ui/settings` from
`web` passes with 20 files, 214 tests.

Repair budget: two of two rounds used.

#### Code Review #3 Findings

Final targeted recheck of commit `3eed0188d`. Result: pass.

- P3-F1 resolved. The reviewer listed every key field in the web app: the
  credentials panel (alone and hosted with a description in five places),
  the connection dialog and the web search settings. Each shows the warning
  and no "encrypted" sentence when the vault is unprotected. `product-ui`
  has no key field.
- The guard test fails when the fix is reverted and names the file. It
  misses an aliased translator or a namespaced key, and it covers only
  `keys.encrypted`.
- With `quitting` set, a failed message cannot reach the recovery window.
- Reran on an export of the commit: the panel, model and web search web
  tests (7 files, 135 tests), `pnpm desktop:test` (46 files passed, 2
  skipped; 763 passed, 16 skipped) and `pnpm check`.
- Noted, outside this round: while the protection status is loading, or if
  that call fails, the note shows the usual sentence.

#### Code Review #3 Revisions

None. The loading-state note is left as a known limit: protection is read
once per window, the sentence shows for one render, and a failed call cannot
tell which sentence is true.

#### Addition, 2026-11-28: the ChatGPT plan sign-in

`main` added ChatGPT plan sign-in after this phase was reviewed. The backend
keeps that session in its own file, encrypted with a key held in the vault,
so without a secret store the sign-in is no better protected than a provider
key. By the owner's decision of 2026-11-28 (Decision Log):

- the consent page's advice names the ChatGPT sign-in between the provider
  keys and the database password, in all five shell locales;
- the ChatGPT plan card shows the storage note, worded for a sign-in
  (`chatgptPlan.unprotected`, five locales), through `DesktopKeyStorageNote`,
  which gains a `warning` text for a secret that is not a key. The note is
  left out where the backend reports that no sign-in can be kept.

Commits `22c28eb51` and `f9a82722e`. Tests first: the card case failed
without the note and again before the guard; the consent-page assertion
failed on the old wording.

Checks (macOS arm64, working directory `src/frontend`, tree `b4bff8d07725`
unless stated):

| Command | Result |
| --- | --- |
| `pnpm exec vitest run src/ui/settings src/hooks src/ui/sidebar src/ui/generate src/app/local-runtime/setup` (from `web`) | Pass: 76 files, 748 tests |
| `pnpm desktop:test` | Pass: 48 files passed, 2 skipped; 793 tests passed, 16 skipped (tree `549ce7509e44`; only web files changed since) |
| `pnpm check` | Pass |
| `pnpm prettier:check` | Pass |
| `python3 scripts/public-release/check_source.py` (repository root) | Pass (tree `549ce7509e44`; no file added since) |

Not run: the full pre-push suite, which the high-risk tier asks for before
review and the owner's standing instruction defers to the final candidate;
browser tests; anything on Linux.

##### Code Review #1 Findings (addition)

Reviewed source `22c28eb51`, baseline `1dba3e10a`, high-risk tier. No
blocking finding. The note shows only when the main window of the desktop
app reports unprotected storage, and a browser renders nothing; no new IPC
or bridge; no import cycle and no new bundle reach. The English is fair: the
session file is encrypted under a key whose vault any program of the same
account can open. The four translations mirror each catalog's existing note
with the subject changed; the catalogs gained one line each. Every other
place a key is entered already goes through the note.

Checks rerun independently on an export: the card and credentials-panel
tests (31 passed), the consent-page and shell-locale tests (48 passed), and
the modules that import the card (53 files, 597 tests passed). With the note
removed in the export, the new case failed.

Not blocking: the full pre-push suite was not run before review; the note
also showed where the backend says no sign-in can be kept, beside a message
saying so; the spec's R5 does not name the sign-in; the card's own comment
lists two hosts and a third now renders it.

Result: pass.

##### Code Review #1 Revisions (addition)

- **Unrun suite: recorded** above.
- **Note beside "can't keep a sign-in": accepted** and fixed in `f9a82722e`,
  with a failing case first.
- **R5: recorded** as the owner's decision in the Decision Log; the
  published spec is unchanged.
- **Card comment: left.** It is `main`'s and not part of this change.

##### Code Review #2 Findings (addition)

Reviewed source `f9a82722e`, baseline `22c28eb51`, targeted recheck. No
finding. The guard hides the note only where the backend keeps no session
file; a signed-in account and a sign-in unavailable for another reason still
show it, rightly. The card test was rerun on an export (14 passed) and
failed there with the guard removed.

Result: pass. Repair budget: one of two rounds used.

### Phase 4: desktop integration

Review tier: standard. New settings and window behavior with no change to a
security or persistence boundary. The reviewer checks the `Exec` quoting,
because the entries name a path that the session will execute.

Requirements: R9, R10, R14, the wording of R11, C10. Acceptance: A9's
wording, the logic behind A8 and A12. Depends on Phase 1 and on PD10.

Steps, tests first:

1. **Session type.** A pure function returning `x11` or `wayland` from the
   environment and Electron's platform switch, with tests.
2. **Click-through (R9).** In `tests/pip-window-manager.test.ts` and a Quick
   Chat counterpart, require mouse events to be ignored over the pass-through
   zone on Linux X11, never on Linux Wayland, and unchanged elsewhere. Replace
   the two `clickThroughSupported` constants.
3. **Desktop entries.** New `tests/linux-desktop-entry.test.ts` for a pure
   module: entry text with `Exec` quoted by the Desktop Entry rules,
   including paths with spaces, quotes, `$`, backslashes and `%`; no sandbox
   switch; reading an entry back; and a status of absent, current, or stale
   when the path differs or the file is gone.
4. **Launch at login (R10).** In `tests/login-item.test.ts`, replace the
   Linux-unavailable case: unavailable unless packaged and running from an
   AppImage; enabled when the autostart entry exists; flagged when stale;
   turning it on writes the entry and turning it off removes it. The web
   setting gains the Linux hint, in five locales.
5. **Menu entry (R14).** The same module writes the entry under
   `$XDG_DATA_HOME/applications` and the icon under the hicolor theme, from
   an icon shipped in the app's resources. Add status, enable, disable and
   repoint through a new bridge, IPC handlers and shared types, each with
   tests. Add `ApplicationMenuEntrySetting` beside Launch at login, shown
   only where the bridge reports it available, with web tests and strings in
   five locales.
6. **Version wording (R11).** A web test requires About to show the rebuild
   line in a Linux desktop build and nowhere else. Add it in five locales.

Checks, from `src/frontend`: `pnpm desktop:test`, `pnpm web:test`,
`pnpm check`, `pnpm desktop:build`, `pnpm prettier:check`. The new settings
are checked in the running app at G4, not from macOS.

Recovery: source-only. The entries are plain files the setting removes.

Completion: the checks pass and the review finds no open blocker.

Starting source: `9a3bc9171` (Phase 2 repair, on top of Phase 3).

Results:

- `window/floating-window.ts`: `linuxSessionType` and
  `clickThroughSupported`; both managers read the latter in place of their
  Linux constant.
- `login-item/linux-desktop-entry.ts`: `desktopEntry`, `entryTarget`,
  `entryState`, `xdgFolder` and `LinuxDesktopEntries`, which serves both
  Launch at login and the menu entry for a packaged app whose launcher set
  `APPIMAGE`. Both entries are named `com.animama.desktop.desktop`.
- `main.ts` uses `LinuxDesktopEntries` for the login-item operations on
  Linux. The `LoginItem` class stays macOS and Windows only, so its existing
  test is unchanged; this differs from step 4's wording, not its outcome.
- New IPC channels `animama:menu-entry:status` and `animama:menu-entry:set`
  (main window, one boolean); `menuEntry` on the preload bridge.
- Web: `useDesktopMenuEntry`, `ApplicationMenuEntrySetting` beside Launch at
  login, the Linux "moved" hint for Launch at login, and the rebuild line in
  About for a Linux desktop build.
- Repointing a stale menu entry is the same call as turning it on, so there
  is no separate repoint operation.

Deviation from step 2: the click-through tests cover the gate function for
each platform and session type, not the two window managers, whose
constructors need a live Electron.

Test order: steps 1, 3, 4 and 5 (desktop side and IPC) were written test
first and seen failing. The web tests for steps 4–6 were written with their
components.

Check record (2026-11-24, macOS arm64 host; run on an export of the staged
tree, `git archive f93e49da80ff`, unless noted; working directory
`src/frontend`):

| Command | Result | Tree |
| --- | --- | --- |
| `pnpm desktop:test` | Pass: 46 files passed, 2 skipped; 757 tests passed, 16 skipped | `f93e49da80ff` |
| `pnpm check` | Pass | `f93e49da80ff` |
| `pnpm desktop:build` | Pass | `f93e49da80ff` |
| `pnpm prettier:check` | Pass | `f93e49da80ff` |
| `pnpm exec vitest run src/ui/settings src/hooks` (from `web`, in the worktree, whose tracked files equal the staged tree) | Pass: 38 files, 355 tests | `f93e49da80ff` |

The web hook tests cannot run in an export: Vite refuses the ONNX runtime
file reached through the linked `node_modules`, so six `useDictation` tests
fail there for that reason only. They pass in the worktree.

Not run: the full pre-push suite, including the rest of `pnpm web:test`, by
the owner's standing instruction; anything on Linux. No desktop entry has
been read by a real session, and no window has been driven.

#### Code Review #1 Findings

Reviewed source: commit `314114dec` against `9a3bc9171`. Standard tier: one
analysis reviewer, reusing the check record. Result: pass, no blocking
finding.

- **P4-F1 (optional).** Availability trusted `APPIMAGE` alone, which child
  processes inherit. An unpacked build started from a terminal that is
  itself an AppImage would write an entry for that other file.
- **P4-F2 (optional).** Status reads only `Exec`, so an autostart file that a
  desktop's own tool disabled in place still shows as on.
- **P4-F3 (optional).** The icon went under `hicolor/512x512`, but
  `build/icon.png` is 1024 pixels square.
- **P4-F4 (optional).** The PiP and Quick Chat documents still say Linux has
  no click-through, and give i3's sticky windows as the reason. Phase 7 owns
  the documents; G4 should check the toolbar after a workspace switch and
  Quick Chat typing under focus-follows-mouse.
- **P4-F5 (optional).** `useDesktopMenuEntry` duplicated
  `useDesktopLoginItem`.
- **P4-F6 (optional).** The repoint button unmounts while focused, so
  keyboard focus leaves the row.

Confirmed sound: the `Exec` quoting, simulated in both parse orders on 17
hostile paths, each giving exactly one argument equal to the path; the entry
files' modes and atomic replace; the IPC argument checks; that nothing in
either window manager depends on forwarded mouse moves; C7.

#### Code Review #1 Revisions

- **P4-F1: accepted.** Entries are available only when this process's
  executable lies inside `APPDIR`, with a test for an inherited variable.
- **P4-F2: not changed.** R10 asks for the moved-file state only. G4 records
  what the reference session's own tools do to the file.
- **P4-F3: accepted.** The icon is copied to
  `$XDG_DATA_HOME/icons/com.animama.desktop.png` and the entry names it by
  path, so no theme size folder has to match. An icon path with a control
  character is refused like an `Exec` path.
- **P4-F4: accepted for G4**, which now names both checks.
- **P4-F5: accepted.** Both hooks use `useDesktopSwitchSetting`.
- **P4-F6: accepted.** Focus moves to the switch after a repoint.

Repair check (macOS arm64, working directory `src/frontend`, worktree with
the repairs staged): `pnpm desktop:test` passes with 46 files passed, 2
skipped; 763 tests passed, 16 skipped; `pnpm check` and `pnpm prettier:check`
pass; `pnpm exec vitest run src/ui/settings src/hooks` from `web` passes with
38 files, 355 tests. The repairs are small and tested; no reviewer recheck
was run, as the standard tier allows for a fix whose test is rerun. The
final integration review covers them.

### Phase 5: stage, audit and package tooling

Review tier: high risk. Build, packaging and audit code.

Requirements: R1, C1, C2, C3 (measurement), C5. Acceptance: the tooling
behind A1 and A4. Depends on Phases 1 and 2.

Nothing in this phase can run against a Linux toolchain on the macOS host.
Its parsers and decisions are unit-tested from recorded tool output; its
first real run is G1.

Steps, tests first:

1. **Native lock.** Add `runtime/native-components.linux-x64.lock.json` with
   the same PostgreSQL and pgvector pins, GCC flags, a relative run path, and
   the allowed system libraries for the files this build compiles. Test its
   shape and that its pins equal the macOS lock's.
2. **ELF inspection.** New `scripts/runtime/linux-platform.mjs` with tests
   from recorded `readelf` output: detect ELF files; read required C library
   versions and take the highest; read needed libraries and run paths.
3. **Stage audit.** `auditLinuxStage` requires, for the files this build
   compiles (PostgreSQL, pgvector, the guard, the input hook), needed
   libraries from the lock's list or the stage itself, and no build-root or
   home path inside them. For every staged ELF file it refuses a run path
   that leaves the stage and records the needed libraries. It returns the
   measured minimum (PD6). Wire the Linux branch and the Electron binary path
   into `audit.mjs`.
4. **PostgreSQL build.** `scripts/runtime/native-linux.mjs`: build with the
   lock's inputs under the neutral prefix, stage the same closure as macOS as
   `.so` files, strip, and write `native-build.json` with the compiler and C
   library versions.
5. **Guard build.** A Linux branch in `process-guard.mjs` compiles the guard
   into `runtime/bin/` with hardening flags and checks it like any compiled
   file.
6. **Stage.** `stage.mjs` builds the guard on Linux and writes the measured
   minimum into the manifest. Confirm by reading that `licenses.mjs`,
   `measure.mjs`, `size.mjs` and the PyInstaller spec need no change, and
   record what was found.
7. **Package.** `electron-builder.yml`: the Linux runtime resources, the
   shipped icon, `executableArgs: []` and the launcher toolset (PD5).
   `package-development.mjs`: a tested function chooses the electron-builder
   targets and paths per target; the Linux path verifies the unpacked
   runtime inventory and fuse wire, requires the AppImage file, and checks
   that its embedded desktop entry carries no sandbox switch. Replace
   `dist:linux` with `pack:linux` and `build:linux`, and add
   `desktop:linux:build` to the workspace scripts.
8. **Termination harness.** Add `test-runtime-termination-linux.mjs`, which
   finds runtime processes through `/proc`, and make `desktop:test:termination`
   choose the harness by platform. The Windows harness file is not edited.

Checks, from `src/frontend`: `pnpm desktop:test`, `pnpm desktop:check`,
`pnpm desktop:build`, `pnpm prettier:check`.

Recovery: source-only. A stage only ever removes its own derived output
directory.

Completion: the checks pass, the review finds no open blocker, and the phase
record lists each step as "unit-tested, not yet run on Linux".

Starting source: `3eed0188d`.

Results, by step:

1. `runtime/native-components.linux-x64.lock.json`. Its `ldflags` use
   `$$ORIGIN`, which make turns into `$ORIGIN`.
2. `scripts/runtime/linux-platform.mjs`: `isElf`, `regularFiles`,
   `requiredGlibc`, `dynamicEntries`, `measureMinimumOs`.
3. `auditLinuxStage` and `compiledOnLinux` in the same module; `audit.mjs`
   has the Linux branch, the Electron binary path and the minimum check.
   Changed from the plan: a run path outside the stage is refused for the
   files this build compiles and for any file when it points at a
   build-machine folder; a system run path on a library copied from the
   system is recorded, not refused, because the frozen backend may carry
   such libraries.
4. `scripts/runtime/native-linux.mjs`: `buildPostgresLinux` and
   `linuxPostgresClosure`.
5. `process-guard.mjs` builds the Linux guard with hardening flags.
6. `stage.mjs` builds the guard on Windows and Linux and writes the measured
   minimum. Read, no change needed: `licenses.mjs` (the Linux guard falls
   under the first-party default), `measure.mjs` and `size.mjs` (a target
   without a baseline is held to the hard caps), and the PyInstaller spec
   (no macOS-only setting applies off macOS).
7. `electron-builder.yml` (`toolsets.appimage`, `executableName`,
   `executableArgs: []`, the runtime and icon resources);
   `package-development.mjs` is now `developmentPackage()` plus a `main()`
   that runs only as a script, and checks the AppImage's own desktop entry;
   `pack:linux`, `build:linux`, `desktop:linux:build`. `dist:linux` is gone.
8. `test-runtime-termination-linux.mjs` and a dispatcher. Unlike the Windows
   harness it does not require the worker's exit code to be zero, which a
   SIGINT stop may not give; G2 records what it is.

Test order: the tests for steps 1–5 and 7 were written with the code, not
before it. Steps 6 and 8 have no unit test: they are wiring and a host-only
harness.

Check record (2026-11-24, macOS arm64 host; export of the staged tree,
`git archive e672fb867b34`; working directory `src/frontend`):

| Command | Result | Tree |
| --- | --- | --- |
| `pnpm desktop:test` | Pass: 47 files passed, 2 skipped; 780 tests passed, 16 skipped | `e672fb867b34` |
| `pnpm desktop:check` | Pass | `e672fb867b34` |
| `pnpm desktop:build` | Pass | `e672fb867b34` |
| `pnpm prettier:check` | Pass | `e672fb867b34` |
| `python3 scripts/public-release/check_source.py` (repository root, worktree index) | Pass | `e672fb867b34` |

Linux container run (2026-11-24, `node:24-bookworm`, aarch64, gcc 12.2,
glibc 2.36; not the target architecture and not the reference system). A
scratch driver called the new code directly, because `parseTarget` rightly
refuses that host:

- `buildPostgresLinux` configured, built and staged PostgreSQL 16.15 and
  pgvector 0.8.6. The staged closure is the six programs, `libpq.so.5`, the
  two extensions, PL/pgSQL, the snowball dictionary and the encoding
  conversions.
- Every program carries the run path `$ORIGIN/../lib` and needs only libc,
  libm and the staged libpq.
- `buildProcessGuard` compiled the guard with its hardening flags.
- `auditLinuxStage` passed on the 36 ELF files and measured `glibc-2.34`,
  the same value `measureMinimumOs` gave.
- `initdb` created a cluster; `pg_isready` run through the guard printed the
  handshake and then its answer; `pg_dump` connected with the password; in
  single-user mode `CREATE EXTENSION vector` and `pg_trgm` succeeded and
  reported 0.8.6 and 1.6.

Not run: the full pre-push suite, by the owner's standing instruction;
`runtime:stage`, `runtime:audit` and `pack:linux` anywhere; the frozen
backend build, the web build, electron-builder and its AppImage toolset on
Linux; the termination harness. Those are G1 and G2.

#### Code Review #1 Findings

Reviewed source: commit `13f63b958` against `3eed0188d`. High-risk tier: one
analysis reviewer and one checks reviewer.

Checks reviewer, on an export of the commit: `pnpm desktop:test` (47 files
passed, 2 skipped; 780 passed, 16 skipped), `pnpm desktop:check` and
`pnpm desktop:build` pass and match the record; the five packaging test files
pass (127 tests); every electron-builder key used is valid in the 26.18.0
schema, where `toolsets.appimage` accepts `0.0.0`, `1.0.2` and `1.0.3`;
importing the packager starts no build; in a Linux container the desktop
suite passed with 47 files and 767 tests. It found that the packager, started
through a symlinked checkout, built nothing and exited 0.

Analysis reviewer, who traced the Linux path through the stage, the audit and
the packager and found no step that must fail on the reference system:

- **P5-F1 (required).** `readelf` ran in the builder's locale, and the
  parsers match its English headings. With translated output a file would
  appear to need no library and have no run path, and the audit would accept
  it.
- **P5-F2 (required).** The AppImage carries binaries no inventory names:
  electron-builder copies its toolset's launcher and six desktop libraries
  into it, and its launcher puts those libraries ahead of the system's. C2
  asks for an inventory of every component the Linux build adds.
- **P5-F3 (optional).** `GLIBC_ABI_DT_RELR` was ignored, though only glibc
  2.36 and later can load such a file, so the minimum could be under-reported.
- **P5-F4 (optional).** Any absolute run path outside the repository, build
  root and home passed without notice, including one under `/tmp`.
- **P5-F5 (optional).** The termination harness had no positive control: a
  process listing that matched nothing would pass every check.
- **P5-F6 (optional).** The Windows installer's success line changed wording.
- **P5-F7 (optional).** The packager's entry guard, as the checks reviewer
  showed.
- **P5-F8 (optional).** Defining `_FORTIFY_SOURCE` fails with `-Werror` where
  the compiler predefines it, as Ubuntu's does.

For the gate: the build needs a umask of 022; node-gyp needs a system
`python3`, which R1's prerequisites do not name; a PyInstaller library whose
`$ORIGIN` run path climbs above `backend/` would stop the audit; the system
libraries PyInstaller copies into the backend should be read from the audit
report for the licence inventory.

Confirmed sound: the electron-builder keys and that `toolsets` cannot affect
macOS or Windows builds; the AppImage entry check; that the guard enters the
manifest as executable and critical; the minimum-OS condition for macOS and
Windows; the size checks for a target without a baseline; the PostgreSQL
closure; Linux x64 wheels for every locked Python package.

#### Code Review #1 Revisions

- **P5-F1: accepted.** `inspectElf` runs `readelf` with `LC_ALL=C`, with a
  test of the exact call.
- **P5-F2: accepted.** A Linux stage adds the record `appimage-toolset` to
  the licence inventory, naming the launcher and the six libraries at the
  toolset version `electron-builder.yml` pins, with review pending like every
  unreviewed record. Their terms are stated by family, not verified per file;
  the owner may want a closer review before anyone is handed an AppImage.
- **P5-F3: accepted.** The marker counts as glibc 2.36.
- **P5-F4: accepted.** A staged library may search the stage through
  `$ORIGIN` or the system's `lib` folders; any other absolute run path stops
  the audit.
- **P5-F5: accepted.** The harness fails if it finds no runtime process while
  the app is ready, resolves the runtime's real path, and guards its cleanup
  as the Windows harness does.
- **P5-F6: accepted.** The installer line is as before; the Linux line names
  the AppImage.
- **P5-F7: accepted.** The guard compares real paths. Through a symlink the
  packager now runs and refuses the wrong host, where it exited 0.
- **P5-F8: accepted.** `-U_FORTIFY_SOURCE` precedes the definition.
- Gate notes: G1 step 1 now names `python3` and the umask, and G1 step 3
  asks for the copied system libraries.

Repair check (macOS arm64, working directory `src/frontend`, worktree
holding both this repair and Phase 6's): `pnpm desktop:test` passes with 47
files passed, 2 skipped; 785 tests passed, 16 skipped; `pnpm desktop:check`,
`pnpm desktop:build` and `pnpm prettier:check` pass. Each repair's test was
seen failing first. In the Linux container, with `LANG=de_DE.UTF-8`, the
repaired guard build and audit passed on the earlier PostgreSQL build and
measured the same `glibc-2.34`.

Repair budget: one of two rounds used.

#### Code Review #2 Findings

Targeted recheck of repair commit `a60f968ab`. Result: pass, no regression.

- P5-F1 to P5-F8: resolved. For P5-F1 the reviewer generated a French locale
  in a container: `readelf` then prints translated headings that the parsers
  miss, and `LC_ALL=C` restores the English ones even with `LANGUAGE` set.
  The implementer's German run proved nothing, because binutils ships no
  German catalogue. For P5-F4 the reviewer inspected Electron 45.3.1's six
  Linux x64 ELF files and the 146 in the locked x64 wheels: all carry only
  `$ORIGIN` run paths that stay inside the stage.
- Reran on an export of the commit: `pnpm desktop:test` (47 files passed, 2
  skipped; 785 passed, 16 skipped), `pnpm desktop:check`, and three packaging
  test files (117 tests).
- Optional notes: the system-folder rule did not normalise the path, so
  `/usr/lib/../../tmp/x` passed; an empty run-path element, which means the
  current directory, was dropped instead of refused; the licence record
  understated the launcher, a static binary that includes libfuse, squashfuse
  and musl; the toolset pattern could read across a blank line; a doc comment
  had moved; the entry guard would throw if the script path were not a file.

#### Code Review #2 Revisions

All six notes are applied, the first three with tests seen failing first:
the run path is normalised before it is judged; an empty element is kept and
refused; the record names the launcher's static contents and says the archive
carries no licence files; the pattern reads only the indented lines below
`toolsets:`; the comment is back on `writeLicenses`; the guard treats an
unreadable script path as "not run as a script".

Repair check (macOS arm64, working directory `src/frontend`, worktree with
only this repair on top of `0ecb7dcac`): `pnpm desktop:test` passes with 47
files passed, 2 skipped; 785 tests passed, 16 skipped; `pnpm desktop:check`
and the desktop `prettier:check` pass.

Repair budget: two of two rounds used.

#### Code Review #3 Findings

Reviewed source `f1c296866`, baseline `0ecb7dcac`, high-risk tier, final
targeted recheck. No blocking finding; all six notes resolved. A path such as
`/usr/lib/../../tmp/x` is refused and the `$ORIGIN` rule is unchanged; an
empty run-path element is refused for compiled and other files alike; the
toolset pattern returns `1.0.3` and yields nothing when the key is absent,
nested, under another block or after a blank line; the entry guard runs
`main()` for a direct and a symlinked invocation and nothing on import.

Not blocking: a wholly empty run path is now refused where it was dropped
before, which fails closed and matches no known staged file; no test covers
an empty element on a compiled file or the missing-key error. The reviewer
could not inspect Linux binaries on its host, so whether any Electron or
wheel library carries a trailing colon stays for gate G1's audit to show.

Checks, rerun independently on an export of the commit (macOS arm64,
working directory `src/frontend`): `pnpm desktop:test` with 47 files passed,
2 skipped; 785 tests passed, 16 skipped; `pnpm desktop:check` passes;
`node scripts/runtime/package-development.mjs --platform linux --arch x64`
stops with the cross-build refusal.

Result: pass.

#### Code Review #3 Revisions

None needed. The two untested cases are left: both paths fail closed.

### Phase 6: Press to talk on X11

Review tier: high risk. Native code that listens to input from other
applications.

Requirements: R8. Acceptance: the logic behind A8. Depends on Phase 5 and on
PD10.

Steps, tests first:

1. **Key table and matcher.** `hook_linux_keys.h` maps the binding's key
   codes to X11 key codes and decides down and up transitions with
   modifiers. `tests/hook_linux_test.cc` covers it and compiles on any host.
   `test-global-input-hook.mjs` gains a Linux branch, and its macOS branch
   also builds and runs this portable test.
2. **Hook.** `hook_linux.cc` implements the interface with XInput 2 raw
   events. It emits only the matched binding's transitions and forwards no
   other input. It reports unsupported when no X display opens, when XInput
   is older than 2.1, or when the session is Wayland. `binding.gyp` gains the
   Linux source and libraries.
3. **Status.** `shortcuts-ipc.ts` reports why Press to talk is unavailable on
   a Wayland session, with a test. The audit's compiled-file list gains the
   hook's X11 libraries.

Checks, from `src/frontend`: `pnpm desktop:test`, `pnpm desktop:check`,
`pnpm desktop:build`, `pnpm prettier:check`, and
`pnpm desktop:test:native-input` for the matcher test.

Limits to record: the hook itself does not compile on macOS. Its first build
and run are G1 and G4.

Recovery: source-only.

Completion: the checks pass and the review finds no open blocker.

Starting source: `13f63b958` (Phase 5).

Results:

- `src/hook_linux_keys.h`: the key table (X key code is the evdev scan code
  plus 8), the button mapping, the modifier mask, the session check and
  `HoldMatcher`, which turns raw presses and releases into at most one down
  and one up. No X11 header.
- `src/hook_linux.cc`: its own thread and display connection; XInput 2.1 raw
  key or button events on the root window for all master devices; modifier
  state from `XkbGetState`, asked only when the bound key goes down; a pipe
  to stop the thread. A lost X connection or a stop releases a held binding.
  It installs an Xlib error handler that ignores protocol errors, because
  Xlib's default ends the process.
- `binding.gyp` builds it on Linux against `libX11` and `libXi`.
  `hook_unsupported.cc` now serves other systems only.
- `pressToTalkUnsupportedReason()` gives the renderer the Linux reason.
- `test-global-input-hook.mjs` builds and runs `tests/hook_linux_test.cc` on
  Linux x64, and on macOS beside the macOS test.

The audit's library list for the hook was already in Phase 5's lock.

Test order: the matcher test and the header were written together; the
TypeScript reason was written test first. `hook_linux.cc` itself has no test
in the repository: it needs an X server.

Check record (2026-11-24, macOS arm64 host, working directory
`src/frontend`, in the worktree with exactly this phase's changes on top of
`13f63b958`):

| Command | Result |
| --- | --- |
| `pnpm desktop:test` | Pass: 47 files passed, 2 skipped; 781 tests passed, 16 skipped |
| `pnpm desktop:check` | Pass |
| `pnpm desktop:build` | Pass |
| `pnpm prettier:check` | Pass |
| `pnpm desktop:test:native-input` | Pass: 1046 macOS matcher assertions, then 554 Linux matcher assertions |
| `python3 scripts/public-release/check_source.py` (repository root) | Pass |

Linux container run (2026-11-24, `node:24-bookworm`, aarch64, g++ 12.2,
Xvfb; not the reference system). A scratch driver, not in the repository,
compiled `hook_linux.cc` with `-Wall -Wextra -Werror`, started the real hook
and injected input with `xdotool`:

| Case | Downs, ups |
| --- | --- |
| Tap the bound key | 1, 1 |
| Another key | 0, 0 |
| Bound key with Shift held, binding without Shift | 0, 0 |
| Bound key held 1.5 seconds, through the server's auto-repeat | 1, 1 |
| Ctrl+key binding with Ctrl held | 1, 1 |
| Ctrl+key binding without Ctrl | 0, 0 |
| Ctrl+key binding, Ctrl released before the key | 1, 1 |
| Left mouse button binding | 1, 1 |
| Right button against a left-button binding | 0, 0 |
| Hook stopped while the key is held | 1, 1 |
| A key the table does not know | refused |

Not run: the full pre-push suite, by the owner's standing instruction; the
addon build through `node-gyp` on Linux; the hook inside Electron; a real
keyboard, i3 or another focused application. Those are G1 and G4.

#### Code Review #1 Findings

Reviewed source: commit `3ccb908f0` against `13f63b958`. High-risk tier: one
analysis reviewer and one checks reviewer.

Checks reviewer, on an export of the commit: `pnpm desktop:test` (47 files
passed, 2 skipped; 781 passed, 16 skipped), `pnpm desktop:check`,
`pnpm desktop:build` and `pnpm desktop:test:native-input` pass and match the
record. In Linux containers, on both arm64 and x64, `hook_linux.cc` compiled
with `-Wall -Wextra -Werror -Wpedantic`, `node-gyp rebuild` produced the
addon without warnings, the addon needs `libX11`, `libXi`, `libstdc++` and
`libc`, and loading it with no display reports unsupported without throwing.

Analysis reviewer, who built the addon with node-gyp and drove it in Node
under Xvfb:

- **P6-F1 (required).** When the X connection was lost, the hook thread
  called `XCloseDisplay` on the dead display. Xlib's fatal IO path then ran
  on that thread and ended the process: with a key held and the X server
  killed, the host aborted in 2 of 2 runs and JavaScript never got the
  release.
- **P6-F2 (optional).** The stop pipe was not close-on-exec, so a service
  started while the hook ran inherited both ends.
- **P6-F3 (optional).** A mouse binding for buttons 6 to 32 started without
  error and never fired.
- **P6-F4 (note).** The process-wide Xlib error handler the hook installed is
  redundant in Electron, where Chromium already installs one and GDK swaps it
  inside its error traps.

Confirmed sound: only raw key or raw button events are selected and only a
boolean leaves the native layer; start and stop run on the JavaScript thread
and 700 restarts left no descriptor behind; master devices deliver each event
once; the key table matches the kernel's codes and equals Windows' set; the
compile line resolves to C++20; no permission prompt path exists on Linux.

#### Code Review #1 Revisions

- **P6-F1: accepted.** The display gets its own IO-error exit handler
  (libX11 1.7 or later), which only notes the loss; the loop then stops,
  releases a held binding and does not close a dead display.
- **P6-F2: accepted.** `pipe2` with `O_CLOEXEC`.
- **P6-F3: accepted.** A mouse binding outside buttons 1 to 5 is refused at
  start with its own message, and the matcher test covers every button.
- **P6-F4: accepted.** The hook installs no Xlib error handler.

Repair check: on macOS, `pnpm desktop:test:native-input` passes with 1046
macOS and 589 Linux matcher assertions, inside the full run recorded under
Phase 5's repair. In the Linux container the repaired hook compiled with
`-Wall -Wextra -Werror -Wpedantic` and the driven test repeated its eleven
cases as before, then: button 6 refused; the X server killed while the key
was held gave one down and one up with the process alive; stopping
afterwards returned; a new start with no server was refused with a message.

Repair budget: one of two rounds used.

#### Code Review #2 Findings

Reviewed source `0ecb7dcac`, baseline `a60f968ab`, high-risk tier, recheck
after repair round 1. Checks rerun in a `node:24-bookworm` container
(aarch64, g++ 12.2, libX11 1.8.4) on an export: the hook compiles with
`-std=c++20 -Wall -Wextra -Werror -Wpedantic`; `node-gyp rebuild` succeeds
without warnings; the matcher test passes its 589 assertions there and on
macOS.

- **P6-F1: resolved for the reported case, with one blocking correction.**
  The X server killed while a binding was held gave one down and one up, the
  process alive, `stop()` returning at once and a restart refused with a
  message, 15 times of 15. But the per-display exit handler is not what
  achieves it: Xlib calls the process-wide IO error handler first, and both
  its default and GDK's exit from inside it. The idle case works because the
  loop sees the hang-up through `poll` and never closes the dead display.
  With the hook thread held inside `XkbGetState` while the server was
  killed, the process ended, 3 times of 3; with a returning process-wide
  handler preloaded, it survived. The comment in `hook_linux.cc` and this
  plan's revision record claimed more than that. Smallest fix: correct both
  and record the remaining window as accepted; a real fix needs xcb or a
  process-wide handler, which the reviewer would not add.
- **P6-F2: resolved.** A spawned child sees no pipe; 300 restarts leak no
  descriptor.
- **P6-F3: resolved.** Buttons 1 to 5 start; 6, 9 and 32 are refused with the
  Linux message; 0 and 33 fail argument validation, as on Windows.
- **P6-F4: resolved.** No `XSetErrorHandler` remains.

Result: one blocking finding remains.

#### Code Review #2 Revisions

- **P6-F1 correction: accepted.** The comment now says what the handler does
  and does not cover, and the limit is recorded in the Decision Log: a
  connection lost while the hook is inside an Xlib call ends the process
  through the host's IO error handler. The hook does not replace that
  handler, for the reason it installs no error handler (P6-F4): it is
  process-wide and belongs to Electron. Rewriting the hook on xcb, which
  reports a lost connection instead of exiting, is out of proportion to the
  case: the embedded services are stopped by the process guard however the
  app ends (Phase 2), and whether Electron itself outlives its X server was
  not tested. No behaviour changed in this round, so no test was added.

Repair check: the change is a comment. On macOS, working directory
`src/frontend`, `pnpm desktop:test:native-input` passes with 1046 macOS and
589 Linux matcher assertions; in the Linux container the hook compiles with
`-std=c++20 -Wall -Wextra -Werror -Wpedantic`.

Repair budget: two of two rounds used.

#### Code Review #3 Findings

Reviewed source `b44f183c3` (tree `81941d902cd7`), baseline `f1c296866`,
high-risk tier, final targeted recheck. No checks rerun: the commit changes
comment lines only in `hook_linux.cc`.

Accurate: the comment above `NoteConnectionLost` against libX11 1.8.4's
`_XIOError` order; the two other comments in `RunHook`; the sentence that
the process guard stops the services however the app ends, whose Linux-only
parts first run at gate G2; the Phase 6 review #2 record. No other
overstatement in the plan or the desktop sources.

- **Blocking: one sentence of the Decision Log entry.** "The binding is
  released and the app keeps running" claims more than was tested: the runs
  used a Node driver under a virtual X server, and upstream Electron
  registers its own exit for the loss of Chromium's X connection, so the app
  probably ends in that case too.

Result: one blocking finding remains, a sentence in this plan.

#### Code Review #3 Revisions

- **Accepted.** The entry now says the hook does not end the process, that
  whether the app keeps running was not tested, and that Electron handles
  the loss of its own connection separately.

The review bound is spent, so this correction has no independent recheck.
The owner accepted the corrected sentence on 2026-11-24 instead of asking
for one more recheck, and the phase is complete on that acceptance.

### Owner and hardware gates

Gates G1–G4 run on the reference system, and G5 on the hosts it names, each
at a recorded commit of this branch.
A failure is repaired on the branch, reviewed at the tier of the code it
touches, and the affected steps are run again. Receipts name the commit, the
distribution, kernel, session and desktop, and give each command with its
result. They carry no personal data, host names or home paths.

**G1, build (A1).** After Phases 1–5; Phase 6 if authorized.

1. Install the prerequisites and record the package names: the C toolchain,
   Git LFS, Node 24, pnpm, uv, a system `python3` (node-gyp needs one), the
   X11 and XInput headers, the GLib development headers (Phase 8), and FUSE. Build with a umask of 022: the packaging
   gate compares file modes with the stage's.
2. Fresh clone, `git lfs pull`,
   `python3 scripts/models/browser_speech.py acquire`, then from
   `src/frontend`: `pnpm install --frozen-lockfile`,
   `pnpm desktop:runtime:stage -- --platform linux --arch x64`,
   `pnpm desktop:runtime:audit -- --platform linux --arch x64`,
   `pnpm desktop:linux`.
3. Record the stage and audit reports, the measured minimum, the compiler
   and C library versions, the launcher toolset used, and the AppImage's
   name and size. From the audit report's `native_platforms`, list the system
   libraries PyInstaller copied into `backend/`, for the licence inventory.
4. Run `pnpm desktop:test` on the reference system, including the guard
   suite against the natively built guard.

**G2, run, data and processes (A2, A3, A4, A6, A7).**

1. With no development server running, start the AppImage on a fresh data
   directory and complete the fresh-profile journey, recording each step.
2. Quit and reopen. Delete and replace the AppImage. Open the data with a
   build from a later commit that adds a migration. If the branch has no
   later migration by then, the second build adds a throwaway no-op revision
   that is never committed, and the receipt says so.
3. `pnpm desktop:test:termination`, after G3 step 1 has shown a protected
   vault: the harness treats the consent page as a failure, so without a
   working secret store it stops at the vault stage. Also check review
   finding P2-F5: with
   the AppImage killed outright, start it again at once and record whether
   the second launch waits for the first launch's services. A lazily
   detached AppImage mount makes their images read differently from the
   record.
4. Confirm the renderers run sandboxed. Start the AppImage with
   `--no-sandbox`, and again with `ELECTRON_DISABLE_SANDBOX=1`, and record
   the message, the exit and that no service started.
5. On i3: PiP floating, workspaces and transparency with and without a
   compositor; Quick Chat from its shortcut; one-shot global shortcuts.

**G3, credentials (A5).**

1. `pnpm desktop:test:vault` with the secret store running; record the
   selected store and that the vault is protected.
2. Stop the secret store and run the consent checks of A5 on a fresh data
   directory. D-Bus activation can start a stopped keyring again; the
   receipt says how it was kept down. Start the store again and record the
   vault moving under it.
3. Open a protected vault with the store stopped and record the recovery.

**G4, features (A8, A12).** For each of R8–R10 that was implemented, and for
R14.

1. Press to talk held from another application, with a key and with a mouse
   button.
2. Click-through on PiP and Quick Chat, with close, drag and resize. Repeat
   the toolbar checks after switching workspace, and type in Quick Chat with
   the pointer moved off the input onto the pass-through area (i3 focuses
   the window under the pointer).
3. Launch at login: on, log out and in, moved file, off. Record whether the
   session's i3 configuration runs an autostart helper, and what the
   desktop's own autostart tool, if any, does to the entry file.
4. Menu entry: on, launch from the desktop's launcher, moved file and
   repoint, off.

**G5, macOS and Windows unchanged (A11).** Added after the integration
review (FI-F1) and taken up by the owner on 2026-11-24. The branch rewrites
code that only a Windows host or a real package exercises: service spawning
and ownership in `processes.ts`, the guard test fixture, and the macOS and
Windows branches of `package-development.mjs`. The Windows suites skip off
Windows, so macOS test runs cannot show those paths unchanged.

1. On the macOS development host: `pnpm desktop:mac:build` from
   `src/frontend`, recording that the stage, the audit and the package
   complete. No window is opened. It is run again at the final candidate
   only if runtime, packaging or shell code shared with macOS changes after
   the recorded run.
2. On the Windows 10 x64 host, at the final candidate after Windows 10
   support is on `main`: `pnpm desktop:test` with a staged Windows runtime,
   recording the passed and skipped counts, then `pnpm desktop:win` for the
   packaging script's Windows branch. Owner and hardware.

Step 1 receipt, 2026-11-24: commit `6a77da29f` (tree `a759c7359ca9`), clean
worktree after `git lfs pull`, macOS arm64, working directory
`src/frontend`, `pnpm desktop:mac:build` through `scripts/heavy-slot.py`.
Exit 0 in a little over three minutes with warm build caches: the stage
built the backend and completed; `runtime audit: OK`; the package step
ended with `Unsigned development app: release/mac/Animama.app; runtime
inventory: OK`. The app was not started, so this shows the macOS stage,
audit and packaging paths unchanged, not the running app.

Step 1 again, 2026-11-26, after the merge of `main` changed shared shell
code: commit `d3d27742d` (tree `dbb2aaa1908e`), same host, command and
conditions. Exit 0 in four minutes; `runtime audit: OK`; `Unsigned
development app: release/mac/Animama.app; runtime inventory: OK`. The app
was not started.

Step 1 a third time, 2026-11-28, after the second merge of `main`: commit
`9a2fd8fc1` (tree `55625aa6eb63`), same host, command and conditions. Exit 0
in three minutes; `runtime audit: OK`; `runtime inventory: OK`. The app was
not started.

Step 1 a fourth time, 2026-11-30, after the third merge of `main`: commit
`2a905656c` (tree `c063e64caef1`), same host, command and conditions. Exit 0
in three minutes; `runtime audit: OK`; `runtime inventory: OK`. The app was
not started.

Step 2 is open. Windows 10 support is on `main`, so it can run.

### Rehearsal on WSL2

2026-11-30. A rehearsal of G1's commands and of the run-time behaviour WSL
can show, on a Windows 11 machine's WSL2 distribution. It is the first stage,
audit, package and start of the app on Linux x64. It is not the reference
system, so it marks no gate and no acceptance criterion.

Source: commit `ad8fec26d` (tree `7c2f6e2d480e`), with `origin/main` at
`1abeb548d` already merged and nothing newer on `main`. A new, clean Git
worktree of an existing clone on the Linux filesystem (ext4), not a fresh
clone; umask 022; `git lfs pull` done. No source file was changed, so every
result below is of that commit.

Environment:

| Item | Value |
| --- | --- |
| Distribution | Ubuntu 24.04.4 LTS under WSL2 |
| Kernel | `6.18.58.1-microsoft-standard-WSL2`, x86_64 |
| C library | glibc 2.39 |
| Compiler and tools | gcc 13.3.0, binutils 2.42, GNU Make 4.3, perl 5.38.2 |
| Node, pnpm, uv | 24.15.0, 10.33.0, 0.12.21 |
| Git, Git LFS | 2.43.0, 3.4.1 |
| `python3` | 3.12.10 from a conda distribution first on the path; the system's is 3.12.3. Both are Linux builds |
| Session | WSLg: `WAYLAND_DISPLAY` and `DISPLAY` both set, `XDG_SESSION_TYPE` and `XDG_CURRENT_DESKTOP` empty. Electron itself ran on its X11 backend |
| Secret store | None: no Secret Service or KWallet name on the session bus |
| User namespaces | `unshare -Ur true` exits 0; the kernel has no AppArmor restriction on them |

Prerequisite packages: already present were `build-essential` 12.10ubuntu1
(gcc, g++, make), `binutils` 2.42-4ubuntu2.11, `pkg-config`, `git-lfs`,
`python3` 3.12.3, `fuse3` 3.14.0-5build1 (which provides `fusermount3` and
the `fusermount` link) and `libfuse2t64` 2.9.9-8.1build1. Installed for this
run: `libx11-dev` 2:1.8.7-1ubuntu0.1 and `libxi-dev` 2:1.8.1-1ubuntu0.1.
The PostgreSQL build needed nothing further: the lock configures it without
ICU, readline, zlib and GSSAPI, and the release tarball needs neither bison
nor flex.

Build, from `src/frontend` unless stated, each heavy command through
`scripts/heavy-slot.py`:

| Command | Result |
| --- | --- |
| `git fetch origin && git log --oneline HEAD..origin/main` | Empty; the pull request reported no conflict |
| `python3 scripts/models/browser_speech.py acquire` (repository root) | Pass: set acquired and verified |
| `pnpm install --frozen-lockfile` | Pass |
| `pnpm desktop:runtime:stage -- --platform linux --arch x64` | Pass in 3 min 12 s with cold Python and PostgreSQL caches: manifest of 4359 files, none missing or unexpected; `runtime audit: OK` |
| `pnpm desktop:runtime:audit -- --platform linux --arch x64` | Pass: `runtime audit: OK` |
| `pnpm desktop:linux` | Pass in 40 s: `Unsigned development AppImage: release/Animama-0.1.7-x86_64.AppImage; runtime inventory: OK` |
| `pnpm desktop:test` | Pass: 48 files passed, 2 skipped; 796 tests passed, 17 skipped |
| `pnpm desktop:test:native-input` | Pass: 589 Linux matcher assertions |
| `ANIMAMA_VAULT_HARNESS_EXPECT=unprotected pnpm desktop:test:vault` | Pass: selected store `gnome_libsecret`; new ciphertext and vault file both unprotected |

The 17 skipped tests all need macOS, Windows or a staged runtime for one of
them. The Linux-host-only cases ran and passed: the guard killed outright,
and the `glibc-999.0` minimum (P1-F2).

What the build produced:

- **Stage report.** Installed bytes: browser runtimes 326 579 118, Electron
  288 065 063, frozen backend 344 161 944, licences 9 604 852, package
  overhead 1 502 453, PostgreSQL 16 112 052, starter content 32 264 296, web
  JavaScript 25 460 751. Core installed 1 043 750 529 of the 1 610 612 736
  cap; core download 442 603 007 of 786 432 000. 603 licence records are
  pending review, as for any unreviewed build.
- **Audit report.** 185 ELF files (178 runtime, 1 app, 6 Electron). Every
  run path is `$ORIGIN`-relative and stays inside the stage; none is empty,
  so the empty-element rule met no real file. A fresh cluster reported
  pgvector 0.8.6, and the backup and restore check passed.
- **Minimum system.** `glibc-2.38` in the manifest, on a builder with glibc
  2.39. Nine files need 2.38: the six PostgreSQL programs, `libpq.so.5`,
  `vector.so` and the copied `libstdc++.so.6`. The guard needs 2.34, the
  input hook 2.14, and Electron's own files at most 2.25.
- **Compiler.** `native-build.json`: `gcc (Ubuntu 13.3.0-6ubuntu2~24.04.1)
  13.3.0`, `glibc 2.39`, system libraries only.
- **Launcher.** Toolset `1.0.3`, the static launcher (electron-builder
  fetched `appimage-tools-runtime-20251108`). It mounted through FUSE with
  the `fusermount` helper on every start; `--appimage-extract-and-run` was
  not needed. PD5's fallback was not exercised.
- **AppImage.** `Animama-0.1.7-x86_64.AppImage`, 422 155 943 bytes. Its
  desktop entry has `Exec=AppRun %U` and no sandbox switch. electron-builder
  warned that `desktopName` is unset, so a desktop may not associate the
  running window with an entry.
- **System libraries PyInstaller copied into `backend/`.** Three, each
  byte-identical to the builder's own file: `libstdc++.so.6` and
  `libgcc_s.so.1` (Ubuntu's `libstdc++6` and `libgcc-s1`
  14.2.0-4ubuntu2~24.04.1; GPL 3 with the GCC runtime library exception) and
  `libz.so.1` (`zlib1g` 1.3; zlib licence). The licence inventory names none
  of them. The other libraries in `backend/_internal` come from wheels,
  under hashed names, and `libpython3.12.so.1.0` from the build interpreter.
- **Licences of what the AppImage toolset bundles.** The AppImage holds
  exactly the six libraries the `appimage-toolset` record names (`libXss`,
  `libXtst`, `libappindicator3`, `libindicator3`, `libgconf-2`,
  `libnotify`), with no licence text for any of them. The launcher's own
  embedded notice lists type2-runtime, musl, libfuse, squashfuse, libzstd
  and zlib; the record omits the last two. The terms remain recorded by
  family and unverified per file.

Run time, on the AppImage above, with the owner watching the window. Data
root `~/.local/share/Animama`, which did not exist before and was created
by these runs (`XDG_DATA_HOME` unset).

| Check | Result |
| --- | --- |
| Start | Starts under WSLg through the FUSE mount |
| `--no-sandbox` | Refused: the message box "Animama cannot start without its sandbox" names the switch, the cause and the remedy; exit 1; `chromium_sandbox_disabled_refused` in the log; no service process seen. The launcher did not add the switch itself, because `unshare -Ur true` succeeds here |
| `ELECTRON_DISABLE_SANDBOX=1` | Refused the same way; exit 1; no service process |
| Renderer sandbox | The renderer ran in its own user and PID namespaces with a seccomp filter. The GPU and network-service processes showed no seccomp filter; recorded, not judged here |
| Consent page | Shown before any vault, database or process record existed. The owner confirmed its text: it names provider keys, any ChatGPT sign-in and the database password |
| Quit on the consent page | Exit 0; no vault, no database, no service process |
| Next start after Quit | Asked again |
| Continue | Clicked once: ready 18.6 s later. The vault begins `v10` with mode 600 in a folder of mode 700 |
| Next start after Continue | Not asked again |
| Storage notes | The owner confirmed the red note beside the key field in first run and in App Settings, and on the ChatGPT plan card |
| Version wording | The owner confirmed the rebuild line in About |
| Fresh-profile journey | Blocked at first by WSL graphics (below). With `--enable-unsafe-swiftshader` the owner confirmed: reopening on the last visited Anima with its Avatar, chat with both starter Animas, cancellation, Pocket TTS speaking, fullscreen, PiP and Quick Chat opening and closing |
| Quit from the app | Runtime stopped 1.4 s after the request, and 1.1 s on a later run; exit 0; process record emptied |
| `SIGTERM` to Electron | Everything gone in 1.1 s; exit 0 |
| Electron killed outright | The three guards and their services (PostgreSQL, the server, the cleanup worker) were gone 0.8 s later; none remained after 30 s; the AppImage mount was released. The next start reached ready on the same origin |
| Killed, then started again at once (P2-F5) | Ready 14.7 s after the kill, on the same origin, without `previous_runtime_running`. The first launch's services were already gone, so the lazily detached mount case did not arise |

Found, none of it repaired in this session:

- **WebGL is off under WSLg.** Electron 45 reports `webgl: disabled_off`
  there, and Chromium no longer falls back to software WebGL by itself. The
  Anima view has no fallback, so every Anima page and New Chat showed "The
  page could not load". This is the app's behaviour on any system without
  WebGL, not a packaging fault. The journey above used
  `--enable-unsafe-swiftshader`, a launch switch for this run only.
- **Press to talk on the Wayland session.** The app reported "Global Press
  to talk needs an X11 session on Linux. A Wayland session does not let an
  app listen for a held key." It appeared as an error each time the owner
  switched Anima, not once in the shortcut settings. Open; see the Decision
  Log entry of 2026-11-30.
- **The refusal creates the data root.** A refused start had already
  created Electron's profile folders and `runtime/logs/main.log`. No vault,
  database or process record is written.
- **A blank error line.** Each start logs one empty `[ERROR]` line while
  PostgreSQL starts: the first `pg_isready` poll fails, as expected, with
  nothing on standard error, and `runCommand` logs that empty text. Cosmetic,
  and in code every platform shares.

Not run:

- `pnpm desktop:test:termination`: it cannot pass the consent page, and this
  system has no secret store.
- The full pre-push suite, `pnpm check`, `pnpm desktop:check` and
  `pnpm prettier:check`: no source file changed.

Not applicable on WSL, left to the gates:

- Press to talk and click-through themselves. WSLg presents as Wayland, so
  both are off by design; only the message above was seen.
- i3, PiP floating, workspaces and transparency, global shortcuts from
  another application, Launch at login, and the application-menu entry in a
  launcher.
- How the Avatar looks and performs: graphics here were software-rendered.
- The secret-store paths: a protected vault, a store that appears later, and
  recovery when a store disappears. No keyring was installed.
- The AppArmor case, where the launcher adds `--no-sandbox` by itself.

What the reference-system gates still have to establish: all of G1 on
EndeavourOS, including its own measured minimum, which will differ from
`glibc-2.38`; whether the static launcher runs there; the journey with real
graphics; G2's data and upgrade checks and the termination harness; all of
G3; all of G4.

### Gate receipts: Arch Linux VM, 2026-12-01

Gates G1–G4 as the owner decided on 2026-12-01: in a virtual machine
standing in for the reference machine (Decision Log), with the owner's time
at the window reduced to a smoke check; everything else scripted. Not the
owner's EndeavourOS machine.

VM: the official Arch Linux cloud image (build 20261115) under QEMU 8.2 with
KVM inside the WSL2 host, 8 cores, 12 GB of memory, a 90 GB disk, a
`virtio-vga-gl` display shown through WSLg. Arch Linux, kernel
`7.3.4-arch1-2` running (7.3.6 installed during setup, not rebooted), glibc
2.44, gcc 16.2.1, binutils 2.47, Node 24.22.3 (`nodejs-lts-krypton`), pnpm
12.24.0 switching itself to the pinned 10.33.0, uv 0.13.10, Python 3.14.10,
Git LFS 3.8.1, GLib 2.90.2, libX11 1.8.14, libXi 1.8.4, FUSE 3.18.3 (and
2.9.9, removed for one check), NSS 3.134. Session: autologin on the console,
`startx` into i3 4.25.1 on X11 with `XDG_SESSION_TYPE=x11` and
`XDG_CURRENT_DESKTOP=i3` exported as a display manager would, GNOME Keyring
51.1 started and unlocked by the session's `.xinitrc`, and i3's default
configuration, which runs `dex --autostart`. Differences from the reference
that remain: a virtual GPU, `startx` in place of a display manager, the
keyring unlocked by the session rather than by PAM.

**G1, build (A1).** Fresh clone of the branch at `67d1f39e9`, umask 022,
the commands of step 2, then `pnpm desktop:test` and
`pnpm desktop:test:native-input`. Three attempts stopped on prerequisites
before the fourth passed, each now in the documented steps:

1. `git lfs pull` skipped the checkout ("Git LFS is not installed for this
   repository": Arch's `git-lfs` does not run `git lfs install`), so the
   stage failed later on a pointer file ("cannot identify image file").
2. The stage's `web-check` (`tsc -b` on the web app) ran out of JavaScript
   heap at about 2 GB: Node sizes its heap from memory, and the VM has 12 GB.
   Fixed for the gate with `NODE_OPTIONS=--max-old-space-size=4096`, which is
   documented for any machine under 16 GB.
3. The audit could not run the staged Electron: `libnspr4.so` missing on a
   minimal install. `nss` joins the prerequisites.

| Step | Result |
| --- | --- |
| Stage | Pass in 3 min 6 s: manifest 4359 files, none missing or unexpected |
| Audit | `runtime audit: OK`; 185 ELF files; minimum `glibc-2.44`, set by PostgreSQL's `postgres` alone |
| `pnpm desktop:linux` | `Animama-0.1.7-x86_64.AppImage`, 422 560 467 bytes; `runtime inventory: OK` |
| `pnpm desktop:test` | 48 files passed, 2 skipped; 818 tests passed, 17 skipped |
| `pnpm desktop:test:native-input` | 1060 matcher assertions; 197 fake-portal assertions |

`native-build.json`: `gcc (GCC) 16.2.1 20260810`, `glibc 2.44`. The
launcher toolset is `1.0.3`. PyInstaller copied the builder's
`libstdc++.so.6` and `libgcc_s.so.1` (Arch `libstdc++` and `libgcc`
16.2.1) and `libz.so.1` (`zlib` 1.4), assigned to the
`linux-host-libraries` record; the hook addon needs `libX11`, `libXi`, the
three GLib libraries, `libstdc++`, `libm`, `libgcc_s` and `libc`. With
`fuse2` removed, the AppImage mounted through `fusermount3` and reached
ready, so `fuse3` alone is enough. The packages installed for the build were
`base-devel git git-lfs nodejs-lts-krypton pnpm uv python glib2 libx11 libxi
fuse3 nss`, the README's list; the session added Xorg, i3, GNOME Keyring,
`dex`, `xdotool` and fonts.

G1 again at `ad499babf` (after the window-class fix below), with
`pnpm desktop:linux:build`: pass; `runtime audit: OK`, `runtime inventory: OK`, minimum `glibc-2.44`, AppImage 422 560 503 bytes, its entry `StartupWMClass=animama-desktop`.

**G2 (A2, A3, A4, A6, A7).**

- Step 1, the journey: reduced to the owner's smoke check. On a fresh
  profile with the keyring running, the AppImage started in the i3 session
  without a consent page and reached ready; the log shows no WebGL
  blocklist; it quit in 1.9 s. The owner did not report the first-run steps.
- Step 2 (A3): data in `~/.local/share/Animama`. The AppImage deleted and a
  copy started from another path under another name: ready on the same
  origin, the vault and state files unchanged. A second build from the same
  commit plus a throwaway no-op revision `gate_noop_20261201` (never
  committed) opened the data and reached ready on the same origin; the
  first build then refused that data with `migration_failed`, naming the
  unknown revision, started no service and kept the pre-migration snapshot.
- Step 3 (A4): `pnpm desktop:test:termination` passes with the keyring
  running: Electron force-killed at all seven stages and at ready twice,
  ready again on the same origin; two normal quits stopped the server in
  786 and 766 ms. P2-F5: killed and started again at once, twice, both ready
  on the same origin without `previous_runtime_running`; nothing left after
  quit.
- Step 4 (A6): with `--no-sandbox`, and with `ELECTRON_DISABLE_SANDBOX=1`,
  the log shows `chromium_sandbox_disabled_refused`, the message box
  appears, no service starts and the exit is 1. Renderers run in their own
  user and PID namespaces with a seccomp filter.
- Step 5 (A7), PiP, workspaces, transparency, Quick Chat and one-shot
  shortcuts on i3: not run, by the owner's reduction.

**G3, credentials (A5).** Steps 2 and 3 with the keyring kept down by masking
its user units and overriding its D-Bus activation file.

- Step 1: `ANIMAMA_VAULT_HARNESS_EXPECT=system pnpm desktop:test:vault`:
  store `gnome_libsecret`, new ciphertext and vault file `system`, OK.
- Step 2: the consent state before any vault or database; Quit (exit 0) left
  neither and the next start asked again; Continue reached ready with a
  `v10` vault of mode 600 and was not asked again; with the keyring back, the
  next launch rewrote the vault as `v11` on the same origin.
- Step 3: that protected vault with the keyring down stopped at
  `secure_storage_unavailable`, the vault unchanged and no service started.
- The consent page's buttons were pressed with `xdotool` (Tab order:
  Continue, then Quit); the owner did not see them.

**G4, features (A8, A12).**

- Step 1: the X11 hook built into the AppImage, loaded in Node in the i3
  session and driven with `xdotool` (XTEST): a key tap, a key held with
  Ctrl, and the mouse's back button each gave one down and one up; another
  key gave nothing. A real keyboard and Voice Mode were not used.
- Steps 2–4, click-through, Launch at login and the application-menu entry
  in a launcher: not run, by the owner's reduction.
- Found at G4: X11 gives the app's windows the class `animama-desktop` (the
  package name; only the Windows build renames it), while both the AppImage's
  entry and the app's menu entry said `StartupWMClass=Animama`, so a
  launcher could not link a running window to its entry, and electron-builder
  warned of it. Fixed in `b12fbf017` and `ad499babf`, tests first.

The community receipt from #976's reporter on the pull request (CachyOS,
Hyprland on Wayland, GNOME Keyring, at `5a9215b41`) passed stage, audit,
package, the vault and termination harnesses and the sandbox refusal there;
it is supporting evidence only (Decision Log).

### Other distributions: Ubuntu 24.04 and Fedora 45 VMs, 2026-12-01

Because Linux stays a build from source (Decision Log), the owner asked for
the documented steps to be followed on the most common distributions besides
Arch. Both in VMs on the same host, from official cloud images, each a fresh
clone of the branch with `NODE_OPTIONS=--max-old-space-size=4096`.

- **Ubuntu 24.04.5** (kernel 6.8, glibc 2.39, GNOME 46 on Wayland after
  installing `ubuntu-desktop-minimal`, AppArmor restricting user
  namespaces): the apt packages in the docs, Node 24.23 through nvm with
  Corepack, uv 0.13.10 from its installer. At `a6a1b3722`: stage, audit and
  package pass in 6.6 minutes, minimum `glibc-2.38`; `pnpm desktop:test` had
  one test time out at 5 s while two VMs were building ("pins pack URLs under
  the selected R2 release folder and rejects unsafe bases", in
  `tests/feature-packs.test.ts`), and its file passed 3 of 3 alone. Seen once
  under abnormal load, so not treated as flaky. Run in the GNOME session: as a first user would
  start it, the launcher added `--no-sandbox` and the app refused with its
  message, starting no service. With a six-line AppArmor profile for
  `/home/**/Animama*.AppImage` (`flags=(unconfined)`, `userns`), in the form
  of Ubuntu's own Chrome profile, it reached ready with both renderers in their
  own namespaces under a seccomp filter, from `~/Applications` and directly in
  the home folder, and the vault was `v11` under GNOME Keyring; a copy under
  another name was still refused. The profile is in the troubleshooting guide.
- **Fedora 45** (kernel 7.2, glibc 2.44, no desktop): `nodejs24` (the default
  `nodejs` is 22; `node` then reports 24.22.3), `pnpm` 10.33.0, `uv` 0.13.10,
  the `-devel` packages and `nss`.
  Two stops before it passed: Fedora's packaged uv sets `python-downloads =
  "manual"` in `/etc/uv/uv.toml`, so the stage could not fetch its pinned
  interpreter (fixed in `4975fff1f`: the stage sets `UV_PYTHON_DOWNLOADS`
  itself, uv's default elsewhere, test first); and the cloud image has no
  `bzip2` for PostgreSQL's source archive (now in the documented packages).
  At `4975fff1f`: stage, audit and package pass, minimum `glibc-2.44`;
  `pnpm desktop:test` 48 files passed, 2 skipped; 820 tests passed, 17
  skipped. Started on a bare X server: user namespaces are allowed, the
  consent page appeared without a secret store, Continue reached ready with a
  `v10` vault, both renderers sandboxed, quit with exit 0 and nothing left.

Neither run exercised the journey, windows or shortcuts; D11 stands.

#### Code Review Findings (late changes)

Reviewed source `c088484b8` against `fd74846da` (`4975fff1f` and
`c088484b8`), high risk for the code. Reran `tests/linux-target.test.mjs` (9
passed), the desktop type check, and a mutation (removing the setting fails
the test). Result: blocked.

- **LT-F1 (required).** The same Fedora configuration also sets
  `python-preference = "system"`, and uv falls back to a system interpreter
  before downloading in any case: with a system Python 3.12.13 on the path,
  the stage would freeze it in place of the downloaded build interpreter, and
  the licence inventory would misname it. Shown with uv and a copy of the
  Fedora settings.
- **LT-F2 (required).** `/home/*/**/Animama*.AppImage` needs a folder between
  the home folder and the file, so an AppImage directly in `~` did not match,
  as `apparmor_parser` showed.
- **LT-F3 (required).** The profile exempts any program saved under that name
  in a home folder, which the text did not say while calling the sysctl the
  weaker choice.
- **LT-F4 (required).** "Tested" for Ubuntu and Fedora overclaimed builds that
  were only started, and contradicted D11 and the README.
- Optional: Debian presented without a run; `curl` missing from the apt line;
  Fedora missing from the NSS row; "Chrome and other Electron apps"; that
  `unshare` from a shell still fails under the profile; the timed-out test
  unnamed; the Fedora Node version unrecorded.

#### Code Review Revisions (late changes)

All accepted. LT-F1: the stage also sets `UV_PYTHON_PREFERENCE=only-managed`,
test first. LT-F2: the pattern is `/home/**/Animama*.AppImage`; rechecked on
Ubuntu 24.04 from the home folder and from `~/Applications`, both sandboxed.
LT-F3 and LT-F4: reworded as proposed. The optional notes are applied. Repair
budget: one of two rounds used.

Recheck: pass, no new finding. The reviewer reran the test and its mutation
and showed with uv that the search is now managed installations only, while a
managed 3.12.13 in the stage's folder is still found. A fresh Fedora 45 build
at `a7388e22b`, with an empty build root, downloaded CPython 3.12.13 into the
stage's folder despite Fedora's uv settings, then staged, audited and packaged
(minimum `glibc-2.44`); `pnpm desktop:test` 48 files passed, 2 skipped; 820
passed, 17 skipped. A host restage of the same change was stopped when the
machine ran short of memory and was not repeated.

### Phase 7: documentation and decision record

Done 2026-12-01: README (Linux steps, the keys sentence), `AGENTS.md`,
`src/frontend/AGENTS.md`, `src/frontend/desktop/README.md`, the desktop
documents (platforms, runtime staging, installation, overview,
troubleshooting, PiP, Quick Chat, keyboard shortcuts),
`docs/backend/operations/desktop-runtime.md` (the ChatGPT key line), and
ADR 0042. The fresh-profile wording in the shell locales stays: it is right
when `XDG_DATA_HOME` is unset. The XDG rule repeated in `xdgFolder` and
`desktopDataRoot` stays in code. Checks: relative links and anchors in the
touched files resolve; `check_source.py` passes.

Review tier: light. Documentation and agent guides; the final integration
review covers it.

Requirements: R13. Acceptance: A10. After G1, because the README steps must
be the ones G1 followed.

- README: Linux steps under Self-host > Desktop, and the qualification of the
  encrypted-keys sentence.
- `docs/frontend/desktop`: `platforms.md` (Linux build, the gates table),
  `runtime-staging.md`, `installation.md`, `overview.md` (data root, process
  guard, credentials), `troubleshooting.md` (secret store, compositor,
  sandbox, FUSE, older systems), `picture-in-picture.md`, `quick-chat.md`
  and `keyboard-shortcuts.md` for whichever of R8–R10 were implemented.
- `AGENTS.md` and `src/frontend/AGENTS.md`: the supported targets and the
  Linux commands.
- A new ADR, numbered when written, recording the choices that are costly to
  reverse: source build only, the data root, guard ownership on Linux, the
  credential fallback and the sandbox refusal.
- Every statement about Wayland says it is untested (D11).

Checks: links resolve; `pnpm prettier:check` for any touched non-Markdown
file; `python3 scripts/public-release/check_source.py`.

### Phase 8: Press to talk on Wayland through the desktop portal

Status: authorized by the owner on 2026-11-30 with the open points below
as proposed (Decision Log).

Review tier: high risk. Native code, a new D-Bus client and a change to what
the shortcut status tells the renderer.

Requirements: R8 as the Decision Log entry of 2026-11-30 extends it, and the
repeated error found in the WSL2 rehearsal. Acceptance: A8 for the Wayland
path, by automated test and the reporter's check; nothing on Wayland is
claimed. Depends on Phase 6.

Steps, tests first:

1. **Status, and the repeated error.** Today an unsupported hook puts an
   English sentence into the status's `error`, and the renderer raises every
   `error` as a toast each time an Anima mounts. Give the shortcut status a
   Press to talk state of its own: listening, waiting for the desktop,
   needs permission, or unavailable with a reason code (`wayland_no_portal`,
   `wayland_mouse_binding`, `unsupported_system`), plus the trigger the
   desktop reports. `error` keeps real failures only. Tests in
   `tests/shortcuts-ipc.test.ts` for each state, and a web test that an
   unavailable state raises no toast and shows its reason in the shortcut
   recorder's note. Strings in five locales.
2. **Trigger names.** In `hook_linux_keys.h`, map the binding's key codes
   and modifiers to a portal trigger string, refusing a key the table does
   not know. Covered by `tests/hook_linux_test.cc`, which compiles on any
   host.
3. **Portal client.** `src/hook_linux_portal.cc`: its own thread, main
   context and D-Bus connection; an optional host Registry registration; the
   `CreateSession` and `BindShortcuts` request and response sequence with a
   timeout; `Activated` and `Deactivated` for its one shortcut ID;
   `ShortcutsChanged`; and a stop that closes the session and releases a
   held binding. It reports unsupported when the portal or the interface is
   absent, and refuses a mouse binding. `hook_linux.cc` chooses X11 or the
   portal from the same session rule as today.
4. **Fake portal test.** `tests/hook_linux_portal_test.cc` starts a private
   `dbus-daemon`, serves a fake portal on it and drives the real client: a
   bind that succeeds and reports its trigger; press and release; a second
   press without a release; a denied bind; a portal without the interface; a
   portal that never answers; the session closed by the portal; stop while
   held. `test-global-input-hook.mjs` builds and runs it on Linux and skips
   it, with a logged reason, where `dbus-daemon` is missing.
5. **Build and audit.** `binding.gyp` gains the source and GIO through
   `pkg-config`; the Linux lock's library list gains `libgio-2.0.so.0`,
   `libgobject-2.0.so.0` and `libglib-2.0.so.0`, which Electron already
   needs. The stage and audit are run again and their reports compared with
   the rehearsal's.
6. **Shell.** The addon's callback carries the binding state to
   `shortcuts-ipc.ts`; the shortcut settings show the desktop's trigger and
   say where to change it.

Checks, from `src/frontend`: `pnpm desktop:test`, `pnpm desktop:check`,
`pnpm desktop:build`, `pnpm check`, `pnpm prettier:check`,
`pnpm desktop:test:native-input`, the touched web tests, and on a Linux x64
host the stage, audit and package.

Limits to record: no real portal is exercised by any check in this plan
except the reporter's. KDE and GNOME behaviour is untested and the
documentation says so.

Recovery: source-only. The portal keeps a binding only for a live session.

Completion: the checks pass, the review finds no open blocker, the X11 path
is shown unchanged by its existing tests, and the reporter's check is either
recorded or listed as outstanding.

Open points for the owner:

- **OP1, build prerequisite.** GLib development headers join the
  prerequisites (`libglib2.0-dev` on Ubuntu; part of `glib2` on Arch).
- **OP2, application ID.** Proposed: register `com.animama.desktop`, the
  name the R14 entry already uses, when the Registry exists, and carry on
  unregistered when it refuses. Hyprland's behaviour with either is recorded
  at the reporter's check.
- **OP3, changing the key.** Proposed: the app shows the trigger the desktop
  reports and points to the desktop's own settings. Recording a new key in
  the app sends a new preference, which a desktop may ignore.
- **OP4, the reporter.** A comment on #976 saying the work has moved into
  this pull request and asking for the Hyprland check, posted or approved by
  the owner.
- **OP5, the spec.** Proposed: the Decision Log entry extends R8, as the
  2026-11-28 entry did for R5, and the published issue is left as it is.

Starting source: `45faddbdd`, on the WSL2 host of the rehearsal (Ubuntu
24.04, x86_64, gcc 13.3.0, glibc 2.39, GLib 2.80).

Results so far:

- **Status.** The shortcut status carries `pressToTalk`: a state (inactive,
  listening, pending, unavailable), a reason code and the desktop's trigger.
  An unsupported hook no longer writes an English sentence into `error`, so
  nothing is raised when an Anima opens; `pressToTalkUnsupportedReason` is
  gone. This also applies on macOS and Windows, where the hook is always
  supported and the case is not reached.
- **Settings.** `PressToTalkStatusNote` under the Press to talk recorder
  words each reason, the wait and the desktop's trigger, in five locales.
  `useDesktopShortcutPermission` supplies the state.
- **Hook wrapper.** `start` takes an optional state listener and returns
  whether it began a new registration. The manager keeps the desktop's
  answer while the registration is retained, refuses a mouse binding on
  Wayland before the hook is asked, and stops the hook when a shortcut is
  recorded after an unavailable answer, so that recording asks again.
- **Key names.** `hook_linux_keys.h` has one table for both backends (X key
  code and xkbcommon name), `PortalTrigger` and `SessionIsWayland`.
- **Portal client.** `hook_linux_portal.cc`, with its own thread, main
  context and private D-Bus connection: Registry registration (errors
  ignored), a version read to detect the interface, `CreateSession`,
  `BindShortcuts`, the three signals, session close on stop. A stop cancels
  a call in progress and returns without waiting for the portal.
  `hook_linux.cc` chooses the backend; a Wayland session now counts as
  supported, and its portal's absence is reported as a state.
- **Addon.** On Linux the JavaScript callback also receives two strings for
  a state event. The additions to the shared `addon.cc` are inside
  `#ifdef __linux__`; it compiles with and without that macro.
- **Lock.** The three GLib libraries join the Linux lock's allowed list.
- The shortcut's description in a desktop's dialog is English only.

Changed from the steps: the portal test fails, with the tool named, where
`dbus-daemon` or the GLib development files are missing, as the native test
script does for an unsupported host, where step 4 said to skip.

Test order: the trigger names, the status states, the hook wrapper, the
settings note and the lock's list were written test first and seen failing.
The portal client was written before its fake-portal test. That test was
then checked by breaking the client four ways (a late answer accepted, a
repeated press passed on, no release on stop, another session's signal
accepted); each failed the test, and twelve runs in a row passed.

Check record (2026-11-30, the WSL2 host, working directory `src/frontend`
unless stated; staged, uncommitted work, index tree `6cc714d43db2`):

| Command | Result |
| --- | --- |
| `pnpm desktop:test` | Pass: 48 files passed, 2 skipped; 811 tests passed, 17 skipped |
| `pnpm check` | Pass |
| `pnpm prettier:check` | Pass |
| `pnpm exec vitest run src/ui/settings src/hooks src/ui/sidebar` (from `web`) | Pass: 52 files, 455 tests |
| `python3 scripts/public-release/check_source.py` (repository root) | Pass |
| Matcher test, compiled as `pnpm desktop:test:native-input` compiles it | Pass: 1060 assertions |
| Fake-portal test, compiled by hand against GLib headers unpacked from the distribution's package | Pass: 68 assertions |
| `hook_linux.cc`, `hook_linux_portal.cc` and `addon.cc` (with and without `__linux__`), `-fsyntax-only -Wall -Wextra -Werror` | Pass |

After the GLib development package was installed (`libglib2.0-dev`
2.80.0-6ubuntu3.10), at commit `235fdfcc9` (tree `fe8186d0acb7`), same host
and working directory:

| Command | Result |
| --- | --- |
| `pnpm desktop:test:native-input` | Pass: 1060 matcher assertions, 68 fake-portal assertions |
| `pnpm desktop:build` | Pass; the addon needs `libX11`, `libXi`, the three GLib libraries, `libstdc++` and `libc`, with no run path |
| The built addon loaded in Node 24 | On this Wayland session without a portal: started, then `unavailable`, `no_portal`. A mouse binding refused. With `XDG_SESSION_TYPE=x11`: started and stopped. With no session variables: unsupported |
| `pnpm desktop:linux:build` (stage, audit, package) | Pass in 5 minutes: `runtime audit: OK`; `runtime inventory: OK`; manifest 4359 files; minimum `glibc-2.38`; AppImage 422 172 205 bytes |
| The AppImage, with the owner at the window (software WebGL) | Switching Anima raises no error; Settings shows the `wayland_no_portal` note under Press to talk; quit with exit 0 |

Against the rehearsal's audit report: the same 185 ELF files and the same
minimum. The one difference is the addon's needed libraries, which gain the
three GLib ones; the hook still needs glibc 2.14.

Not run: the full pre-push suite, by the owner's standing instruction; any
real desktop portal; `pnpm web:lint` (the analysis reviewer ran ESLint on
the six touched web files, which passed).

#### Code Review #1 Findings

Reviewed source: commit `235fdfcc9` against `45faddbdd`. High-risk tier: one
analysis reviewer and one checks reviewer.

Checks reviewer, on exports of the commit: `pnpm desktop:test` (48 files
passed, 2 skipped; 811 passed, 17 skipped), `pnpm check`,
`pnpm desktop:build`, `pnpm desktop:test:native-input` and the web tests (52
files, 455 tests) pass and match the record, as does `check_source.py`. The
fake-portal test passed 74 times of 74, including 32 concurrent runs and 10
on one contended processor, and left no bus daemon behind on success,
failure or kill. A direct `node-gyp` build showed no compiler warning. With
`__linux__` undefined, the preprocessed `addon.cc` is byte-identical to the
baseline's, so the macOS and Windows translation units are unchanged. Not
reproduced: a clang or MSVC compile, including the macOS run of the changed
matcher test.

- **P8-C1 (required, record only).** The check record still listed the
  native build, the native test script and the stage as not run.
- **P8-C2 (optional).** A failing assertion in the fake-portal test aborted
  instead of exiting 1: `exit` ran static destructors over the client's
  joinable thread.
- **P8-C3 (optional).** Most of the test's time was four expired one-second
  `Session.Close` waits, and no case showed a stop being prompt with a live
  session.
- **P8-C4 (optional, not in this change).** `pnpm desktop:build` hides
  `node-gyp`'s compiler output when it succeeds.

Analysis reviewer, who drove the client against its own fake portals, under
the address and undefined-behaviour sanitizers:

- **P8-F1 (required).** A bind the desktop answers with success and no
  shortcut, which the portal's documentation allows, was reported as bound.
  A shortcut the desktop binds later was ignored, because the
  `ShortcutsChanged` handler required an existing binding; KDE's backend
  registers a dismissed shortcut without a key for exactly that.
- **P8-F2 (required).** Nothing watched the portal service's name. With the
  key held and the portal gone from the bus, no release came for 800 ms and
  none would until the hook stopped: an open microphone, and a binding
  Settings still showed as live.
- **P8-F3 (required).** Every stop after a connection had opened leaked the
  main context, its descriptor and the connection: 400 cycles took open
  descriptors from 58 to 458. Closing queues the connection's last notice on
  a context that was never run again.
- **P8-F4 (optional).** Signal payloads were unpacked without a type check;
  a malformed `Activated` crashed the process. Only the portal's owner can
  send one.
- **P8-F5 (optional).** A failed answer had no retry short of another key
  or a restart; a refused session counted as a failure, which raises an
  error on every Anima; a D-Bus error reply was reported as "did not
  answer"; and after a rejected bind a late response could still bind.
- **P8-F6 (optional).** A stop could block Electron's main thread for a
  second waiting on `Session.Close`, against the header's own comment.
- **P8-F7 (optional).** `boundTo` treated the desktop's text as a key name,
  but GNOME sends a phrase ("Press …").
- **P8-F8 (optional).** The test used a fake portal after its scope ended:
  the client's `Close` was dispatched during the next case.
- **P8-F9 (optional).** Five further mutations of the client passed the
  test: no cancel on stop, the session deadline left running after a bind,
  no connection-closed handler, another session's `ShortcutsChanged`
  accepted, any string accepted as a session handle. Untested also: a
  refusing Registry, and the settings modal's wiring of the note.
- **P8-F10 (optional).** The frontend agent guide and a comment still said
  native code emits only down and up. The shortcut's description in a
  desktop's dialog is English only, recorded as a result and not as a
  decision against C10.

Confirmed sound: the shared `addon.cc` and `binding.gyp` for macOS and
Windows; the protocol against the portal's interface definitions; the
trigger strings against the shortcuts specification; a stop during a hung
call; ownership of state events through the thread-safe function, including
at teardown; that only down, up, a state code, a fixed message or the
desktop's capped text leaves native code; the manager's state rules and
their agreement with the native session rule; the web note and the four
translations.

Could not verify: any real portal, and how each desktop treats an empty or
unmatched application ID; how this session sits beside Electron's own
portal session under the same ID.

Result: blocked on P8-F1, P8-F2 and P8-F3.

#### Code Review #1 Revisions

- **P8-F1: accepted.** A successful answer without the shortcut reports
  `not_bound` and leaves the session open; `ShortcutsChanged` for the
  session then binds it, or rebinds it, whether or not a binding existed.
- **P8-F2: accepted.** The client watches the portal's name on its own
  connection. When it leaves the bus the hold is released, the session is
  forgotten and `not_bound` is reported, so recording the shortcut asks the
  new portal.
- **P8-F3: accepted.** On stop the client unsubscribes, closes, and runs its
  context until nothing is queued.
- **P8-F4: accepted.** Each payload's type is checked before it is read.
- **P8-F5: accepted.** The manager remembers a failed answer and stops the
  hook when a shortcut is recorded after it, as after an unavailable one. A
  refused session is `not_bound`. A failed call carries the portal's own
  message, capped at 200 characters; "did not answer" is kept for a timeout.
  A rejected call drops its response subscription.
- **P8-F6 and P8-C3: accepted.** `Session.Close` is sent without waiting
  for a reply and flushed; the header says what the code does.
- **P8-F7: accepted.** "…holds the Press to talk key and describes it as:
  {{trigger}}." in five locales.
- **P8-F8 and P8-C2: accepted.** The fake answers what is queued for it
  before it goes out of scope, and a failed assertion leaves with `_Exit`.
- **P8-F9: accepted, except the modal.** New fake-portal cases cover each
  named mutation, the Registry that refuses, and the three required
  findings. The settings modal's wiring has no test: the modal has no
  harness, and the owner saw the note in the running app.
- **P8-F10: accepted for the guide and the comment.** The English-only
  description is raised for the owner: a localized one would have the shell
  pass text into the native binding.
- **P8-C1: accepted.** The record above.
- **P8-C4: not changed.** It predates this work.
- Left as it is: recording any shortcut, not only Press to talk, asks the
  desktop again after an unavailable or failed answer.

Each repair's case was added first and seen failing against the reviewed
client, starting with the live-session stop at 1001 ms. Against the repaired
client the test passes its 171 assertions, 15 times of 15, and under the
address and undefined-behaviour sanitizers. Thirteen mutations, one per
repair and per gap named in P8-F9, each fail it.

Repair check (WSL2 host, working directory `src/frontend`, staged work,
index tree `b6e678e55da6`):

| Command | Result |
| --- | --- |
| `pnpm desktop:test:native-input` | Pass: 1060 and 171 assertions |
| `pnpm desktop:test` | Pass: 48 files passed, 2 skipped; 812 tests passed, 17 skipped |
| `pnpm desktop:build` | Pass |
| `pnpm check` | Pass |
| `pnpm prettier:check` | Pass |
| `pnpm exec vitest run src/ui/settings src/hooks src/ui/sidebar` (from `web`) | Pass: 52 files, 455 tests |
| `python3 scripts/public-release/check_source.py` (repository root) | Pass |
| The built addon loaded in Node 24 | As before the repair |
| `pnpm desktop:linux:build` | Pass in 3 min 30 s: `runtime audit: OK`; `runtime inventory: OK`; 185 ELF files; minimum `glibc-2.38`; the addon's needed libraries unchanged; AppImage 422 172 342 bytes |

Repair budget: one of two rounds used.

#### Code Review #2 Findings

Targeted recheck of repair commit `d01aec3ea` against `235fdfcc9`, by the
analysis reviewer, with its own experiments under the address and
undefined-behaviour sanitizers. Result: pass, no blocking regression.

- P8-F1 to P8-F10: resolved, with P8-F9's recorded exception for the
  settings modal. An empty or missing shortcut list gives `not_bound` and a
  later `ShortcutsChanged` binds; a portal that leaves while the key is held
  gives the release and `not_bound` within a millisecond; 400 cycles in each
  of four states, and 600 start and stop races, leave open descriptors at 8;
  a stop takes at most a millisecond in all thirteen states measured,
  including three hung calls and a frozen bus daemon, and the portal still
  receives `Close` wherever a session existed.
- The name watch did not misfire in 150 starts. Teardown ran no callback
  against freed or closed state, also under a flood of signals.
- `ShortcutsChanged` naming the shortcut while the person is still answering
  reports `bound`; the reviewer judges that right, since the desktop named
  the shortcut for that session. No wrong unbind was found.
- Of 19 mutations of the repaired client, 17 fail the unmodified test; the
  two that pass are near-neutral (a duplicate `not_bound`, and a session
  string kept after the portal vanished).
- Reran: the native tests (1060 and 171 assertions), the fake-portal test
  20 of 20 in sequence and 34 of 34 concurrently, the two desktop test files
  (27 tests), the note's web test, the desktop type check and `i18n:check`.
- **P8-F11 (optional).** A D-Bus error reply with an empty message was
  reported as nothing, because the repair made an empty failure text mean
  "stopped". Settings would stay on "Waiting for your desktop". No known
  portal sends one.
- **P8-F12 (optional, no action).** A bus that shuts down in order announces
  the portal's departure before closing, so both `not_bound` and `failed`
  are reported, the hold released first. A comment said otherwise.

Could not verify: any real portal; whether GDBus can queue a notice after
the context has been drained (no descriptor leaked in about 2900 cycles).

#### Code Review #2 Revisions

- **P8-F11: accepted.** A failed call with no message reports "The desktop
  portal refused the request."; an empty failure text still means a stop
  and nothing else. A fake-portal case, seen failing first.
- **P8-F12: accepted for the comment,** which now states both orders.
- **Owner, 2026-11-30:** the shortcut's description in a desktop's dialog
  stays English only (P8-F10).

Repair check (WSL2 host, working directory `src/frontend`, staged work,
index tree `3a0fd52cd2b7`; only `hook_linux_portal.cc` and its test changed
since `d01aec3ea`):

| Command | Result |
| --- | --- |
| `pnpm desktop:test:native-input` | Pass: 1060 and 176 assertions |
| The fake-portal test alone | Pass 10 times of 10, and under the address and undefined-behaviour sanitizers |
| `pnpm desktop:build` | Pass |
| The built addon loaded in Node 24 | As before |
| `pnpm desktop:linux:build` | Pass: `runtime audit: OK`; `runtime inventory: OK`; 185 ELF files; minimum `glibc-2.38`; AppImage 422 172 298 bytes |

Not rerun: `pnpm desktop:test`, `pnpm check`, `pnpm prettier:check` and the
web tests, since no file they cover changed.

Repair budget: two of two rounds used.

#### Code Review #3 Findings

Final targeted recheck of commit `df5ff535c` against `d01aec3ea`, whose
source diff is `hook_linux_portal.cc` and its test. Result: pass, no new
finding.

- P8-F11 resolved for both calls: a `CreateSession` or `BindShortcuts`
  error with an empty message reports "The desktop portal refused the
  request."; errors that carry text are unchanged. A stop during a hung
  `Register`, `CreateSession` or `BindShortcuts` call still reports nothing
  and takes at most a millisecond; a call that never returns still reports
  "did not answer". The new case fails with the fix removed, and reporting
  on a cancelled call fails an existing case.
- P8-F12 resolved as dispositioned: the comment states both orders.
- No regression in 26 of the reviewer's earlier experiments under the
  sanitizers; 400 cycles and 600 races leave descriptors at 8.
- Reran: the native tests (1060 and 176 assertions), the fake-portal test 12
  of 12 in sequence and 16 of 16 concurrently, and three clean runs under
  the address, undefined-behaviour and leak sanitizers.

Could not verify: any real desktop portal, as in both earlier rounds.

#### Code Review #3 Revisions

None needed.

Phase 8 is complete on the checks and review above. Outstanding, and not
establishable on any machine in this plan:

- The check on a real desktop portal by #976's reporter (Hyprland): whether
  the shortcut registers and under which application ID, press and release,
  and what Settings shows. KDE and GNOME remain untested.
- Gate G5 step 1 is due again: this phase changed shell code that macOS
  shares (`shortcuts-ipc.ts`, the hook wrapper, the settings note). The
  macOS run of the changed matcher test is part of it.
- The settings modal's wiring of the note has no test; the owner saw the
  note in the running app on WSL2.

### After the gates' first evidence: two follow-up changes

Both come after their phases' review bounds, from new evidence, and were
reviewed as their own scope at the high-risk tier.

- **The reporter's real portal check (#976).** On Hyprland 0.57.2 with
  `xdg-desktop-portal-hyprland`, at `235fdfcc9`, the shortcut registered as
  `com.animama.desktop:press-to-talk` once the application-menu entry
  existed, a `global` bind held and released Voice Mode's microphone, and
  Settings showed the "your desktop holds the key" note (the portal sends an
  empty trigger description). Before the entry existed, the portal refused
  the app's ID, the request timed out, an error toast appeared, and turning
  the entry on did not retry until a restart. `9427d5a06`: after a refused
  registration, a failed request reports `unregistered`, which Settings
  words as "turn on Show in application menu" without an error, and changing
  the menu entry asks the desktop again.
- **Licence records (owner, 2026-12-01).** `3fc74d36f`: a
  `linux-host-libraries` record for the build machine's `libstdc++`,
  `libgcc_s` and `libz` copies in the frozen backend, and libzstd and zlib
  added to the launcher's record.

#### Code Review Findings (follow-up changes)

Reviewed source `9427d5a06` against `082f2bf89`, analysis and checks in one
reviewer. Result: pass. Reran `pnpm desktop:test` (48 files passed, 2
skipped; 816 passed, 17 skipped), the native tests (1060 and 197
assertions; the fake-portal test 12 of 12 and clean under the sanitizers),
`pnpm check`, `pnpm desktop:build`, the web tests (52 files, 455 tests) and
`check_source.py`. Optional:

- **PG-F1.** A `was_bound` guard in the client could never be true where it
  was read.
- **PG-F2.** The host-library match failed open: another host library
  PyInstaller copied would have fallen silently into the Python group.
- **PG-F3.** Nothing tested that `setMenuEntry` retries Press to talk or
  that the preload passes every reason through.

#### Code Review Revisions (follow-up changes)

All three accepted (`42e23bd8b`, `debb7e8f1`): the guard removed; on Linux
the licence step stops on a top-level library in the frozen backend that is
neither a wheel's nor CPython's nor a known host copy; the reasons list is
exported and the preload's copy tested against it, and a source test pins
the retry in `setMenuEntry`.

Recheck #2: pass, no new finding. Each repair's mutation fails a test; on
the WSL2 stage's 4348 files the new rule flags nothing, and a real stage
assigns the three libraries to the new record. Reran the desktop suite (818
passed, 17 skipped, at the merge), the native tests, `pnpm check` and
`check_source.py`.

The merge of `origin/main` at `93aae4ba4` (#977, #939) is `67d1f39e9` (tree
`d00ffcdbf`), with no conflicts and nothing resolved by hand; the reviewer
confirmed its tree equals an automatic merge. Checks at that tree (WSL2,
`src/frontend`): `pnpm desktop:test` 48 files passed, 2 skipped; 818
passed, 17 skipped; `pnpm check`, `pnpm prettier:check`; web tests for
settings, hooks, sidebar and setup, 56 files, 471 tests;
`pnpm desktop:test:native-input` 1060 and 197; `check_source.py`;
`pnpm desktop:linux:build` passes with `runtime audit: OK` and the new
records in the inventory.

## Final integration review

After the authorized phases and gates: one independent review of combined
acceptance, the folded Phase 7, and the interaction between the guard, the
vault stage and the startup page. It reuses passing phase evidence and runs
no checks of its own. Then, with the owner's go-ahead, the full pre-push
suite once on the final candidate: root `make check-test`, and from
`src/frontend` `pnpm verify`, `pnpm web:test:browser` and
`pnpm prettier:check`, each through `scripts/heavy-slot.py`. Results go in
the pull request.

Before any push or `gh pr create`, check `gh workflow list --all`: the hosted
Validation workflow stays disabled unless the owner enables it. The owner
enabled it on 2026-11-25, so from the merge of `main` on, a push to this
pull request starts a hosted run.

### Integration Review #1 Findings (Phases 1–6)

Reviewed source `b44f183c3` (tree `81941d902cd7`), baseline `b7c69ecca`,
phase-subset mode: Phase 7 and the gates are outside it. Code and history
were read; no checks were run. Reused evidence: `pnpm desktop:test` and
`pnpm desktop:check` at `f1c296866`, from which the reviewed source differs
by one comment and this plan, and `pnpm desktop:test:native-input` at the
reviewed tree.

- **FI-F1 (blocking, plan only).** A11 had no evidence path for Windows and
  none for a real macOS package: the Windows suites skip off Windows, every
  record is from macOS or a Linux container, and G1–G4 are Linux only. The
  reviewer's reading found no difference in the rewritten paths. It does
  not block the pre-push run or G1–G4.

Cross-phase traces, all holding: the startup order (store switch before
ready, sandbox refusal first at ready, C library check before the vault
gate, process ownership created only after the vault opens); at the consent
page or with the store gone nothing is spawned and no vault, process record
or state file exists, and Continue re-enters the serialized start once; the
guard path agrees across the manifest, stage, audit and harness; no path
starts the app unsandboxed without the refusal, and no app-written entry can
carry a switch; updates are sealed ended with one gate in the shell; the
shell and the hook decide Wayland identically. Phase 4's repairs pass. No
macOS or Windows regression found by reading. All 24 added files have
licence review entries; no personal data, home paths or attribution lines.

Not blocking:

- The termination harness cannot pass the consent page, so G2 step 3
  depends on G3 step 1.
- D-Bus activation may restart a stopped keyring during G3 step 2.
- The comment in `useDesktopMenuEntry.ts` said a move while running is seen
  on focus; the shell compares with the path captured at launch.
- A second click on Continue is rejected with `consent_not_requested`, and
  the page shows a failed action until the next status.
- `startup.freshProfile.linux` names `~/.local/share/Animama` although the
  root follows `XDG_DATA_HOME`; `xdgFolder` repeats the rule in `paths.ts`.
- `pressToTalkUnsupportedReason` blames Wayland for every unsupported Linux
  session.
- Phase 6's check table and several repair checks record no tree.

Missing for the pre-push run, as planned: the full web tests, lint, build
and browser tests, `make check-test`, and `prettier:check` and
`check_source.py` at the head.

Result: blocked on FI-F1; Phases 1–6 are fit for the pre-push run and the
gates.

### Integration Review #1 Revisions

- **FI-F1: accepted.** Gate G5 is added as a proposal for the owner, with
  the alternative of accepting the reading; A11's row below names it.
- **Gate notes: accepted.** G2 step 3 and G3 step 2 now carry them.
- **Menu-entry comment: accepted** and corrected.
- **Second click on Continue: deferred to G3,** where the page is first
  seen in a window; the fix is to ignore a repeat while the first is
  running.
- **Fresh-profile wording and the duplicated XDG rule: deferred to Phase
  7,** which reviews the Linux wording against the documentation. The
  default path is right unless `XDG_DATA_HOME` is set.
- **Press to talk reason: deferred to G4.** A Linux session that is neither
  X11 nor Wayland has no display for the app at all.
- **Trees in check records: accepted going forward;** the affected records
  name their commit in the surrounding text.

Repair check (macOS arm64, working directory `src/frontend`, tree
`82f3d31096a2`): `pnpm desktop:test` passes with 47 files passed, 2 skipped;
785 tests passed, 16 skipped; `pnpm desktop:check` and `pnpm prettier:check`
pass; `python3 scripts/public-release/check_source.py` passes from the
repository root.

### Integration Review #2 Findings

Reviewed source `b9f34c84a` (tree `82f3d31096a2`), baseline `b44f183c3`,
targeted recheck of the revisions above; no checks run. The record of the
first review is faithful, the corrected comment matches the code, and G5
step 2 un-skips the Windows suites the finding cited.

- **FI-F1: resolved pending the owner's agreement to G5,** once one command
  is corrected: step 1 named the pack-only `pnpm desktop:mac`, which refuses
  to run without a current stage and audit. `pnpm desktop:mac:build` stages,
  audits and packs, and opens no window.
- Not blocking: step 2 did not pack on Windows; the gates' opening line no
  longer fitted G5.

Result: no code finding; one plan wording correction.

### Integration Review #2 Revisions

All three accepted: step 1 names `pnpm desktop:mac:build`, step 2 adds
`pnpm desktop:win`, and the gates' opening line covers G5. These are plan
wording only, verified against the package scripts by reading them.

### Merge of `main`, 2026-11-26

`origin/main` at `be048d5b3` (79 commits, with Windows 10 support) merged as
`d3d27742d` (tree `dbb2aaa1908e`). Conflicts in `licenses/source-review.json`
and seven shell files (`ipc.ts`, `runtime-preload.cts`, `supervisor.ts`,
`main.ts`, `preload.cts`, `shared/desktop-runtime.ts`, `vite-env.d.ts`), all
resolved by keeping both sides: `main`'s application-menu commands and
ChatGPT plan store key beside this plan's menu entry and vault gate. The
supervisor opens the vault through the Linux gate and then asks for the key.

Three adaptations in `tests/runtime-supervisor.test.ts`: `main`'s test edits
a saved vault through the fixture's `v11` prefix; the same test fails vault
writes only (see Surprises & Discoveries); the macOS and Windows protection
test expects the second vault write that the new key adds.

Checks at the merge's tree (macOS arm64, working directory `src/frontend`
unless stated):

| Command | Result |
| --- | --- |
| `pnpm desktop:test` | Pass: 48 files passed, 2 skipped; 793 tests passed, 16 skipped |
| `pnpm desktop:check` | Pass |
| `pnpm check` | Pass |
| `pnpm prettier:check` | Pass |
| `pnpm exec vitest run src/ui/settings src/hooks src/ui/sidebar` (from `web`) | Pass: 45 files, 401 tests |
| `python3 scripts/public-release/check_source.py` (repository root) | Pass |
| `pnpm desktop:mac:build` | Pass; see gate G5 |
| `pnpm desktop:test` in a `node:24-bookworm` container (aarch64, not the reference system) | Pass: 48 files passed, 2 skipped; 780 tests passed, 29 skipped |

Hosted Validation run 45885445459 on the pull request deferred every
product step because the pull request is a draft; it is no evidence. The
full pre-push suite has not been run.

#### Second merge, 2026-11-28

`origin/main` at `a9834ae96` (84 commits, through the macOS and Windows
0.1.7 release merges) merged as `9a2fd8fc1` (tree `55625aa6eb63`) without
conflicts. Under `src/frontend/desktop` and `src/frontend/shared` it changed
only three release records (`release-policy.json`, `size-approvals.json`,
`size-exceptions.json`). Checks at that tree (macOS arm64, working directory
`src/frontend`): `pnpm desktop:test` passes with 48 files passed, 2 skipped;
793 tests passed, 16 skipped; `pnpm desktop:check`, `pnpm check` and
`pnpm prettier:check` pass; from `web`,
`pnpm exec vitest run src/ui/settings src/hooks src/ui/sidebar` passes with
49 files and 435 tests; `python3 scripts/public-release/check_source.py`
passes; `pnpm desktop:mac:build` passes (gate G5). Not rerun: the Linux
container suite, since no desktop source changed, and the full pre-push
suite. No separate review: nothing was resolved by hand.

#### Third merge, 2026-11-30

`origin/main` at `1abeb548d` (27 commits) merged as `2a905656c` (tree
`c063e64caef1`). Two conflicts, both resolved by keeping both sides:
`licenses/source-review.json` (the entries for `main`'s shortcut-permission
hook beside the switch-setting hook) and the hook imports in
`ApplicationSettingsModal.tsx`. `main`'s Press to talk permission work
merged without conflict into `shortcuts-ipc.ts`; it acts on macOS only.

Checks at the merge's tree (macOS arm64, working directory `src/frontend`
unless stated):

| Command | Result |
| --- | --- |
| `pnpm desktop:test` | Pass: 48 files passed, 2 skipped; 796 tests passed, 16 skipped |
| `pnpm desktop:check` | Pass |
| `pnpm check` | Pass |
| `pnpm prettier:check` | Pass |
| `pnpm exec vitest run src/ui/settings src/hooks src/ui/sidebar src/ui/generate src/app/local-runtime/setup` (from `web`) | Pass: 78 files, 760 tests |
| `python3 scripts/public-release/check_source.py` (repository root) | Pass |
| `pnpm desktop:mac:build` | Pass; see gate G5 |
| `pnpm desktop:test` in a `node:24-bookworm` container (aarch64, not the reference system), at `a6aef5a66` | Pass: 48 files passed, 2 skipped; 784 tests passed, 29 skipped |

Not run: the full pre-push suite, browser tests, anything on Linux x64.

##### Merge Review #2 Findings

Reviewed source `2a905656c`, both parents and the merge base, high-risk
tier. No blocking finding. In every file both sides touched, the merge
equals each parent's change; the licence file has each of the three hook
entries once and no duplicate. No macOS permission prompt, note or button
can show on Linux: they all hang on `requiresPermission`, which is false on
X11 (granted) and on Wayland (unsupported), and the new settings channel
acts on macOS only. The merged catalogs carry both sides' keys.

Checks rerun independently on an export: the desktop suite with 48 files
passed, 2 skipped; 796 tests passed, 16 skipped; and the sidebar,
shortcut-permission, voice-shortcut and menu-entry web tests (10 files, 56
tests passed).

Not blocking: the shortcuts IPC test's hook mock lacked
`pressToTalkUnsupportedReason`, so the unsupported path threw inside the
mock and no test saw the reason (this predates the merge); two desktop
documents still describe Linux as before this work; on Wayland the reason
reaches the person only as a toast, and `main`'s new note slot in the
shortcut recorder could carry it.

Result: pass.

##### Merge Review #2 Revisions

- **Mock and missing test: accepted.** `a6aef5a66` completes the mock and
  adds a case that fails without it; `pnpm desktop:test` then passes with
  797 tests. A test-only change, verified by that run.
- **Documents: Phase 7.**
- **Reason in the recorder's note slot: deferred to G4,** which is where
  the Wayland wording is first seen.

#### Merge Review #1 Findings

Of the first merge. Reviewed source `d3d27742d`, both parents and the previous merge base,
high-risk tier. No blocking finding. Every line either side added to the
conflicted files is in the merge; the only replaced lines are the three test
adaptations, which are sound. `protect()` keeps the ChatGPT plan key when a
vault moves under a secret store, and the key is written only after the gate
or consent has passed. Stopping in recovery when the encryptor fails
altogether is consistent with R5. Linux offers no Check for Updates, because
no updater exists there, and keeps Import Anima.

Not blocking:

- The ChatGPT plan card shows no unprotected-storage note. Without a secret
  store its session is protected by file permissions only. R5 names
  provider-key entry, so this is the owner's decision; the existing note
  component could be reused.
- `docs/backend/operations/desktop-runtime.md` says FastAPI starts without
  the key when the vault cannot create one; on Linux a failing encryptor
  stops in recovery first.
- `main` made `pyjwt[crypto]` and `cryptography` direct backend dependencies
  and raised others, and no Linux stage or audit has run on the merged tree.

Checks rerun independently on an export of the commit (macOS arm64, working
directory `src/frontend`): `pnpm desktop:test` with 48 files passed, 2
skipped; 793 tests passed, 16 skipped; `pnpm desktop:check` passes.

Result: pass.

#### Merge Review #1 Revisions

No change to the merge. The ChatGPT plan note is raised for the owner; the
document line goes to Phase 7; the Linux gates run on the merged tree or
later, as the handoff says.

## Validation and acceptance

| Criterion | Established by | Status at the final candidate |
| --- | --- | --- |
| A1 | G1 | Established in the VM: fresh clone, measured `glibc-2.44`, `fuse3`, stage and audit reports summarised in the gate receipts |
| A2 | G2 step 1 | Partly, by the owner's reduction: started and quit only in the VM; most of the journey was seen in the WSL2 rehearsal, which cannot mark it |
| A3 | Phase 1 tests for the path rule; G2 step 2 | Established |
| A4 | Phase 2 tests for the guard logic; G2 step 3 | Established |
| A5 | Phase 3 tests for the transitions; G3 | Established for storage and its transitions; the consent page and the notes were seen by the owner only in the rehearsal |
| A6 | Phase 3 tests for the refusal; G2 step 4 | Established; the AppArmor case (C4) is untested |
| A7 | G2 step 5 | Not established: not run, by the owner's reduction |
| A8 | Feasibility notes and PD10; Phases 4, 6 and 8; G4 | Partly: decisions and tests; on X11 the hook under injected input only; on Wayland a fake portal and one community check of an earlier build; click-through and Launch at login not run on the gate |
| A9 | Phases 1 and 4 | Established |
| A10 | Phase 7 | Established after the final integration review's repairs |
| A11 | Every phase's `pnpm desktop:test`; G5 | Partly: the suites pass on macOS (to Phase 6) and Linux; G5 step 1 is due again after Phase 8, and step 2 (Windows) is open |
| A12 | Phase 4 tests; G4 step 4 | Not established on the gate: unit tests only, by the owner's reduction |

A criterion with a gate is open until that gate's receipt exists, whatever
the tests say. Suites that need a staged macOS or Windows runtime are skipped
where that runtime is absent; each check record gives the skipped count, and
no Windows behavior is claimed from the macOS host.

## Final integration review, 2026-12-01

### Integration Review #2 Findings (whole plan)

Reviewed source `d4fdcef1d` (tree `7aff15a70`), baseline `93aae4ba4`, with
Phase 7 folded in (light tier) and a targeted high-risk review of the window
class (`b12fbf017`, `ad499babf`). Reran, for the targeted item only:
`pnpm exec vitest run tests/linux-platform.test.mjs
tests/linux-desktop-entry.test.ts` (45 passed) and the desktop type check.

- **FI2-F1 (required).** The window-class test's pattern backtracked
  catastrophically when the value no longer matched: with the class
  regressed, the test hung for minutes instead of failing.
- **FI2-F2 (required).** The documents claimed more testing than the reduced
  gates did: the not-exercised list missed the journey, fullscreen,
  shortcuts and Press to talk inside the app; the sessions table read as
  tested on X11; troubleshooting's Linux section implied its window advice was
  tested.
- **FI2-F3 (required).** Two Wayland statements did not say what was and
  was not tested: the README, and the "confirmed on Hyprland" sentences,
  which predate four later changes to the portal client.
- **FI2-F4 (required).** The pull request body and this table were stale.
- **FI2-F5 (optional).** The pinned class rests on package.json having
  neither `desktopName` nor `productName`, which nothing enforced, and
  electron-builder's warning was not explained.
- **FI2-F6 (optional).** Integration Review #1's "second click on Continue"
  note had no disposition: G3 pressed the buttons by script.
- **FI2-F7 to FI2-F9 (optional).** Troubleshooting stated the C library
  requirement as the builder's version rather than the recorded minimum;
  the README's heap setting lacked `export`; this plan's header, the ADR's
  date and one ADR path were stale.

Confirmed: the startup order with Phase 8 (the hook starts only after ready,
from shortcut registration or the menu-entry retry); every code claim in the
documents and every symbol in ADR 0042; earlier deferrals resolved; the
merge of `main`; privacy; ADR conventions. The targeted change is correct and
touches no macOS or Windows path.

Result: blocked on FI2-F1 to FI2-F4.

### Integration Review #2 Revisions

- **FI2-F1: accepted.** `[ \t].*` in place of `[ \t]+.*`; with the class
  regressed the test now fails in 4 ms.
- **FI2-F2: accepted.** platforms.md lists everything not exercised in the
  VM; the sessions table is introduced as expected behaviour, with only the
  X11 hook exercised; troubleshooting points to that list.
- **FI2-F3: accepted.** The README says Wayland is untested apart from one
  community check; the shortcut guide, the sessions table and ADR 0042 say the
  check was of the client's first build and that later changes are tested
  only against the fake portal and by source tests.
- **FI2-F4: accepted.** The acceptance table records each criterion's
  status, and the pull request body was rewritten after the recheck below.
- **FI2-F5: accepted.** A test requires package.json to have neither field;
  platforms.md says the warning is expected.
- **FI2-F6: accepted as a known limit.** A second click on Continue during
  the first is rejected and the page shows a failed action until the next
  status; it does not change the vault or the consent. No change.
- **FI2-F7 to FI2-F9: accepted** as listed.
- Later, outside this candidate: setting `desktopName` to
  `com.animama.desktop` would align the window's app ID with the menu entry
  and the portal registration; it changes behaviour on Wayland and is
  raised for the owner.

Repair budget: one of two rounds used.

### Integration Review #3 Findings

Targeted recheck of `56499adb3` and `fd74846da` against `d4fdcef1d`. Result:
pass. FI2-F1 to FI2-F8 resolved: in an export, the window-class test passes
(24 tests), and four mutations (the class changed, the line removed,
`desktopName` or `productName` added) each fail it in about a second. FI2-F9
partly: the G1 receipt did not give the package list behind the README's
`pacman` line. FI2-F10 (optional): a sentence order in platforms.md, "There
the app was only started" understated the VM checks, this plan's Progress
entry, and a test reading package.json twice; and the C library row linked
twice to the same section.

### Integration Review #3 Revisions

All applied as wording or a one-line test change, verified by rerunning the
test and the link check: the receipt now names the package list; the
platforms paragraph and sentence are fixed; Progress is updated; the test
reads package.json once; the duplicate link is gone.

### Pre-push run

On `d4fdcef1d` (tree `7aff15a70`), WSL2 host, each through
`scripts/heavy-slot.py`; the repairs after it touch one test file and
documents, so only the desktop suite and its format check were rerun.

| Command | Result |
| --- | --- |
| `make check-test` (repository root) | Typed-content audit, `ruff format --check`, `ruff check` and `mypy` pass; pytest: 6659 passed, 29 skipped, 1 failed |
| `pnpm verify` (`src/frontend`) | Pass: web tests 745 files passed, 1 skipped; 7129 tests passed, 2 skipped; lint, types and build pass |
| `pnpm web:test:browser` | Pass: 143 of 143 |
| `pnpm prettier:check` | Pass |
| `pnpm desktop:test` at `fd74846da` | Pass: 48 files passed, 2 skipped; 819 tests passed, 17 skipped |

The failure: `tests/test_model_benchmark_judge.py::test_sigterm_stops_judging_and_kills_the_running_calls`
(`assert all(_stopped(...))`). It failed 12 of 12 times idle and 8 of 8 under
load in this worktree, whose backend and tests equal `origin/main`, and 3 of
3 on the primary checkout at `1abeb548d`. Not flaky and not this change's;
its check probably treats a killed stub that has not yet been reaped as still
running on this host. Raised for the owner. The first `make check-test`
attempt stopped at `mypy` because the worktree's environment was synced
without the project's extras; synced as the Makefile does, it passed.

## Idempotence and recovery

- Phases 1–6 change source only and revert with their commits.
- A stage removes and rebuilds only `.desktop-runtime/linux-x64`. The build
  root holds caches that are safe to delete.
- The app's data directory is never touched by a build. Gate checks use
  fresh data directories, and the receipts say which.
- The autostart entry, the menu entry and its icon are single files that the
  app removes through its own settings and that are safe to delete by hand.
  Consent to unprotected storage leaves no file of its own.
- Nothing is published, signed or uploaded by any step in this plan.

## Outcomes & Retrospective

Not yet delivered.
