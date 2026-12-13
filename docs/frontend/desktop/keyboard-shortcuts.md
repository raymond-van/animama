# Desktop Keyboard Shortcuts

Animama Desktop supports global voice, Quick Chat and picture-in-picture
shortcuts through the Electron main process. The browser web app can store and display these application preferences,
but shortcut capture only runs inside the desktop app.

For the auxiliary chat window, see [Quick Chat](quick-chat.md).

## Defaults

Each default is one modifier and one key. One-shot shortcuts are registered
globally and taken from every other app, so the defaults avoid letters (shell
and text-editing commands) and keys the OS or its input methods use. macOS uses
Control because Option with punctuation types characters (`…`, `æ`, `‘`).
Windows and Linux use Alt because Control with `.` or Space toggles CJK input
methods and Control with `;`, `'` or `]` are Office commands.

| Action                   | macOS     | Windows and Linux | Type     | Availability                         |
| ------------------------ | --------- | ----------------- | -------- | ------------------------------------ |
| Press to talk            | `` ⌃` ``  | `` Ctrl+` ``      | hold     | active Voice Mode                    |
| Quick Chat               | `⌃/`      | `Alt+/`           | one-shot | active anima chat route              |
| Picture-in-picture       | `⌃,`      | `Alt+,`           | one-shot | anima route with desktop PiP         |
| Dictation on/off         | `⌃.`      | `Alt+.`           | one-shot | chat-capable surface, Voice Mode off |
| Toggle Voice Mode on/off | `⌃;`      | `Alt+;`           | one-shot | chat-capable chat surface            |
| Toggle mute              | `⌃'`      | `Alt+'`           | one-shot | active Voice Mode                    |
| Skip TTS                 | `⌃]`      | `Alt+]`           | one-shot | active TTS playback                  |

