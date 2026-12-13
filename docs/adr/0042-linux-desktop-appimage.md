# 0042: The Linux desktop app is a self-contained AppImage

- Status: accepted (owner, 2026-11-24; amended by the owner on 2026-11-30)
- Recorded: 2026-12-01
- Retrospective: no
- Original decision date: 2026-11-24 (owner decisions D1–D13 on
  [issue #920](https://github.com/raymond-van/animama/issues/920), and PD1–PD10
  agreed with the plan); 2026-11-30 (Press to talk on Wayland,
  [issue #976](https://github.com/raymond-van/animama/issues/976)); 2026-12-01
  (Linux stays a build from source, with no published download)
- Decision basis: owner decisions recorded in the
  [Linux packaging plan](../plans/linux-desktop-packaging/linux-desktop-packaging-execplan.md#decision-log)

## Context

On Linux, Animama ran only as a web server, optionally with the Electron shell
pointed at it. A self-contained Linux x64 app needed choices that are costly to
reverse once people have data in it or rely on its behaviour: the package
format and how it reaches people, where the data lives, how services are kept
from outliving the app, how keys are protected, what happens where Chromium's
sandbox is blocked, and how a held key is observed.

Linux differs from macOS and Windows on each:

- Electron chooses the Linux secret store from the desktop's name. On a desktop
  it does not recognise, such as i3, Sway or Hyprland, it encrypts with a key
  built into every Chromium, even while a Secret Service is running, and still
  reports encryption as available.
- electron-builder's AppImage launcher adds `--no-sandbox` by itself when
  `unshare -Ur true` fails, as it does where AppArmor restricts unprivileged
  user namespaces (Ubuntu 23.10 and later), and its default desktop entry
  carries the switch too.
- A Linux binary needs a C library at least as new as the one it was built
  against.
- On Wayland an app has no listen-only access to input in other applications.

The services' lifetime also differs by platform. On macOS they are started
directly and nothing stops them when Electron is killed; the next launch finds
the recorded process alive and stops with `previous_runtime_running`. Windows
runs them under a guard ([ADR 0013](0013-native-windows-desktop-packaging.md)).
That record's statement that Windows lacks "macOS's parent-death handling"
describes a mechanism the macOS code does not have.

## Decision

1. **Package.** Linux x64 is one AppImage, made with electron-builder's static
   launcher (toolset 1.0.3), which needs a `fusermount` helper and no FUSE 2
   library. The runtime is staged and audited like the other targets. The
   stage measures the highest glibc version its binaries need and records it
   as the manifest's `minimum_os` (`glibc-X.Y`); an older system shows the
   unsupported-platform message. A Linux build has no update feed, and About
   says to pull the source and rebuild. Linux on arm64 and cross-builds are
   refused.
2. **Delivery.** Linux is delivered as a build from source only: no published
   download, signing or update feed. A download was considered on 2026-11-30
   and set aside on 2026-12-01: it would need a build on an older C library,
   an answer for Ubuntu's AppArmor restriction, release tooling, a
   redistribution review of the Linux inventory and acceptance on real
   hardware, which the owner does not have.
3. **Data root.** `$XDG_DATA_HOME/Animama`, or `~/.local/share/Animama` when
   that variable is unset or not absolute, holds all of the owner's data and
   Electron's own profile, outside the AppImage. A profile an earlier
   development run left under `~/.config/Animama` is not moved.
4. **Process ownership.** Every owned process runs under the first-party guard
   `runtime/bin/animama-process-guard`, with the Windows guard's contract: the
   service's PID on the first output line, standard input as the lifeline,
   `SIGINT` when the lifeline closes, and the service's process group killed 15
   seconds later. The kernel kills the service if the guard is killed. A
   recorded PID blocks the next launch only while `/proc/<pid>/exe` names the
   recorded image.
5. **Credentials.** Before Electron is ready the app asks for the Secret Service
   (`--password-store=gnome-libsecret`), except on KDE, where Electron's own
   KWallet choice stands, and when the person passed the switch. The app reads
   protection from the vault's ciphertext (`v11` under a secret store) and
   never from Electron's availability report. With no secret store, the
   startup page asks once per data directory, before any vault or database
   exists, whether to save keys without system protection, with Continue and
   Quit; the unprotected vault is the record of the answer, and every place a
   key or a ChatGPT sign-in is entered says so. A secret store that appears
   later protects the vault on the next launch. A vault protected by a secret
   store that is missing shows recovery and is never opened another way.
6. **Sandbox.** A packaged Linux app started with any switch that turns all or
   part of Chromium's sandbox off (`--no-sandbox`, `--disable-gpu-sandbox`,
   `--disable-seccomp-filter-sandbox`, `--single-process`, `--in-process-gpu`,
   or `ELECTRON_DISABLE_SANDBOX`) shows a message that names the cause and the
   remedy, then exits before any service starts. Neither the AppImage's own
   desktop entry nor an entry the app writes carries a switch.
7. **Press to talk.** On X11 the input hook listens to XInput 2 raw key and
   button events on the root window. On Wayland it binds one shortcut through
   the desktop portal's `org.freedesktop.portal.GlobalShortcuts`, registered
   under the app ID `com.animama.desktop`: keys only, the desktop decides the
   key, and Settings shows the trigger the desktop reports. The shortcut's
   description in a desktop's own dialog is English only.

## Rationale and consequences

- **AppImage.** One file runs across distributions such as Arch and Ubuntu
  (D2); `.deb`, `.rpm`, Flatpak and Snap packages are not built. The static
  launcher spares people the FUSE 2 library; electron-builder labels its
  toolset beta, and the legacy launcher remains the fallback. Without FUSE the
  file still runs with `--appimage-extract-and-run`, which unpacks it on every
  start.
- **Source build.** A build runs only on systems whose glibc is at least the
  builder's, so a source build is for the builder's own system or a newer one.
  Building on an older base to widen that range is not documented (D7, D10).
  A download, if ever reconsidered, would carry the floor of the machine it is
  built on, and its licence inventory must name what the build copies from
  that machine, such as the C++ runtime PyInstaller bundles.
- **Data root.** The XDG data folder is the place for a database and content,
  not the configuration folder Electron defaults to (D9). Moving it later would
  need a migration of existing data.
- **Guard.** The same lifeline contract lets one guarded launch path, handshake
  and process record serve Windows and Linux. The rejected alternative, a
  wrapper that only arms a parent-death signal and runs the service, is smaller
  but nothing would escalate when a service ignores the signal. Unlike a
  Windows job, a killed guard does not reach the service's own children;
  PostgreSQL's children exit when the postmaster dies.
- **Credentials.** D8 trades protection for reach: desktops without a secret
  store are common among the intended users, and the database password lives
  in the vault, so refusing to start, as macOS and Windows do, would shut them
  out. Without a secret store, saved keys, the ChatGPT plan session key and the
  database password are protected only by file permissions, and any program
  running under the same account can read them. The `v10`/`v11` prefix is
  Chromium's format, not a documented API, so every Electron upgrade must
  recheck it. A vault keyed by KWallet must not be opened with another store's
  key, which is why KDE keeps Electron's choice.
- **Sandbox.** The app refuses rather than warns (D12), so it does not run on
  a system that blocks unprivileged user namespaces until the person adds an
  AppArmor profile or lifts the restriction. Chromium's setuid sandbox cannot
  take over inside an AppImage, whose FUSE mount ignores setuid bits; that is
  inferred from the kernel's FUSE documentation, not stated by Electron.
  Unpackaged development keeps its explicit
  `ANIMAMA_DESKTOP_DISABLE_CHROMIUM_SANDBOX` switch.
- **Press to talk.** XInput 2 raw events reach a listening client whichever
  application has focus and cannot be suppressed; only the matched binding's
  down and up leave native code. Electron's `globalShortcut` reports a press
  but not its release, so it cannot serve a held key. The portal offers press
  and release, but only where the desktop provides it (KDE Plasma 5.27 and
  later, GNOME 48 and later, Hyprland), for keys only, and the desktop may bind
  another key than the one recorded. The portal knows an unsandboxed app by an
  ID that must match an installed desktop entry, so a desktop may refuse the
  app until its application-menu entry is installed. The portal client was
  tested against a fake portal; a community tester confirmed its first build
  on Hyprland, and its later changes, KDE Plasma and GNOME are untested. Wayland is not a claimed session
  (D11).

## Evidence

- [Platform builds](../frontend/desktop/platforms.md#linux-appimage): the build
  commands, prerequisites and testing status.
- [Desktop overview](../frontend/desktop/overview.md): the data root, the Linux
  guard and credential storage as implemented.
- `src/frontend/desktop/electron-builder.yml`: the launcher toolset and
  `executableArgs: []`.
- `src/frontend/desktop/src/main-process/runtime/paths.ts`: `desktopDataRoot`.
- `src/frontend/desktop/native/process-guard/process_guard_linux.c` and
  `src/frontend/desktop/src/main-process/runtime/processes.ts` (`guardedPlatform`, `linuxImages`).
- `src/frontend/desktop/src/main-process/runtime/vault.ts`:
  `linuxPasswordStore`, `currentProtection` and `linuxVaultGate`.
- `src/frontend/desktop/src/main-process/security/sandbox-guard.ts`: the
  refused switches.
- `src/frontend/desktop/src/main-process/runtime/manifest.ts`: `validMinimumOs`,
  `meetsCLibrary` and `runningCLibrary`.
- `src/frontend/desktop/native/global-input-hook/src/hook_linux.cc` and
  `hook_linux_portal.cc`: the X11 and portal backends.
- The [Linux packaging plan](../plans/linux-desktop-packaging/linux-desktop-packaging-execplan.md):
  feasibility notes, the decisions and their alternatives, and the build and
  run records.
