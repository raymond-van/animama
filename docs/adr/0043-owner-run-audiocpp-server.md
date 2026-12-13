# 0043: Animama connects to an audio.cpp server the owner runs, and never bundles one

- Status: proposed (for owner acceptance with the pull request)
- Recorded: 2026-11-29
- Retrospective: no
- Original decision date: 2026-11-28 (owner decisions D20 and D21 in the
  [specification snapshot](../plans/audiocpp-tts/audiocpp-tts-spec.md), and
  owner approval of the
  [execution plan](../plans/audiocpp-tts/audiocpp-tts-execplan.md) in
  [issue #962](https://github.com/raymond-van/animama/issues/962))
- Decision basis: D20 and D21, and plan decisions P19 and P21.
- Amended: 2026-12-05 with D22 (decision 5) and plan decisions P24 and P25;
  2026-12-07 with D23 (decisions 1, 5 and 6, Consequences) and plan decisions
  P26 (decision 2) and P29 (decision 5).

## Context

[audio.cpp](https://github.com/0xShug0/audio.cpp) runs many text-to-speech
models locally behind one HTTP server, including the Pocket TTS model that
Animama's browser engine runs. Animama can speak through it on desktop and
self-hosted installations.

The stock `audiocpp_server` has no security model, by the maintainer's design
([0xShug0/audio.cpp#1093](https://github.com/0xShug0/audio.cpp/issues/1093),
[#1151](https://github.com/0xShug0/audio.cpp/issues/1151)):

- no authentication, and no Host or Origin check, so a web page can send it
  blind cross-site requests and DNS rebinding gives a page full access;
- request fields that name files on the host, including one that writes files;
- error messages that include host paths.

An optional `bearer_auth` server-frontend module requires a bearer token
(leaving `/health` public), but the upstream release binaries and Docker
images are built without it.

Bundling the server would make Animama responsible for that exposure on every
installation, and would add a native build, signing, staging and size to the
final desktop release.

## Decision

1. **The owner installs the server; Animama connects to it.** Animama never
   bundles, builds or downloads audio.cpp or its models, on any platform
   (D20). On the desktop app it can start and stop the server the owner
   installed (D23, decision 6); otherwise the owner runs it. App Settings → Voice saves the server's address, which must
   be on this computer: `localhost`, a loopback address, or
   `host.docker.internal` from Compose. Only the backend talks to the server;
   the browser never does.
2. **An optional token for a protected server** (D21). A server built with
   `bearer_auth` gets its token from the desktop vault or, on self-hosted web,
   the backend's environment. It is sent only to the origin it was saved for,
   and is never logged, returned to the browser or stored in the database.
   The guide explains that a server without one is open to any program or
   web page on this computer, and how to require one.
3. **No file paths cross the boundary** (P21). Requests name voices only by
   validated name or carry a reference recording inline, and accept only
   option types that cannot name a file. The server's error text never reaches
   the browser: the backend maps each failure to an `audiocpp_*` code and logs
   only the code and HTTP status.
4. **Pocket TTS keeps its browser engine.** When the server has a Pocket model,
   the Pocket choice speaks through it, and any reply the server cannot finish
   is spoken by the browser engine instead.
5. **The desktop app writes the server's config in the owner's models
   folder** (D22, revised by P29). **Start server** (decision 6) matches the
   folder's `.gguf` files to the family table, writes `animama-tts.json` with
   loopback-only settings (`127.0.0.1`, a free port other than 8080, never
   `--cors-origins`, `--ui-management` or another host), and **Copy Pocket
   voices** copies Animama's Pocket voices into `embeddings/` beside a Pocket
   model, verifying each file's pinned size and SHA-256. It writes nothing
   else there and replaces an existing config or a different voice file only
   after the owner agrees. The folder's path stays in the desktop main
   process, which hands it to a frozen-runtime command (P24); the renderer
   gets only file names relative to it, and the backend and logs never get it
   (P25). The separate **Make a config** step was removed (P29): an owner who
   runs the server themselves, and every self-hosted installation, writes the
   config by hand from the guide and uses the voice command.
6. **The desktop app can run the owner's server while it is open** (D23).
   App Settings → Voice → audio.cpp → **Start server**:
   - **Inputs:** the owner's `audiocpp_server`, found where Homebrew or
     `PATH` put it or chosen through the native picker, and the models folder
     from decision 5.
   - **What one Start does:** writes the config if there is none, asking before
     replacing one that names other models. It then starts the server and
     saves its address.
   - **Loopback only:** the command line forces `--host 127.0.0.1`, an
     Animama-chosen `--port`, the owner's `--backend`, `--no-ui` and an empty
     `--cors-origins`, whatever the config says.
   - **No config that opens more:** the command line cannot turn off a
     config's model management, so Animama never starts a config that sets the
     WebUI, its management, CORS, an extra listener or a models root. Start
     asks to replace it; Start with Animama fails with `config_unsafe`.
   - **Lifetime:** the server stops on **Stop server** or when Animama quits.
     On Windows it runs inside the process guard's job, so it cannot outlive
     the app. **Start with Animama** starts it again at the next launch.
   - **Token:** each start passes a fresh random `AUDIOCPP_BEARER_AUTH_TOKEN`.
     If the server then refuses an unauthenticated request, it has
     `bearer_auth`, and the vault keeps that token for its origin.
   - **What leaves main:** the server's output goes to its own bounded
     `audiocpp-server.log` in the profile's logs folder. The renderer gets a
     state, a code, the port, the program's folder and the models folder's
     name.

## Consequences

- The owner installs, runs and updates audio.cpp, and adds its models, by
  following the [guide](../backend/operations/local-models.md#run-an-audiocpp-server).
  On the desktop app Animama writes the config for the models it recognizes;
  other models need the hand-written config.
  The macOS release is not notarized, so its first run needs the owner's
  approval.
- Requiring a token needs a source build with the server frontends; Animama
  cannot require one.
- While the desktop app runs a server without `bearer_auth` (release and
  Homebrew builds), any program or web page on this computer can use it until
  Animama stops it or quits. That exposure is Animama's, and settings say so
  while it runs. The owner's own installation spares the release the native
  build, signing and size that bundling would add.
- Animama targets the server API of audio.cpp v0.9.6 and later releases that
  keep it. A server it does not understand reports a clear reason.
- Hosted Animama offers no audio.cpp voice; its chat-turn services return no
  audio.cpp port.

## Alternatives considered

- **Bundle and start the server inside the desktop app.** Rejected for the
  security reasons above and the release work it adds.
- **In-app model downloads** (D5). Superseded with bundling: the owner manages
  the server's models with audio.cpp's own tools.