Quick Chat avoids `⌥Space`/`Alt+Space`, the launcher shortcut of ChatGPT,
Claude's quick entry, Raycast, Alfred and PowerToys Run, and on Windows the
window menu. Picture-in-picture avoids Control with `[` and `\`, which
terminals read as Escape and quit, and `⌃-`, VS Code's Go Back on macOS. The
defaults leave Discord's, ChatGPT's and Claude's own
shortcuts alone: on macOS they use Command, and on Windows Discord uses
`Ctrl+/`, `Ctrl+[` and Alt with arrows. Press to talk is observed, not taken, so
the focused app still receives `` Ctrl+` `` (VS Code toggles its terminal); a
mouse button avoids that. `defaultDesktopShortcuts(os)` holds both sets, and
the defaults are not stored: `resolveDesktopShortcuts` fills each missing or
invalid shortcut from the running OS's set.

Keys are stored by DOM `code`, so a shortcut follows the physical key rather
than the character produced by a specific keyboard layout.

## User Behavior

Voice Mode uses a single microphone behavior: the microphone session stays open
until Voice Mode is stopped or muted. Press to talk is only a hold shortcut for
that same Voice Mode session: while Voice Mode is active and muted, holding the
shortcut temporarily unmutes the microphone and releasing it mutes the
microphone again. It does not start Voice Mode.

Detailed rules:

- Press to talk does nothing while Voice Mode is off.
- If the mic is already unmuted before Press to talk is held, releasing Press to
  talk does not mute it.
- If Press to talk unmutes the mic, releasing it mutes the mic again as long as
  Voice Mode is still active.
- Press to talk release flushes any active speech window before muting so the
  release acts as the utterance boundary for STT. The flushed speech window
  still runs through Smart Turn, but uses a lower `0.05` end-turn threshold.
- If Voice Mode stops or shortcut capture is paused while Press to talk is held,
  the main process emits a synthetic release event and clears the held state.
- Press to talk events are observed only; they are not suppressed from other
  applications. On a Linux Wayland session the desktop holds the key instead
  ([Linux](#linux)), so whether other applications still receive it is the
  desktop's choice; that is untested.
- Quick Chat shows or hides a prewarmed transparent desktop chat window for the
  current anima. The main chat renderer remains the owner of dispatch, Voice
  Mode, TTS, and shortcut state; the Quick Chat window mirrors state and sends
  commands back to the main renderer.
- Dictation on/off starts dictation into the composer, or stops it when it is
  running. It does nothing during Voice Mode, which owns the microphone.
- Skip TTS stops the active spoken response without changing Voice Mode state.
- Picture-in-picture opens the desktop PiP window for the current anima, or
  closes it, as the canvas PiP button does. It works while another app is
  focused. Browser Document PiP needs a click in the page, so the shortcut is
  desktop-only.
- On the desktop, the composer's tooltips name the shortcut for what the button
  does now: Dictate or Stop dictation (Dictation on/off), Voice Mode or Stop
  Voice Mode (Toggle Voice Mode on/off) and Mute or Unmute (Toggle mute). The
  reply bubble's Skip speech button names Skip TTS. The shortcut shows in a
  keycap after the label, written as macOS glyphs (`⌃.`) on macOS and as key
  names (`Alt+.`) elsewhere. Settings writes shortcuts the same way.

## Settings UI

Shortcut preferences live under:

```text
Application settings -> Voice -> Desktop -> Shortcuts
```

The shortcut recorder accepts keyboard shortcuts for every row. Press to talk
also accepts mouse button input, including extra mouse buttons; on a Linux
Wayland session a mouse binding stays unavailable, and its note asks for a key.
Mouse shortcuts
are intentionally rejected for the one-shot rows because Electron
`globalShortcut` only supports keyboard accelerators. On Linux the note under
the Press to talk recorder also says what a Wayland desktop answered and shows
the key it bound ([Linux](#linux)).

On macOS, when Press to talk lacks Input Monitoring, its row explains why
and offers **Allow**, which shows the operating system's prompt if it was never
answered, and **Open Input Monitoring settings**, the only way to grant it after
a denial. The row rechecks the permission when the window regains focus and,
once it is granted, starts Press to talk without another prompt. The status is
known once a chat has set up the shortcuts in the current session.

The settings modal sets `shortcutCaptureActive` while a shortcut is being
recorded. The main process pauses shortcut handling during that window so the
recording control can receive the input first.

## Persisted Shape

The settings are stored under `user_settings.preferences.speech.desktop_shortcuts`,
with entries for `press_to_talk`, `quick_chat`, `toggle_dictation`,
`toggle_voice_mode`, `toggle_voice_mute`, `skip_tts` and `toggle_pip`. A
missing or invalid entry, such as `toggle_pip` in preferences saved before it
existed, uses the default. Keyboard entries contain a physical `code`,
optional display `key`, optional `type: "keyboard"` and modifier flags
`ctrlKey`, `altKey`, `shiftKey`, `metaKey`. Mouse entries use `type: "mouse"`,
`button` and the same modifier flags.

Existing keyboard records without a `type` field remain valid for backward
compatibility. The optional `key` field is display metadata only; matching uses
the physical `code`.

Mouse buttons use the browser recorder's button number plus one: left is 1,
middle is 2, right is 3, and extra buttons begin at 4. They are displayed
generically, for example `Mouse Button 4`.

## Validation Rules

Persisted invalid shortcuts fall back to defaults during preference resolution.

Keyboard shortcut rules:

- must include at least one modifier
- must use a non-modifier key
- must use a supported accelerator key
- may omit `type` or set `type: "keyboard"`

Mouse shortcut rules:

- only valid for `press_to_talk`
- must use `type: "mouse"`
- must use a positive integer `button` value
- may include modifier flags

Conflicts are checked in the settings UI by comparing shortcut signatures. A
keyboard shortcut can conflict only with another keyboard shortcut. A mouse
shortcut can conflict only with another mouse shortcut, though today only Press
to talk accepts mouse bindings.

## Runtime Behavior

The renderer sends the effective shortcut config and current chat context to
`window.animamaDesktop.shortcuts`. The main process owns global keyboard
capture for one-shot shortcuts through Electron `globalShortcut`. Press to talk
uses Animama's focused first-party native addon so the main process can observe
both down and up events for the one configured keyboard or mouse binding. The
addon matches the shortcut natively and reports only a Boolean down/up
transition; general input never crosses into JavaScript.

Electron `globalShortcut` does not expose release events and may invoke the
registered callback repeatedly while the user holds an accelerator. One-shot
actions therefore use a 100 ms leading-edge cooldown in the main process: the
first callback emits the action, and repeated callbacks for the same action
extend the cooldown without emitting another action.

The main process sends `{action, phase: "down" | "up"}` events to the main
renderer. Actions use the persisted names above.

PiP and Quick Chat windows cannot configure or receive shortcut events.

## Renderer Flow

The chat runtime owns the actual voice behavior:

```text
ChatInterface
  -> resolveDesktopShortcuts(...)
  -> useDesktopVoiceShortcuts(...)
  -> window.animamaDesktop.shortcuts.configure(...)
  -> window.animamaDesktop.shortcuts.setContext(...)
```

`useDesktopVoiceShortcuts` applies the behavior described above. Electron knows
whether an action is available; the chat runtime owns microphone and playback.
The scene shell owns PiP, so `MainShell` calls `useDesktopPipShortcut`, which
reports `pipAvailable` through `setContext` and toggles PiP on `toggle_pip`
events. It also sends the shortcut map, because the chat is not mounted in
Avatar-only mode, where PiP stays available. Like the chat's shortcuts, it
waits until the first-run confirmation is accepted. Context updates are
partial, so each owner reports only its own fields.

## Main-Process Flow

The desktop IPC handler lives at:

```text
desktop/src/main-process/shortcuts/shortcuts-ipc.ts
```

The preload bridge lives at:

```text
desktop/src/main-process/shortcuts/shortcuts-preload.cts
```

Main-process responsibilities:

- validate shortcut config from the renderer
- reject shortcut configuration from PiP and Quick Chat windows
- register one-shot keyboard accelerators with `globalShortcut`
- debounce repeated one-shot callbacks caused by OS key repeat
- start the first-party platform hook for Press to talk
- pass one validated binding into native code and receive only its down/up events
- synthesize a Press to talk release when the context disables while held
- report registration or hook failures through shortcut status
- unregister shortcuts and stop hooks when the owning renderer is destroyed or
  the app quits

The shortcut status object returned by `configure`, `setContext`, and
`getStatus` includes:

```ts
type DesktopShortcutsStatus = {
  platform: NodeJS.Platform;
  supported: boolean;
  enabled: boolean;
  requiresPermission: boolean;
  reason: string | null;
  error: string | null;
  pressToTalk: {
    state: "inactive" | "listening" | "pending" | "unavailable";
    reason:
      | "unsupported_system"
      | "wayland_no_portal"
      | "wayland_mouse_binding"
      | "wayland_not_bound"
      | "wayland_needs_menu_entry"
      | null;
    trigger: string | null;
  };
};
```

The renderer shows a toast when `error` is set; `error` carries real failures
only. `pressToTalk` describes global Press to talk on its own: `pending` while a
Wayland desktop has not answered, `unavailable` with a reason code, and
`trigger`, the desktop's own description of the key it bound. Being
unavailable raises no toast; `PressToTalkStatusNote` words the state under the
Press to talk recorder. If the first-party addon fails
to load or start, one-shot shortcuts can still work because they remain
registered through Electron `globalShortcut`. On macOS, `requiresPermission`
is true until Animama has Input Monitoring permission. Opening the app never
asks for it: the chat requests it the first time Voice Mode starts while it is
missing, with a toast explaining why, and records that in `localStorage`
(`animama.desktop.inputMonitoringRequested`) so later sessions stay quiet,
because macOS shows its prompt only once. The request uses the operating-system
API; `openPermissionSettings` opens only the fixed Privacy & Security >
Input Monitoring pane, for the main window, and does nothing on other platforms.

## Packaging

Press to talk depends on a first-party N-API addon whose source lives at:

```text
desktop/native/global-input-hook
```

`pnpm desktop:build` invokes pinned `node-gyp` for the current target, reusing
installed Node headers when they are available, and writes the resulting binary
to:

```text
desktop/dist/native/animama_input_hook.node
```

Electron Builder unpacks that `.node` file from ASAR. The runtime audit requires
exactly this first-party native file, loads it with the staged Electron binary,
and verifies its five-function interface before packaging:

```yaml
asarUnpack:
  - dist/native/*.node
```

Use `pnpm desktop:pack` as the packaging smoke test when changing shortcut
runtime dependencies.

## Platform Notes

The addon has focused macOS, Windows and Linux implementations:

- macOS uses a listen-only CoreGraphics session event tap on its own run loop.
  It matches physical key codes, exact modifiers, and mouse buttons without
  modifying or suppressing the event.
- Windows uses `WH_KEYBOARD_LL` and `WH_MOUSE_LL` on a dedicated message-loop
  thread. It handles ordinary versus numpad Enter and mouse buttons 1 through 5.
- Linux uses XInput 2 raw events on an X11 session and the desktop portal on a
  Wayland session; see [Linux](#linux).

Platform-specific caveats:

- macOS requires Input Monitoring permission for the global hold listener. A
  denied request leaves one-shot shortcuts operational and reports recovery in
  shortcut status and in the Press to talk row's note under App Settings >
  Shortcuts.
- Windows and Linux X11 support the five standard/X mouse buttons for Press to
  talk; Linux Wayland supports none.
- Packaged builds must include the first-party addon compiled for the target OS
  and CPU architecture.

### Linux

The addon chooses its backend from the session: Wayland when
`XDG_SESSION_TYPE` is `wayland`, or is not `x11` while `WAYLAND_DISPLAY` is set;
X11 otherwise. Building it needs the X11, XInput and GLib development files.

On X11, `hook_linux.cc` listens on its own thread and display connection to
XInput 2.1 raw key or button events on the root window, which arrive whichever
application has focus and cannot be suppressed. It needs no permission. It
reports unsupported when no X display opens or XInput is older than 2.1, and
refuses a mouse binding outside buttons 1 to 5. A lost X connection releases a
held binding; one lost while the hook is inside an Xlib call ends the process
through Xlib's process-wide IO error handler, which belongs to Electron, and the
process guard then stops the services.

On Wayland no app can listen to other applications' input, so
`hook_linux_portal.cc` asks the desktop portal's
`org.freedesktop.portal.GlobalShortcuts` to bind one shortcut,
`press-to-talk`, and turns its `Activated` and `Deactivated` signals into down
and up. It first tries to register the app ID `com.animama.desktop` with the
portal's host Registry. The portal offers this only on some desktops: KDE Plasma 5.27
and later, GNOME 48 and later, and Hyprland. It binds keys only, and the
desktop decides the key. The recorded key is sent as the preferred trigger, the
desktop may show its own dialog and bind something else, and Settings shows the
trigger it reports. A desktop may keep its earlier choice when a new key is
recorded; change it in the desktop's own shortcut settings. The description a
desktop's dialog shows is English only. The one-shot shortcuts use Electron's
`GlobalShortcutsPortal` feature, which main turns on for Linux, to reach the
same portal; that is untested.

The note under the Press to talk recorder covers each Wayland answer:

| Reason | Meaning and action |
| --- | --- |
| `wayland_no_portal` | The desktop offers no Global Shortcuts portal; Press to talk is unavailable. |
| `wayland_mouse_binding` | A mouse button was recorded; record a key. |
| `wayland_not_bound` | The desktop bound nothing or withdrew the binding; recording the shortcut again asks once more. |
| `wayland_needs_menu_entry` | The desktop would not take the app ID. A Wayland desktop knows an unsandboxed app by its installed desktop entry, so turn on **Show in application menu** (App Settings → General); changing that setting asks the desktop again at once. |

Hyprland binds nothing by itself: add a `global` bind for the shortcut to its
configuration, for example in `hyprland.conf`:

```text
bind = , F8, global, com.animama.desktop:press-to-talk
```

or, in a Lua configuration,
`hl.bind("F8", hl.dsp.global("com.animama.desktop:press-to-talk"))`.

Hyprland's portal reports no description of the key, so Settings says only that
the desktop holds the key.

Testing: the portal client is tested against a fake portal on a private session
bus (`pnpm desktop:test:native-input`). A community tester confirmed Press to
talk on Hyprland 0.57.2 with `xdg-desktop-portal-hyprland` and the Lua form
above, on the first build of this client, and found that Hyprland's portal
refused the app until its application-menu entry was installed. The later
changes to the client, including the note that asks for the menu entry and
the retry when it changes, are tested only against the fake portal and by
source tests. KDE Plasma and GNOME are untested.

## Troubleshooting

Useful checks from `src/frontend`:

```sh
pnpm desktop:check
pnpm desktop:build
pnpm desktop:pack
```

If shortcuts do not fire:

- Confirm the app is running in Animama Desktop, not browser web.
- Confirm a chat-capable chat surface is focused or active.
- Confirm Voice Mode is active for Press to talk and Toggle mute.
- Confirm TTS is currently playing for Skip TTS.
- Check whether the settings modal is recording a shortcut.
- Check the renderer toast for shortcut registration or hook errors.
- On Linux, read the note under the Press to talk recorder ([Linux](#linux)).
- Use **Open Logs** from the desktop recovery window, or inspect
  `runtime/logs` in the data folder, for example on macOS:

```text
~/Library/Application Support/Animama/runtime/logs
```

See [Troubleshooting](troubleshooting.md) before sharing logs or changing permissions.

If packaged Press to talk fails but development works, inspect the unpacked app
for the first-party addon:

```text
resources/app.asar.unpacked/dist/native/animama_input_hook.node
```

If a keyboard shortcut fails to register, it may already be reserved by the OS
or another app. Rebind it in Application settings and try again.

## Compiled Native Checks

Run from `src/frontend` on macOS 15+ on Apple silicon with Xcode Command Line
Tools installed (on Windows, see
[the unsigned Windows package](platforms.md#unsigned-windows-package); on
Linux x64, see [Linux AppImage](platforms.md#linux-appimage)):

```sh
pnpm desktop:test -- tests/global-input-hook.test.ts
pnpm desktop:test:native-input
```

The first command tests the JavaScript/N-API wrapper contract. The second compiles
the actual macOS hook implementation into a temporary C++ test executable and
executes its matcher and event callback. It checks all 16 configured modifier
combinations against all 16 input combinations, with and without Caps Lock/Fn,
plus wrong keys, repeat/release handling and disabled-tap recovery. Including the
production source in the test translation unit makes its private matcher directly
testable without exporting an extra native API or duplicating the algorithm.
On macOS it then builds and runs the Linux hook's key table and matcher test,
which is plain C++.

The executable creates unposted CoreGraphics events only. It never starts an
event tap, requests permission or observes real input, and its temporary build
directory is removed after success or failure. Unsupported hosts fail this explicit
command rather than recording a skipped native check as passing. A compiler
failure also fails the check. This proves compiled matching/callback behavior;
it does not verify N-API loading, OS permission, event-tap delivery, actual keyboard
layout behavior or the packaged application.

## Native macOS Acceptance Journey

This remains a manual acceptance check on the exact candidate. A passing compiled
test or wrapper test does not complete it. Use macOS 15+ on Apple silicon, including
the minimum supported OS before release, and follow the separate-account and
isolated-data requirements in [Releases](releases.md). Do not reset privacy grants
or use an existing personal profile to create a clean test state.

Record the source revision, application/addon hashes, signing status, OS build,
hardware, keyboard layout, offline speech model version, initial Input Monitoring
grant and test-account isolation. Launch the `.app` normally through Finder or
LaunchServices so permission belongs to that application. Voice Mode requires the
installed offline speech CPU model and microphone permission; if unavailable, record the
affected steps as blocked instead of substituting mocked voice state.

1. Begin in a separate test account without Input Monitoring permission for this
   application. Open an Anima chat and confirm no permission prompt appears.
   Start Voice Mode and confirm the explanatory toast and the OS permission
   request, then decline it. Verify global hold capture is unavailable and the
   Press to talk row in App Settings > Shortcuts shows the Input Monitoring note.
   Verify a one-shot shortcut such as Quick Chat still works. Record the actual
   prompt/status; do not inject events or bypass the permission check.
2. In that note, confirm **Allow** shows no second prompt, and **Open Input
   Monitoring settings** opens Privacy & Security > Input Monitoring. Grant
   Input Monitoring to the exact application there when ready to continue,
   then quit and reopen normally if macOS requests it. Confirm the note
   disappears, Press to talk responds and no duplicate shortcut registrations
   appear.
3. With Voice Mode active and muted, physically hold `` ⌃` ``. Confirm
   one unmute transition, including a long hold/key repeat, then one mute on
   release. Repeat with left and right Control. Release Control before Backquote
   and confirm the final key release still clears the hold.
4. Check missing and extra modifiers and a different physical key. None should
   activate the hold. The default extra-modifier combinations are separate
   one-shot actions: temporarily rebind those actions to non-conflicting keys in
   the isolated profile before testing this case, and restore them afterward.
   Repeat with Caps Lock and Fn when the keyboard/OS exposes them; record hardware
   limitations explicitly.
5. Keep the Anima chat selected but focus a harmless text editor. Verify the same
   hold/release still works globally and the editor receives its normal key
   events. Check that arbitrary typing neither activates the hold nor appears
   as raw key data in application logs. Do not type personal content during this
   check. Test another keyboard layout if supported and record the physical key.
6. During a hold, stop Voice Mode or begin shortcut recording in settings. Verify
   the microphone is not left unmuted by the old hold. Resume Voice Mode, restore
   muted state and confirm a new hold/release works. Quit and reopen, then repeat
   a normal hold to check listener cleanup/re-registration.
7. Revoke only this test application's Input Monitoring grant through System
   Settings, quit/reopen and verify unavailable capture is reported safely.
   Grant again and repeat the recovery check. Record whether macOS required a
   relaunch. Finish the existing checklist below, including the supported mouse
   binding, initially unmuted state and Voice Mode off behavior.

Keep a row for each step with **pass / fail / blocked / not run**, observed
behavior and any screenshot/log reference. A failure needs a reproduction and
remediation; a blocked step remains an acceptance obligation with an owner.
Do not label the entire journey passed while a required step is missing. Record
Raymond's review separately from the operator's execution and from signed release
approval.

## Manual Test Checklist

- With Voice Mode off, Press to talk does nothing.
- With Voice Mode on and muted, holding Press to talk (`` ⌃` `` / `` Ctrl+` ``) unmutes; releasing
  it mutes again.
- With Voice Mode on and unmuted, holding and releasing Press to talk does not
  change the mute state.
- Rebind Press to talk to an extra mouse button; holding that button unmutes and
  releasing it mutes again.
- `⌃;` / `Alt+;` toggles Voice Mode.
- `⌃'` / `Alt+'` toggles Voice Mode mute.
- `⌃]` / `Alt+]` skips active TTS.
- `⌃.` / `Alt+.` starts dictation, and pressing it again stops it; it does
  nothing during Voice Mode.
- Hovering Dictate, Voice Mode and the Voice Mode mute button shows the matching
  shortcut, and the shown shortcut follows a rebinding.
- `⌃/` / `Alt+/` shows or hides Quick Chat on an Anima chat route, focuses the
  chat input, and lets transparent outer window regions pass clicks through.
- `⌃,` / `Alt+,` opens PiP on an Anima chat route and closes it again, also
  while another app is focused; it does nothing on other pages.
- Recording a shortcut in settings pauses shortcut handling and persists the new
  binding.
