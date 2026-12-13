# Local voices through an audio.cpp server

Status: Agreed
Owner decision: Agreed by the owner on 2026-11-27 (D1–D19) and revised on
2026-11-28, when the owner chose a separately run audio.cpp server over a
bundled engine (D20, D21). Superseded decisions are marked below.

Authoritative source: parent issue
[#962](https://github.com/raymond-van/animama/issues/962), published on
2026-11-28T16:33:40Z from this file at `c228c2e58`. This file is that snapshot;
refresh it from the issue before resuming.

## Problem and intended users

Animama's only local voice is Pocket TTS. It runs in the browser on one CPU
thread, because the app is not cross-origin isolated, so it is slow on weaker
machines: on Apple Silicon efficiency cores it reached 0.51× real time
(#901), and weaker Windows PCs are expected to fare worse. Every other voice
(ElevenLabs, Gemini) needs a cloud key.

[audio.cpp](https://github.com/0xShug0/audio.cpp) is an Apache-2.0 native
speech engine built on ggml, with an OpenAI-style HTTP server and 63
text-to-speech model families in v0.9.6. Run through it, Pocket was about 14×
real time on an M5 GPU and 3.6× on four CPU threads. A listening bake-off on
2026-11-27 (Pocket, Phonon 31M, Kokoro 82M, Ming 3.0, Qwen3-TTS 1.7B
CustomVoice and BreezeTTS 2) found no model clearly better than the others, so
Animama lets people choose among audio.cpp's models instead of recommending
one.

Animama does not ship audio.cpp. The owner runs an audio.cpp server on the same
computer, and Animama connects to it. The audio.cpp server has no security
model of its own: its maintainer leaves authentication to a gateway or an
optional `bearer_auth` server module. A server Animama started silently on
every installation would make Animama responsible for that exposure, and
bundling would add an engine build, signing, staging and licence review to the
final desktop release. A separately run server avoids all of that. Most of the
slowness concern was about Windows, which could only ever use a separately run
server.

This serves the installation owner of the desktop app (macOS and Windows) and
of self-hosted web who chooses to run an audio.cpp server. The hosted
composition is not affected.

## Goals, scope and non-goals

Include:

- An **audio.cpp server** setting: the address of a server the owner runs on
  this computer, and an optional access token.
- A new **audio.cpp** text-to-speech provider: the owner picks one of the
  server's models and a voice per Anima.
- Pocket TTS spoken through the owner's server when that server serves Pocket,
  falling back to today's in-browser Pocket. Pocket stays one choice and the
  default local voice.
- Guidance for running an audio.cpp server safely, and a command that installs
  Animama's Pocket voices on it.

Exclude:

- Shipping, building, launching or supervising audio.cpp, and any change to the
  desktop runtime's native components, size or notices.
- Downloading or removing audio.cpp models in Animama. The owner manages the
  server's models with audio.cpp's own tools.
- audio.cpp servers on another computer.
- A recommended or default audio.cpp model, and any speed test or blocking of
  slow models.
- Audio tags for audio.cpp voices, and emotion for models outside the
  confirmed-style list (R6).
- Per-emotion Pocket voice catalogs through the server.
- audio.cpp speech recognition. Parakeet and SenseVoice stay as they are.
- The hosted composition and Animama Cloud.

## Required behavior

### R1 — The owner's audio.cpp server

- The owner can enter the address of an audio.cpp server on this computer:
  `localhost`, a loopback address, or `host.docker.internal` from Compose. An
  address on another computer is refused, as for owner model connections in
  [local models](../../backend/operations/local-models.md).
- The owner can also give an access token. When set, Animama sends it as
  `Authorization: Bearer <token>` on every request to that server, and to no
  other destination. It is stored like other provider keys: in the desktop
  vault on desktop and in the server environment on self-host, never in the
  database, and never sent to the browser or logged.
- The settings show whether the server is reachable, its audio.cpp version and
  its text-to-speech models, and link to the guidance, which explains that a
  server without a token can be used by any website open in the browser while
  it runs.
- Only the backend connects to the server. The browser never does.
- With no server set, the audio.cpp provider is not offered and Pocket runs in
  the browser, as today.

### R2 — Pocket TTS through the server

- When the owner's server serves a Pocket model, the Pocket TTS choice speaks
  through it. There is no separate "server Pocket" choice. If the server has
  more than one Pocket model, the owner chooses which.
- Pocket's built-in voices sound the same through the server as in the browser.
- Voice clones made in the app work through the server.
- A Pocket voice the server cannot use is spoken by the in-browser engine in
  the same voice. Examples: a built-in voice not installed on the server, a
  clone saved by an earlier release, or a legacy per-Anima catalog.
- If the server is unreachable, rejects the token, or fails during a reply,
  Pocket speaks through the in-browser engine. No reply goes silent because the
  server failed.

### R3 — The audio.cpp provider

- "audio.cpp" is a text-to-speech provider beside Pocket TTS, ElevenLabs,
  Gemini and browser speech, in the voice settings and per Anima. It is offered
  only while an audio.cpp server is set.
- Per Anima, the owner picks one of the server's text-to-speech models and one
  of its voices (R5). Pocket models are left out, since Pocket has its own
  choice.
- Speech is synthesized as the reply arrives and plays with lip-sync, like
  Gemini's, whatever sample rate or channel count the model produces. A model
  that does not stream speaks each sentence once it is generated.
- Speech text drops emoji and every audio tag before it is sent, so no tag is
  ever spoken aloud.

### R4 — What the model list shows

- The list is the text-to-speech models the owner's server reports. Animama
  downloads nothing for it.
- For model families Animama knows from audio.cpp's model specs, each entry
  shows the model's name, languages and licence, and its memory use only where
  Animama has measured it (D15). An unknown family shows its server ID and
  still works.
- When the chosen model does not list the conversation language, the voice
  settings warn, as they do for Pocket under a non-English locale (D17).
- Animama recommends no model and never chooses one automatically.

### R5 — Voices

- The owner can choose one of the voices the model offers on that server.
- Where a model can clone, the owner can instead give a recording and its
  transcript. The clone is kept as Voice content and can be equipped per
  Anima, like Pocket's named clones.
- Animama sends a clone's recording inline with each request, never as a file
  path, so the server needs no access to Animama's files.
- A model with neither (one default voice) speaks in that voice.

### R6 — Tone and emotion

- For models Animama recognizes as treating an instruction as delivery style,
  each reply's emotional tone is sent as the same speaking-style sentence
  Gemini receives (for example "Speak in a very happy tone."). The confirmed
  list is Qwen3-TTS 1.7B CustomVoice and BreezeTTS 2.
- Every other model receives plain text, including any model Animama cannot
  identify.
- Adding a model to the confirmed list needs a check like the 2026-11-27
  bake-off: the instruction changes the delivery and not the speaker, and is
  never spoken aloud.
- The chat model writes no audio tags for an audio.cpp voice.

### R7 — Failures and recovery

- An audio.cpp voice that cannot run says why: no server set, server
  unreachable, token missing or rejected, model not on the server, model failed
  to load, not enough memory, server busy, or the stream failed. The reply
  stays visible as text. No other voice is substituted, as
  [ADR 0031](../../adr/0031-offline-speech-engine-is-the-owners-choice.md)
  already rules for offline speech recognition. Pocket's browser fallback (R2)
  is the one exception.
- A model too slow for the machine is still used: its replies start late, and
  the app shows no warning.
- When the server comes back, speech through it resumes without restarting
  Animama.

### R8 — Guidance

- The docs explain how to run an audio.cpp server for Animama on macOS,
  Windows and Linux, and from Compose:
  - safe launch settings: listen on `127.0.0.1` (or Docker's bridge address on
    Linux, never all interfaces), `--no-ui`, and never `--cors-origins` or
    `--ui-management`;
  - how to protect the server with audio.cpp's `bearer_auth` module and a
    token, which needs a build with server frontends, since upstream releases
    and the documented Docker images do not include it;
  - adding models with audio.cpp's own tools and restarting the server;
  - installing Animama's Pocket voices on the server with a provided command;
  - on the desktop app, Start server making the config and Copy Pocket voices
    installing the voices (D22, D23), with the hand-written config and the
    command as the fallback.

## Constraints

- **Security:** Animama connects only to a server on this computer, sends the
  token only to that server's address, and never sends file paths, Animama
  data paths or other credentials. Responses are treated as untrusted:
  sizes and durations are bounded, and malformed audio fails the reply's
  speech only.
- **Exposure is the owner's choice:** a server without a token is open to web
  pages while it runs. Animama does not refuse it, since the owner chose to
  run it; the guidance explains the exposure.
- **No change to what ships:** the desktop runtime's native components,
  licence inventory, notices and size stay unchanged. No new dependency is
  expected; the backend already has `httpx`.
- **Final release:** unaffected. The feature needs no Animama download service,
  so it keeps working after downloads from `downloads.animama.ai` end.
- **Compatibility:** existing voice settings, Pocket voices, saved clones and
  Anima voice choices keep their meaning. Schema changes use forward Alembic
  migrations ([ADR 0035](../../adr/0035-released-schema-changes-use-forward-migrations.md)).
  Anima packages that name an audio.cpp voice import safely on installations
  without that server or model.
- **audio.cpp versions:** Animama targets the server API of audio.cpp v0.9.6
  and later releases that keep it. A server whose version or responses Animama
  does not understand reports a clear reason instead of misbehaving.
- **Evidence limits:** testing is possible only on the owner's M5 Mac (24 GB)
  and a Windows PC. Older or Intel Macs and Linux stay unverified, and the
  release notes say so.

## Acceptance criteria

- [ ] **R1:** an address on this computer is accepted and one on another
      computer is refused. With a token set, every request carries it and no
      other destination receives it; the token is never logged or sent to the
      browser. Evidence: backend tests; desktop vault tests.
- [ ] **R1/R4:** with the owner's server running, the settings show it
      reachable with its version and models, and the warning appears while no
      token is set. Evidence: frontend tests; owner check on the M5.
- [ ] **R2:** with a Pocket model on the server and Animama's voices
      installed there, Pocket TTS speaks through the server and the built-in
      voices sound the same as in-browser Pocket. Evidence: tests that the
      server was used; owner listening check (G1, then G2).
- [ ] **R2/R7:** stopping the server before or during a reply leaves that reply
      spoken by in-browser Pocket, without repeating parts already heard; speech
      through the server resumes after it restarts, without restarting Animama.
      Evidence: backend and frontend tests; owner check.
- [ ] **R2:** a clone made in the app speaks through the server; a voice the
      server lacks is spoken by in-browser Pocket. Evidence: tests; owner check.
- [ ] **R3/R5:** an audio.cpp model on the server speaks an Anima's reply with
      lip-sync in a built-in voice and in a cloned voice, at the model's own
      sample rate. Evidence: backend and frontend tests; owner check.
- [ ] **R6:** Qwen3-TTS 1.7B CustomVoice receives the reply's tone sentence;
      another model receives plain text; no audio tag reaches the server.
      Evidence: backend tests; owner listening check.
- [ ] **R7:** each failure listed in R7 shows its reason and leaves the reply
      visible. Evidence: backend and frontend tests.
- [ ] **R1–R5 on Windows:** the same flow works with an audio.cpp server on the
      Windows PC, from source, recording Pocket's speed there against
      in-browser Pocket. Evidence: owner check with recorded numbers (G3).
- [ ] **Self-host:** a Compose stack reaches a server on the host through
      `host.docker.internal`. Evidence: task-stack check on the M5.
- [ ] The hosted composition is unchanged. Evidence: hosted capability and
      voice tests.
- [ ] The desktop runtime's inventory, notices and size report are unchanged.
      Evidence: staging audit.
- [ ] The guidance (R8) and the voice docs describe the behavior. Evidence:
      review.

## Open questions and decisions

Agreed (owner):

- **D1 (2026-11-26):** desktop and self-host only; no hosted or Cloud changes.
- **D2 (2026-11-26):** the signed release is macOS only. *Revised by D20:* no
  release bundles audio.cpp; every platform uses the owner's server.
- **D3 (2026-11-26):** the 3 December 2026 target does not drive scope.
- **D4 (2026-11-26, reaffirmed 2026-11-27):** Pocket through the engine
  replaces in-browser Pocket, with the browser as fallback; built-in voices
  must sound the same and cloning must work; earlier browser clones may stop
  working through the engine; per-emotion Pocket voices are not supported
  through it. *Revised by D20:* this applies when the owner's server serves
  Pocket; otherwise Pocket stays in the browser.
- **D5 (2026-11-26):** in-app Hugging Face downloads. *Superseded by D20.*
- **D6 (2026-11-26):** no silent substitute voice; Pocket's browser fallback
  is the exception.
- **D7 (2026-11-27):** no model sounded particularly good; Animama offers a
  generic audio.cpp choice and recommends no model.
- **D8 (2026-11-27):** a list of audio.cpp's "supported" streaming models.
  *Superseded by D20:* the list is the owner's server's models.
- **D9 (2026-11-27):** voices are built-in voices plus cloning.
- **D10 (2026-11-27):** tone only to confirmed style models; audio tags removed.
- **D11 (2026-11-27):** an own server on every platform. *Absorbed by D20.*
- **D12 (2026-11-27):** nothing extra for slow models.
- **D13 (2026-11-27):** audio.cpp is a provider beside the existing ones, with
  model and voice chosen per Anima; Pocket stays out of the generic list.
- **D14 (2026-11-27):** TTS is served through audio.cpp's server.
- **D15 (2026-11-27):** memory use is shown only where Animama has measured it.
- **D16 (2026-11-27):** removing downloaded models. *Superseded by D20.*
- **D17 (2026-11-27):** warn when a model does not list the conversation
  language.
- **D18 (2026-11-27):** ship Pocket's GGUF in the signed app. *Superseded by
  D20.*
- **D19 (2026-11-27):** an own server replaces the bundled engine.
  *Superseded by D20.*
- **D20 (2026-11-28):** Animama does not bundle audio.cpp. The owner runs an
  audio.cpp server separately and Animama connects to it, on every platform.
- **D21 (2026-11-28, with D20):** an optional access token for the owner's
  server, sent as a bearer token, for servers protected with audio.cpp's
  `bearer_auth` module.
- **D22 (2026-12-05):** on the desktop app, Animama can make the server's
  config. The owner picks their audio.cpp models folder with the system's
  folder picker; Animama matches its `.gguf` files to the family table, writes
  `animama-tts.json` there with loopback-only settings, and can copy
  Animama's Pocket voices into `embeddings/` beside a Pocket model. It writes
  nothing else in that folder, and replaces an existing config or a different
  voice file only after asking. It still never starts, builds or downloads
  audio.cpp or its models (D20). Self-hosted installations keep the guide and
  the voice command. audio.cpp cannot take a finished Pocket voice inline (only
  a preset in `embeddings/`, a host path, or clone audio), so the copy stays
  necessary. Revised 2026-12-07 (plan P29): the separate Make a config step
  was removed. Start server (D23) writes the config in the models folder the
  owner chose, Copy Pocket voices sits beside it, and an owner who runs the
  server themselves writes the config by hand from the guide.
- **D23 (2026-12-07, revises D20 for the desktop app):** the desktop app can
  start and stop the audio.cpp server the owner installed. The owner picks
  their `audiocpp_server` (found automatically when Homebrew installed it) and
  their models folder, and one **Start server** writes the config if there is
  none, starts the server on `127.0.0.1` and saves its address. Animama still
  never bundles, builds or downloads audio.cpp or its models. Owner-run servers
  and self-hosted installations keep the address form. While Animama runs a
  server, the server's lack of access control is Animama's exposure, so the
  server runs only while Animama is open. Phase 8 of the plan carries the
  details still open (start on demand or with the app, the token, the server's
  log).

Open, to settle in planning or a bounded research task:

- **Q1 — Pocket parity:** whether the app's `english_2026-04` voice states
  sound the same through audio.cpp's Pocket GGUF. The GGUF carries no
  checkpoint metadata. This blocks R2's "sound the same".
- **Q2 — Pocket voices on the server:** install Animama's voice-state files in
  the server's Pocket package with a command, or send each built-in voice's
  source recording inline and let the server clone it, if that sounds the same.
- **Q3 — Clone transcripts:** typed by the owner or transcribed by the app's
  speech recognition, and the recording length each model expects.
- **Q4 — Model identity and sample rate:** the server reports a model's family
  but not its variant or sample rate. How Animama tells Qwen3-TTS CustomVoice
  from Base (for R6) and learns each model's output rate.
- **Q5 — GPU sharing:** avatar frame rate while a model speaks on the same GPU.
- **Q6 — Compose reach:** whether `host.docker.internal` reaches a server bound
  to `127.0.0.1` on the macOS Docker runtimes in use, and the Linux bind
  guidance.

Evidence and history: the agreed discovery brief, the 2026-11-24 benchmark and
the 2026-11-27 bake-off (results, scripts and a private listening page) are
retained by the maintainer. A read-only review of audio.cpp v0.9.6's server
(2026-11-27) found no authentication, Host or Origin check, request bodies
parsed as JSON whatever their declared type, and file-path inputs, one of which
writes a file. Its maintainer describes the server as having no security model
by design
([0xShug0/audio.cpp#1093](https://github.com/0xShug0/audio.cpp/issues/1093),
[0xShug0/audio.cpp#1151](https://github.com/0xShug0/audio.cpp/issues/1151)),
and an optional `bearer_auth` module was merged in
[0xShug0/audio.cpp-server-frontends#2](https://github.com/0xShug0/audio.cpp-server-frontends/pull/2).

## Spec

Parent issue [#962](https://github.com/raymond-van/animama/issues/962); this
file is its snapshot.

## ExecPlan

[audiocpp-tts-execplan.md](audiocpp-tts-execplan.md): required for
cross-cutting backend, frontend and desktop work with security and playback
risk.

## Delivery links

None yet. Related: #901 (slow Pocket playback), #128 (Pocket multi-threading,
closed as not planned).
