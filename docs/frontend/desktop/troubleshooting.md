# Desktop troubleshooting and recovery

These instructions describe the embedded runtime on macOS, Windows and Linux.
Signed release and clean-machine acceptance are still pending; see
[Installation](installation.md) for the current platform status. They do not
reset a Compose development stack. [Linux](#linux) and
[Building from source](#building-from-source) cover what only a Linux AppImage
or a source build meets.

Below, `<data>` is Animama's data folder: `~/Library/Application Support/Animama`
on macOS, `%LOCALAPPDATA%\Animama` on Windows, and `$XDG_DATA_HOME/Animama` on
Linux (`~/.local/share/Animama` by default).

## First response to a startup error

Record the displayed error code and what happened immediately before it. Use
**Open Logs**, fix the cause, then use **Retry** if offered. Retry repeats startup
without resetting ownership or erasing data. **Open Backups** appears when a
migration snapshot is relevant. **Quit** stops Animama's owned services.

Logs are under `<data>/runtime/logs`; `main.log`
records desktop startup, and the same directory holds child-service logs.
At 10 MiB, older lines move to `main.log.1` (newest) through `main.log.3`.
`backend_start_failed` is a category, not the cause: inspect the relevant recent
backend log before deciding on a repair.

| Error or symptom                                                                                    | Safe next action                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway_port_in_use`                                                                               | Close the known application using the saved port, then Retry. Do not change `runtime/state.json` merely to get another origin.                                                |
| `administrator_launch_unsupported`                                                                  | Windows only. Quit and open Animama normally, not with Run as administrator; PostgreSQL refuses an elevated token. Data is unchanged.                                        |
| `previous_runtime_running`, `owned_services_stop_failed`                                            | Quit the previous Animama instance. On Windows and Linux, a crashed launch's services stop within 15 seconds, so wait briefly and Retry; a recorded process ID that the system has since given to another program is recognized and ignored. Restart the computer if necessary. Never kill processes by name or use a stale PID file as authority. |
| `unsupported_runtime_platform`                                                                      | This build does not run on this system: it needs macOS 15 or later on Apple silicon, Windows 10 version 1903 or later on x64, or Linux x64 with at least the C library version the build recorded as its minimum. On Linux, build again on this system ([older systems](#a-build-from-a-newer-system)). Data is unchanged. |
| `unprotected_storage_consent_required`                                                              | Linux only: not an error but a question, shown when no secret store is running. See [Secret store](#secret-store). |
| `data_path_too_long`                                                                                | Windows only. `%LOCALAPPDATA%\Animama` is longer than 70 characters (a profile folder name over about 39 characters), leaving too little room under Windows' 260-character path limit, which PostgreSQL and Python still use. Use a Windows account with a shorter profile folder. Data is unchanged. |
| `runtime_manifest_invalid`, `runtime_file_invalid`                                                  | Reinstall a complete compatible Animama build, preserving data. Never edit hashes or signature checks.                                                                        |
| `packaged_runtime_override_rejected`                                                                | Launch normally without development web-URL, runtime/data or sandbox override variables. Do not use them to bypass packaged isolation.                                        |
| `secure_storage_unavailable`                                                                        | macOS: unlock the login keychain, then quit and reopen Animama and allow its "Animama Safe Storage" access when asked; a refused Keychain request lasts until the app restarts, so the page offers no Retry. Windows: sign in with your own Windows account, not a temporary profile, and Retry; the protection is tied to that account. Linux: the secret store that protects the keys is locked or not running; unlock or start it, then quit and reopen Animama ([Secret store](#secret-store)). There is no plaintext fallback for a protected vault. |
| `vault_unreadable`, `vault_missing_for_database`                                                    | Preserve both database and vault. Restore a matching backup with support: on macOS with its login keychain, on Windows with `%LOCALAPPDATA%\Animama\Local State`, which holds the vault's protected key, in the same Windows account, on Linux with the secret store that protected it. Simply re-entering provider keys does not restore the database password. |
| `legacy_profile_conflict`, `legacy_profile_invalid`                                                 | Preserve both old `Anima` and new `Animama` trees. Do not merge them; ask for a reviewed recovery procedure.                                                                  |
| `unsupported_postgresql_major`, `postgres_ownership_mismatch`                                       | Stop. The app owns a specific PostgreSQL 16 cluster; pointing it at another database or replacing its binaries is not an upgrade.                                             |
| `database_initialization_incomplete`, `database_version_mismatch`, `installation_principal_missing` | Preserve data and inspect the bootstrap logs. Never generate a replacement owner over existing owner-scoped rows.                                                             |
| `database_schema_mismatch`                                                                          | The profile schema differs from this build at the same revision (a development database or a 0.1.3 preview profile, built while the baseline was edited in place). Retry cannot fix it. Development: quit, then archive the profile: `pnpm desktop:mac:reset` on macOS, or rename `<data>` on Windows or Linux. |
| `content_startup_failed`                                                                            | Inspect the backend log for the reconciliation error. A constraint failure on a development profile needs the same archive (`pnpm desktop:mac:reset`, or renaming `<data>` on Windows or Linux); otherwise fix it and Retry. |
| `pre_migration_backup_failed`                                                                       | Check disk space and logs. No migration was started; retry only after the snapshot can be verified.                                                                           |
| `migration_failed`, `migration_recovery_required`, `migration_journal_invalid`                      | Preserve the current database and snapshot. Retry the same intended version only after resolving the cause; do not reset, auto-restore or downgrade.                          |
| `backend_start_failed`, `backend_readiness_mismatch`, `runtime_command_failed`                      | Inspect recent child logs; check for a complete matching app and adequate disk space. Escalate repeated errors rather than deleting state.                                    |
| `pack_in_use`, `pack_cleanup_pending`, `pack_download_failed`                                       | Follow [Feature packs](feature-packs.md#remove-safely). Do not erase directories or change download hashes.                                                                   |
| `pack_file_invalid`, `pack_catalog_incompatible`                                                    | Stop using those pack files. Use only the app's compatible install/repair controls; if blocked, preserve evidence and contact support.                                        |

## Application listener and renderer access

The app's saved `127.0.0.1` URL is private to its approved Electron renderers;
it is not a browser login page or a LAN server. A request without the renderer
capability or with a hostile origin is rejected by FastAPI. Do not share capability cookies, internal headers or private ports.

If the normal main window cannot load after a restart, quit and reopen the
complete app through Finder. Main generates separate fresh renderer and control
credentials each launch. These are not the durable installation principal and
are never copied from another installation. Repeated capability/readiness failures
need logs and a matching build, not disabled origin checks or deleted ownership.

### A page fails after a build or update

The **Reload page** action requests current app files and warns that unsaved
page changes may be lost. It never reloads automatically in a loop. HTML is
revalidated while fingerprinted application JS/CSS is cached; an obsolete
chunk URL returns 404 instead of an HTML document. If reloading fails again,
quit and reopen the complete matching app, then use a reviewed reinstall if
necessary. Preserve local data; neither clearing the database nor deleting the
installation principal repairs an incomplete app bundle.

Application debug panels and inspector targets are deliberately absent in
production, including embedded desktop, regardless of saved preferences or a
development flag. Use the runtime logs and recovery controls to investigate production failures.

### The window stays white on a virtual machine

If `main.log` shows the backend ready and page requests succeeding but the
window stays white, the virtual GPU is not presenting. Windows Sandbox does
this with its default virtual GPU. Start `Animama.exe --disable-gpu` to use
software rendering; the app works, but the avatar needs WebGL and does not
render. On a real PC, update the graphics driver instead.

### Every Anima page says "The page could not load"

The Anima view needs WebGL and has no fallback. Without GPU acceleration, as
in many virtual machines and under WSL, Electron turns WebGL off, so every
Anima page and New Chat show "The page could not load" while the rest of the
app works. This happens on any platform. Turn on the virtual machine's 3D
acceleration, or install or update the graphics driver.

## Microphone and speech

Open the app normally (on macOS the `.app` through Finder), start a
microphone-dependent feature and check the system's microphone privacy setting.
On macOS that is System Settings → Privacy & Security → Microphone; allow
Animama when prompted. On Windows, Settings → Privacy & security → Microphone
must allow microphone access and **Let desktop apps access your microphone**;
Windows lists desktop apps there without a per-app switch.
An automation launch or generated-audio test does not verify physical microphone
permission or capture. If there is no prompt or entry, record the app build,
launch method and displayed state; do not reset the privacy database blindly.

Offline dictation and Voice Mode require the offline speech CPU model for the
app's language (Parakeet for English, SenseVoice for Japanese, Korean and
Chinese); PocketTTS and microphone permission do not. Check App Settings →
Voice → Speech-to-Text, selected input/output devices and mute/volume settings. Remote TTS also requires
its configured provider and connectivity, and chat a reachable model connection.
PiP is visual-only; the main renderer owns audio. See [Keyboard shortcuts](keyboard-shortcuts.md)
for native hook permissions.

Offline speech installs in place from Voice settings; see
[Speech model downloads](feature-packs.md#speech-model-downloads). An
interrupted download resumes with **Retry download**. To reinstall, remove GPU
acceleration first, then the CPU model, and download again; after the final
release a removed set cannot be installed again. "Speech recognition is in use" means another window still has the model loaded for dictation or
Voice Mode: stop it or close that window and retry. Directories left by the
retired `parakeet-stt*` speech packs are deleted automatically at startup; do
not move model files into `packs/` or the data directory by hand.

## Model connections and chat errors

A failed turn shows a notice beside your message naming the connection that
failed. Connection key changes report their failures in App Settings → Models.

| Error or symptom                                                                           | Safe next action                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Animama couldn't reach … Is … running at …?"                                              | Start the server and load the model, or correct the connection's base URL in App Settings → Models. The app reaches local servers at `127.0.0.1`.                                                                                                                                              |
| "The conversation is too long for …" (category `context_exceeded`)                         | Send a shorter message, choose a model with a larger context window, or have the server load the model with a larger window and record that window on the model.                                                                                                                               |
| `connection_credentials_full` (the 32-key limit)                                           | Remove the key from a connection you no longer use, then retry. Nothing was saved or sent.                                                                                                                                                                                                     |
| `credential_connection_invalid`, `credential_changes_invalid`, `credential_origin_invalid` | Main refused a malformed key change (a variable outside `ANIMAMA_CONNECTION_<ID>_API_KEY`, an origin that is not a plain `scheme://host[:port]`, more than eight changes, or one target twice). Nothing changed; reopen Settings and retry, and report repeated failures with the app version. |

DeepSeek, Hugging Face and Gemini keys saved by earlier builds are dropped when
the vault loads; they never make it `vault_unreadable`. Re-enter a DeepSeek or
Hugging Face key on a model connection, and a Gemini key in App Settings → API
Keys for [Gemini voices](../runtime/gemini-tts.md).

On the ChatGPT plan card, "Sign-in didn't complete" covers several failures.
Copy the [diagnostics summary](#what-to-send-for-support) before trying again:
its ChatGPT plan line names the failure until a new sign-in starts or
Animama restarts, and the log says what refused it.
`temporarily_unavailable` means OpenAI's sign-in service could not be reached
or did not accept the sign-in, or the session could not be saved: check that
no proxy, VPN or firewall blocks `auth.openai.com`; otherwise the log line
names OpenAI's answer.
`id_token_invalid` can mean the computer's clock is wrong; set it
automatically. `sign_in_refused` means OpenAI refused the sign-in or its
one-time code, for example when the account's plan or workspace does not
allow this use.

[Local model servers](../../backend/operations/local-models.md) covers starting
Ollama, LM Studio, llama.cpp or vLLM, setting their context windows and further
checks.

## Update failures

The final release never checks for updates, so it shows none of these
failures. In other builds, a failed check or download leaves the current app
available. Retry the offered
action after resolving network or disk problems. A changed candidate requires
a fresh check. An active pack operation or incompatible in-use content can
block an update; do not clear those guards by deleting files.

Downloading is not permission to install. **Restart to install** first stops
local services. `update_install_timeout` is an uncertain installer state: services
remain stopped, so Quit and reopen or use a reviewed reinstall. Do not resume
writes or downgrade while replacement may be in progress. A replacement validates
its manifest before database work. An older app is safe only if the database
has not advanced beyond it; ask for help when uncertain.

## Linux

A Linux AppImage was tested on Arch Linux in a virtual machine, with i3 on X11
and GNOME Keyring, for what [Linux AppImage](platforms.md#linux-appimage)
lists; the window, autostart and transparency advice below was not exercised
there. Other distributions and Wayland sessions are untested unless a section
says otherwise.

### Secret store

Animama encrypts the vault with a key from a secret store: one that offers the
Secret Service, such as GNOME Keyring or KeePassXC, or KDE's KWallet. It asks
Electron for the Secret Service on every desktop except KDE, where Electron
chooses KWallet itself, and leaves alone a `--password-store` switch you start
it with.

- With no secret store running, a new data folder opens on "Your keys will not
  be protected by the system". **Quit** saves nothing. **Continue** saves the
  provider keys, any ChatGPT sign-in and the database password under a key
  built into Electron, readable by any program running under your account; the
  question is not asked again for that data folder, and a red note beside each
  key field and on the ChatGPT plan card says so. To protect them, quit, start
  a secret store and reopen Animama: that launch moves them under it.
- `secure_storage_unavailable` means a secret store protects the vault but is
  locked or not running. Unlock or start it, then quit and reopen Animama. The
  page offers no Retry, because Electron settles where its key comes from when
  it starts. Animama never opens that vault another way, and data is unchanged.

### The sandbox on Linux

"Animama cannot start without its sandbox" means Animama was started with
Chromium's sandbox off and refused to run; `main.log` records
`chromium_sandbox_disabled_refused`, and nothing else was written. Usually the
AppImage launcher turned it off: it runs `unshare -Ur true` and adds
`--no-sandbox` when that fails, which happens where unprivileged user
namespaces are blocked, as AppArmor blocks them by default on Ubuntu 23.10 and
later. `unshare -Ur true` exiting with 0 means they are allowed. To run Animama
on such a system, give the AppImage an AppArmor profile that allows user
namespaces, in the form Ubuntu uses for Chrome and several Electron apps:

```sh
sudo tee /etc/apparmor.d/animama >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile animama /home/**/Animama*.AppImage flags=(unconfined) {
  userns,

  include if exists <local/animama>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/animama
```

The profile matches an AppImage whose name starts with `Animama` anywhere in a
home folder, including directly in it; change the path if you keep it
elsewhere. It takes effect at once and is loaded again at every boot. On
Ubuntu 24.04 the AppImage then starts with its sandbox on; starting it is the
check, since `unshare -Ur true` run from a shell still fails. The profile is a
trade-off: unlike Chrome's, whose path ordinary users cannot write, it exempts
any program saved under such a name in a home folder, so a program running as
any local user can use it to escape the restriction. Lifting the restriction
for every program with
`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0` gives up the same
protection for everything. Starting Animama with `--no-sandbox` or
`ELECTRON_DISABLE_SANDBOX=1` is refused the same way.

### The AppImage does not start

Make the file executable (`chmod +x`) if it lost that mode when copied. The
AppImage mounts itself through FUSE with the `fusermount` helper from FUSE 3
(`fuse3`); it does not need the FUSE 2 library. Where FUSE is not available,
such as in a container, start it with `--appimage-extract-and-run`, which
unpacks it into a temporary folder on every start and so starts more slowly.

### A build from a newer system

A build records the oldest C library it runs on, measured from its own
binaries: `minimum_os` in the stage's `runtime/manifest.json`, such as
`glibc-2.38`. It is usually close to the build machine's own version. On an
older system Animama shows `unsupported_runtime_platform` and changes nothing.
Compare with `ldd --version`, and build Animama on the system that will run it.

### Transparency and window rules

PiP's transparent background needs a compositor. Without one, as on i3 alone,
PiP is opaque; start a compositor such as picom to see the desktop behind the
Avatar. For window-manager rules, see
[Linux window manager notes](picture-in-picture.md#linux-window-manager-notes).

### Launch at login does nothing

Launch at login writes an XDG autostart entry, which only a session that runs
such entries starts. KDE Plasma, GNOME and XFCE do. i3 runs them through a
helper: install `dex`, which i3's default configuration starts with
`exec --no-startup-id dex --autostart --environment i3`. Sway and Hyprland do
not by default; add the AppImage's path to their own startup commands (`exec`
in Sway, `exec-once` in Hyprland) instead. If the AppImage has moved, the
setting says so: turn it off and on again.

### Press to talk on Wayland

The note under Press to talk in App Settings → Voice → Desktop → Shortcuts says
what the desktop answered. See [Keyboard shortcuts](keyboard-shortcuts.md#linux)
for what each answer means, including a desktop that wants the application-menu
entry and Hyprland's bind line.

## Building from source

Stage logs are in `desktop/.desktop-runtime/<target>/`, one per step.

| Symptom | Fix |
| --- | --- |
| `git lfs pull` prints "Skipping object checkout, Git LFS is not installed for this repository", or the stage fails on a content image with "cannot identify image file" | The LFS files are still pointers. Run `git lfs install && git lfs pull` at the repository root, then stage again. |
| The stage stops at `web-check`, and `web-check.log` shows "JavaScript heap out of memory" | Node's default heap is too small on a machine with less than 16 GB of memory. Run `export NODE_OPTIONS=--max-old-space-size=4096` (PowerShell: `$env:NODE_OPTIONS="--max-old-space-size=4096"`), then stage again. |
| Linux: the audit fails with "error while loading shared libraries: libnspr4.so" | Electron needs NSS: install `nss` on Arch or Fedora, or `libnss3` on Debian and Ubuntu. It also needs the usual desktop libraries, such as GTK 3 and ALSA. |
| Linux: a stage that used to work fails on its Python interpreter | systemd deletes files in `/var/tmp` unused for about 30 days. Delete `/var/tmp/animama-build`, which holds only the downloaded interpreter, and stage again. |
| Linux: "/var/tmp/animama-build must be a directory owned by this user and not writable by others" | Another account created the folder, or others can write to it. Have its owner delete it, then stage again. |
| Linux: the audit or `desktop:linux` stops with "Non-normalized file mode" | The build ran with a umask other than 022. Run `umask 022`, then stage, audit and package again. |
| Linux: "The frozen backend carries libraries copied from this machine that no licence record names" | A Python dependency brought a system library from the build machine. Find which one; a new library needs a reviewed licence record before the stage accepts it. |

## Backups and recovery

Migration snapshots live under `<data>/backups/pre-migration`. Startup creates
a verified custom-format database dump before changing an existing schema.
Retry reuses the original snapshot. After two distinct successful app launches,
older known-successful snapshots may be pruned; the newest, failed/interrupted,
and unrecognized snapshots stay. Provider restarts and Retry are not new launches.

These dumps are **not full backups**: they omit Local files, uploads, the vault
and macOS keychain. Quit Animama and wait for its services to stop before a
coordinated backup of the whole `<data>` tree; on Windows that includes
`Local State`, which holds the vault's protected key. Keep the matching app
version and protect the backup as private data. Encryption may require the
original OS account or keychain; moving the directory alone is not a tested
cross-machine migration. There is no supported one-click full backup, restore
or reset UI yet. Developers who explicitly choose fresh setup can use the
[macOS reset commands](platforms.md#reset-desktop-data-for-fresh-setup), which
archive the old profile before launching a new one; on Windows or Linux, quit
Animama and rename `<data>` instead.

Restore is an operator-assisted procedure after preserving the current closed
state. Never restore automatically after a failed migration; newer data may be
lost. Do not run Compose `reset.sh`, `backup-local.sh` or `restore-local.sh`
against desktop data. Removing/reinstalling `Animama.app` leaves the data tree
alone; uninstalling the app is not a data reset. On Windows, only an
uninstall a person starts offers to delete `%LOCALAPPDATA%\Animama`, and it
defaults to keeping it.

## What to send for support

Report a problem with the
[bug report form](https://github.com/raymond-van/animama/issues/new?template=bug.yml).
When Animama starts, paste the diagnostics summary: in **App Settings**, open
**About** and select **Copy summary** beside **Diagnostics**. It lists the
version, platform, component status, which providers have a key set, the
ChatGPT plan's sign-in state and last sign-in failure, and recent activity,
warnings and errors with their times. It leaves out keys, file paths, chats,
memories and the ChatGPT account's email.

When it does not start, or the summary is not enough, share the app
version/build, macOS or Windows version (on Linux, the distribution, desktop
and whether the session is X11 or Wayland), CPU architecture, error code,
approximate time, recent action and a short reviewed log excerpt. Mention
whether this was a packaged app or an unpackaged development run. Redaction is
defensive, not permission to share all logs: remove personal content and paths.
Never attach `vault.bin`, database dumps, the whole profile, provider keys,
authorization headers or capability cookies. Keep backups locally while the
maintainer proposes a specific recovery procedure.
