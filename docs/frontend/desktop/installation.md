# Install and use Animama Desktop

Animama 0.1.7 is the current stable release for macOS and Windows; installed
apps receive later stable versions through their platform's update feed. Signed
macOS preview builds 0.1.0 to 0.1.4 and the Windows 0.1.6 and 0.1.7 previews
have also been published for testing.
Animama's prebuilt downloads, update feed and model downloads end before
2027-01-01; before then, a final release stops checking for updates and
explains what has changed. Installed apps keep working afterwards: chat,
Avatars and the three built-in voices need nothing from Animama's servers.
Developers building from source should use [Platform builds](platforms.md).

## Supported target

| Platform                                     | Current position                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Apple silicon Mac, macOS 15 or later         | Signed previews published. macOS 15 and clean-machine testing are part of each release's acceptance. |
| Windows x64: Windows 10 22H2 or Windows 11   | Signed per-user installer published. 0.1.7, the first release for Windows 10, was accepted on a clean Windows 10 22H2 system and on Windows 11 by installing it over a used, signed 0.1.6. The earlier 0.1.6 installs only on Windows 11 (build 22000 or later). |
| Linux x64                                    | No download: build the AppImage from source ([Linux AppImage](platforms.md#linux-appimage)). It runs on the system that built it or one with a newer C library. Tested in a virtual machine on Arch Linux with i3 on X11; also built and only started in virtual machines of Ubuntu 24.04 (GNOME on Wayland) and Fedora 45 (a bare X server). Other distributions and Wayland are best effort and untested. Ubuntu 23.10 and later need an [AppArmor profile](troubleshooting.md#the-sandbox-on-linux). |
| Intel Mac, universal Mac, Windows ARM, Linux arm64 | No supported self-contained release.                                                        |

On Windows, releases from 0.1.7 and builds from current source accept Windows
10 from version 1903 (build 18362), but only Windows 10 22H2 and Windows 11 are
supported; earlier Windows 10 versions are untested.
Microsoft ended support for Windows 10 on
14 October 2025, so it no longer receives free security updates. PCs limited to
Windows 10 often have older graphics hardware, where Avatar rendering can be
slow; performance there is best effort.

The installed app contains its own local services and database. It does not
require Docker, Python, Node.js, PostgreSQL, Homebrew or a source checkout.

## First launch

1. Until downloads end, download the macOS arm64 DMG or the Windows x64
   installer (`Animama-<version>-x64-setup.exe`) from the announced Animama
   release page, using its release notes and checksums; do not substitute an
   unsigned development build.
2. **macOS:** open the DMG, copy **Animama.app** to Applications, and open it
   through Finder. If macOS reports a damaged or unverified app, stop and use
   [Troubleshooting](troubleshooting.md). Do not disable Gatekeeper or strip
   quarantine.

   **Windows:** run the installer. It installs for your Windows account only,
   in `%LOCALAPPDATA%\Programs\Animama`, without an administrator prompt, adds
   Start menu and desktop shortcuts and opens Animama. Until the publisher has
   download reputation, Microsoft Defender SmartScreen may show "Windows
   protected your PC". Choose **More info**; continue with **Run anyway** only
   if the publisher shown matches the one named in the release notes and the
   file's SHA-256 matches the release checksums; otherwise stop. Open Animama normally, never with **Run as administrator**,
   which it refuses.

   **Linux:** run the AppImage you built
   (`src/frontend/desktop/release/Animama-<version>-x86_64.AppImage`); you may
   move it anywhere first. Nothing installs it. Without a secret store, the
   startup page first asks whether to save keys without system protection; see
   [Provider keys and speech](#provider-keys-and-speech).
3. Let Animama prepare its private database. No local account, password or hosted
   Animama account is required. One internal installation owner is generated
   automatically and retained across restarts.
4. Setup has three steps. **Welcome** asks what Animama should call you;
   a nonblank name is private personalization, not a
   username or credential.
5. **AI** chooses the model your Animas chat with: **Cloud** (OpenAI or
   Anthropic with your key, or another provider) or **Local** (a running
   Ollama, LM Studio, llama.cpp or vLLM server, or a custom one), each with a
   tab per provider; [build flags](../features/model-settings.md#connections)
   can change which are offered. A local server's tab looks for it when opened. The model
   you set up last (saving the OpenAI key, saving the Anthropic key for Claude
   Haiku 5.5, or adding a model) becomes the default Chat model, and the
   starter Animas switch to it. **Skip for now** keeps the default.
   **Continue** asks first when no model can reply yet, which is the case
   until a provider is connected with its key and a model.
6. **Voice** chooses speech recognition by engine, then CPU or GPU: the
   engine for the app's language comes first and is recommended (SenseVoice
   for Japanese, Korean and Chinese, Parakeet for English), and each version
   offers its download. It also offers the Text-to-Speech provider: built-in
   PocketTTS, on by default, or ElevenLabs with its key. Both choices are
   saved at **Finish**. Nothing downloads unless you choose it, and downloads
   keep going after you finish. After the final release, a version that is not
   installed stays unavailable instead. Choose **Finish**, then confirm
   that you are 18 or older and agree to the
   [Terms of Service](https://animama.ai/terms/) in the short modal before
   Annie's chat opens; it also links the
   [Privacy Notice](https://animama.ai/privacy/). Later launches open the last Anima you visited, or the
   first available Anima if that Anima has been deleted.

Fresh installations create Annie and Andrew. Starter defaults do not overwrite
existing Animas or restore a deliberately deleted starter.

## Provider keys and speech

Setup asks for the OpenAI or Anthropic key, or offers signing in with a ChatGPT
plan, in its AI step, and asks for the ElevenLabs key in its Voice step. After setup, the OpenAI and Anthropic keys are on their
cards in App Settings → Models, and the ElevenLabs key is in App Settings →
Voice. The Gemini key for [Gemini voices](../runtime/gemini-tts.md), which setup
does not ask for, is in App Settings → Voice when Gemini is chosen. All four are
also in App Settings → API Keys; each place edits the same saved key. Other model servers, such as OpenRouter or a local Ollama, LM Studio or
llama.cpp server, are added in App Settings → Models (Cloud or Local), with
their key (if any) on the connection. Text chat through an
external model requires that provider to be configured and reachable and can
incur its charges. There is no bundled offline chat model; a local server on
this computer keeps chat fully local. The app reaches local servers at
`127.0.0.1` on their usual port; start the server and load a model before
testing it. See [Local model servers](../../backend/operations/local-models.md)
for server setup and context windows.

Keys are encrypted with the operating system's secure storage (the macOS
login keychain, Windows data protection for your Windows account, or on Linux
a secret store such as GNOME Keyring, KeePassXC or KWallet) and are never read
back into the browser.

On Linux without a running secret store, the startup page asks once for each
data folder, before anything is saved, whether to keep provider keys, any
ChatGPT sign-in and the database password without system protection. Any
program running under your account can then read them. **Quit** saves nothing;
**Continue** is not asked again for that data folder. A red note beside each
key field and on the ChatGPT plan card says the keys are unprotected. To
protect them, start a secret store and reopen Animama: the next launch moves
the saved keys under it without asking. Once a secret store protects them,
Animama never opens them without it.

Saving, replacing or removing keys, in setup, Settings → API Keys or on
a model connection, takes effect for the next chat or voice request without
reloading the window or restarting the backend. Replies already in progress finish
on the key they started with. Up to 32 connection keys can be stored. Never put
a key in a URL or send it to support.

If the running service cannot take the change, Animama restarts its local
services from the saved keys, which reloads the window. If that restart fails,
runtime recovery's Retry uses the saved keys; do not remove the vault or
re-enter a key merely to repair it.

PocketTTS and microphone permission do not require a speech recognition model.
Offline dictation and Voice Mode require the offline speech recognition CPU
model for the app's language, downloaded in setup's Voice step or App Settings
→ Voice without restarting the app. It cannot be downloaded after the final
release; an installation that downloaded it earlier keeps it, and can remove it
in App Settings → Voice. Open the app
normally through Finder for microphone permission tests and allow Animama in
macOS Privacy & Security when prompted. On Windows, microphone access follows
Settings → Privacy & security → Microphone, including **Let desktop apps access
your microphone**. See [Speech model downloads](feature-packs.md#speech-model-downloads)
and [Microphone troubleshooting](troubleshooting.md#microphone-and-speech).

## Local storage and offline use

Your data lives at `~/Library/Application Support/Animama` on macOS,
`%LOCALAPPDATA%\Animama` on Windows, and `$XDG_DATA_HOME/Animama` on Linux
(`~/.local/share/Animama` when that variable is unset or not an absolute path),
separately from the app itself. It includes the private database, encrypted vault, Local content,
uploads, logs, downloaded speech models and installed packs. Included content in the app is read-only;
content you create/import belongs in the writable Local library. The app uses
private loopback services and is not a shared LAN application.

Local content, history and installed local speech assets remain on the computer.
Downloading speech models or an app update needs Internet access, as do
configured remote AI/voice providers; the final release downloads neither. An installed offline speech model
transcribes offline; that does not make
remote chat work offline. Desktop does not need an Animama account for local use.

To open Animama when you log in, turn on Settings → General → **Launch at
login**. If macOS or Windows blocks it, the setting says where to allow it.

On Linux, **Launch at login** and **Show in application menu**, beside it,
appear only while Animama runs from its AppImage, and both name the AppImage's
current path. Launch at login writes
`$XDG_CONFIG_HOME/autostart/com.animama.desktop.desktop`
(`~/.config/autostart` by default), which works only where the session runs
XDG autostart entries: KDE Plasma, GNOME and XFCE do; i3 does through a helper
such as `dex`, which its default configuration runs; Sway and Hyprland do not
by default, so add the AppImage to their own startup commands instead. Show in
application menu writes `$XDG_DATA_HOME/applications/com.animama.desktop.desktop`
and the icon `$XDG_DATA_HOME/icons/com.animama.desktop.png`, for your account
only. After the AppImage moves, Launch at login says to turn it off and on
again, and the menu entry offers **Point it at this file**. Turning either off
deletes its files.

### Linux sessions

What each session type is expected to do. On X11 only the Press to talk hook
was exercised, with injected input; Wayland is untested except where a row
says otherwise. [Linux AppImage](platforms.md#linux-appimage) lists what was
tested.

| Feature | X11 | Wayland |
| --- | --- | --- |
| Press to talk | A key, or mouse buttons 1 to 5, held in any application | Keys only, through the desktop's Global Shortcuts portal (KDE Plasma 5.27 or later, GNOME 48 or later, Hyprland); the desktop decides the key. A community tester confirmed an earlier build on Hyprland; later changes, KDE Plasma and GNOME are untested. See [Keyboard shortcuts](keyboard-shortcuts.md#linux) |
| Other global shortcuts | Electron's global shortcuts | Electron's global shortcuts through the same portal, where the desktop offers it |
| PiP and Quick Chat click-through | On | Off: transparent areas take clicks |
| PiP transparency | With a compositor, such as picom on i3; opaque without one | Depends on the compositor |
| Launch at login | Where the session runs XDG autostart entries | The same |

Starter portraits and speech-engine assets are included; your own Local media
can be imported. Complete starter animation acquisition remains a release gate. See
[Content policy](../../../content/included/README.md).

## Updates, backup and removal

A configured release checks for updates without blocking startup and shows a
notice when one is available. **Check for updates** in App Settings → About
checks on request, as do **Check for updates…** in the sidebar's user menu
(click your name or avatar) and, on macOS, **Check for Updates…** in the Animama menu.
The final release never checks and offers none of them; after downloads end,
older builds' checks fail quietly. The
preview builds 0.1.0 to 0.1.2 also send your system language and a random ID
that stays the same for each installation; the
[safety and crisis protocol](../../safety/crisis-protocol.md#your-data) lists
what the desktop app sends and when. **Download update** and **Restart to
install** are separate decisions; ordinary Quit never installs an update.
The notice and App Settings → About link **What's new in <version>** to that
version's release notes, which open in your browser.
Unconfigured development builds do not have a working update feed.
An update can refuse to proceed while a pack is busy or in-use content would
become unavailable. Keep using the current version until the issue is resolved.
A Linux build never checks and offers no update controls; App Settings → About
says to pull the source and rebuild. Replace the AppImage with the new build:
its next launch upgrades your data in place.

Replacing or removing the application does not erase your local data.
Reinstalling is not a reset. On Windows, uninstalling from Settings → Apps asks
afterwards whether to delete `%LOCALAPPDATA%\Animama` as well, naming the
folder and defaulting to keeping it; upgrades never ask. Uninstalling on
Windows also removes Launch at login; upgrades and reinstalls keep it. On
Linux, delete the AppImage; turn off Launch at login and Show in application
menu first, or delete their files afterwards. Quit Animama before a coordinated backup of the
whole data tree; database migration snapshots alone do not include your files
or vault. Secure-storage recovery can require the original macOS login keychain,
the same Windows account or, on Linux, the secret store that protected the
keys, so copying the directory is not a guaranteed cross-machine migration.

See [Backup and recovery](troubleshooting.md#backups-and-recovery) before
restoring, downgrading or deleting anything. There is no supported one-click
desktop full-reset or cross-device migration flow available.
