# Local voices through an audio.cpp server: execution plan

Status: Approved by the owner on 2026-11-28 ("Approved, implement"). In
progress.

Source agreement: [spec](audiocpp-tts-spec.md), agreed by the owner on
2026-11-27 (D1–D19) and revised on 2026-11-28 (D20–D21: a separately run
audio.cpp server, no bundled engine). Published as parent issue
[#962](https://github.com/raymond-van/animama/issues/962) on
2026-11-28T16:33:40Z from the snapshot at `c228c2e58`; the issue is
authoritative.

Authorized scope: the whole plan, Phases 1–6, by the owner's approval on
2026-11-28. Phase 7 (D22) was added on 2026-12-05 with the owner's approval
to widen PR #979; Phase 8 (D23) was accepted with Q8.1–Q8.6 on 2026-12-07.
Since P28, Phases 7 and 8 are on a pull request stacked on #979.
Explicit gates, preserved unless the owner changes them:

- **G1 — Pocket parity listening (owner, after Phase 1, before Phase 5).**
- **G2 — acceptance on the M5 (owner, after the final integration review):**
  a desktop build from this branch with a real audio.cpp server. Expected
  behaviour to know: a server that hangs rather than stops keeps a Pocket
  reply silent for up to 120 s while it streams, or up to 300 s for a sentence
  spoken whole (the first reply after the backend starts, and `offline`
  models), before the browser takes over; and a part whose audio partly arrived
  is spoken again from its start.
- **G3 — Windows check (owner):** the same flow on the Windows PC from source.
- **Downloads:** every new download (the audio.cpp source archive and its
  server-frontends module for the Phase 1 build, any model file) is named with
  its source and size and approved before it runs, unless `/implement`
  approves a list.
- **Electron windows:** the agent asks before driving a real Electron window.

Exact-candidate merge approval stays separate. The final desktop release is
unaffected: the desktop runtime ships no part of audio.cpp.

Planning baseline: `origin/main` at `a9834ae96`; branch
`feat/audiocpp-own-server`, pushed with the spec and plan at `c228c2e58`; code
survey at `4ba6db1c5`. Drafts for a bundled engine are history, not inputs.

## Purpose and context

After this plan, an installation owner who runs an audio.cpp server on the same
computer can give Animama its address and an optional token. Animama then
offers an **audio.cpp** voice: the owner picks one of the server's models and a
voice per Anima, including a voice cloned from a recording, and replies stream
from the server with lip-sync at the model's own sample rate. When that server
serves Pocket, Pocket TTS speaks through it, much faster than the
single-threaded browser engine, which remains the fallback. Animama ships,
downloads and launches nothing of audio.cpp (Phase 8 later lets the desktop
app start the server the owner installed, D23). Hosted compositions are
unchanged.

Ownership and boundaries:

- **Backend** (`src/backend/animama/`): the server setting and token, the
  audio.cpp client, model and voice discovery, family metadata, the
  finalized-speech provider and Pocket's server mode.
- **Frontend** (`src/frontend/web/`, `src/frontend/packages/`): provider choice,
  the server settings, per-Anima voices, clones, playback at the server's
  sample rate, lip-sync and the browser Pocket fallback. The generated client
  is regenerated offline, never hand-edited.
- **Desktop** (`src/frontend/desktop/`): only the token's vault entry and its
  field in the credentials panel. No process, runtime or packaging change.
  (Phases 7 and 8 later add the config maker and the managed server.)
- **Rules:**
  - Only the backend talks to the server, and only on this computer.
  - The token goes only to the configured server's origin, never to the
    browser, the database or a log.
  - No request names a file path. Clones go inline; built-in voices go by name.
  - Server responses are untrusted input: bounded and validated.
  - No Cloud change (D1). A hosted composition supplies no audio.cpp port and
    reports no audio.cpp capability.

## Progress

- [x] Phase 1, contract proofs (light): done 2026-11-28, `4f5464054`.
- [x] Gate G1, Pocket parity listening: passed 2026-11-29.
- [x] Phase 2, setting, token and client (high): 2026-11-28, `686543d74`.
- [x] Phase 3, finalized-speech provider (high): 2026-11-28, `0278651c1`.
- [x] Phase 4, voice in the app (high): 2026-11-28, `7c7834b34`.
- [x] Phase 5, Pocket through the server (high): 2026-11-29, `ef2a5c899`.
- [x] Phase 6, guidance, docs and ADR (light): done 2026-11-29.
- [x] Final integration review and full suite: passed 2026-11-29.
- [x] Phase 7, Make a config, D22 (high): 2026-12-05, `64809188b`; its
      settings step was removed by P29 on 2026-12-07.
- [x] Phase 8, Start server, D23 (high): 2026-12-07, `2b8354ec1`; the 0.9.7
      contract test waits for the owner.
- [x] P28 split and trims; P29 Make a config removed: 2026-12-07.
- [ ] Gate G2: acceptance on the M5 (owner).
- [ ] Gate G3: Windows check (owner).

## Surprises & Discoveries

**audio.cpp server (v0.9.6 source and Phase 1 runs; 0.9.7 where named):**

- **No security model, by design:** no authentication, Host or Origin check,
  and `POST /v1/audio/speech` parses JSON whatever the Content-Type, so a web
  page can send blind cross-site requests and DNS rebinding gives full access.
  The maintainer leaves security to a gateway
  ([0xShug0/audio.cpp#1093](https://github.com/0xShug0/audio.cpp/issues/1093),
  [#1151](https://github.com/0xShug0/audio.cpp/issues/1151)).
- **Optional `bearer_auth`**
  ([0xShug0/audio.cpp-server-frontends#2](https://github.com/0xShug0/audio.cpp-server-frontends/pull/2),
  merged 2026-10-26): `Authorization: Bearer` with
  `AUDIOCPP_BEARER_AUTH_TOKEN`, 401 or 403, `GET /health` public. Release,
  Docker and Homebrew builds lack it. v0.9.6 pins frontends `070e695`, before
  the module; frontends `fba668d43` builds unchanged, and the token never
  reached the server log.
- **Path inputs:** requests may name server paths (`voice_ref` strings or
  `type: path`, `voice_embedding_file`, `noise_file`, and
  `export_voice_state_file`, which writes one), and option types include
  `path_list` and `audio_path_list`. A `voice` with `../` read a file outside
  `embeddings/`. Animama sends none of these (P3, P5).
- **Discovery:** `/health` (version, revision, backend, model count);
  `/v1/models` (`id`, `family`, `task`, `mode`, `loaded`, `configured`, `path`;
  `?include_params=true` adds request parameters, with the `voice_id` enum);
  `/v1/audio/voices?model=` (presets, package `embeddings/` voices unless the
  path is a GGUF file, `voice_dir` WAVs). No spec declares an output rate.
  Ming 3.0 Audio Tiny names 6 of its 484 voices in Chinese.
- **Audio:** SSE `speech.audio.delta` (base64 PCM16), `speech.audio.done`,
  `[DONE]` or an `error` event; raw PCM ends silently on error. PCM16 LE at the
  native rate with no rate field; a non-streamed WAV carries it, even from a
  streaming model. Pocket and Kokoro are 24 kHz, Ming 3.0 44.1 kHz, all mono.
- **Errors:** an unknown model, a failed load and streaming an `offline` model
  are 500; memory refusal and busy 503; invalid requests 400. A missing Pocket
  voice is a 200 stream with one `error` event naming the host path.
- **Concurrency:** one request per model; a second waited and succeeded
  despite a short `busy_timeout_ms` (P22). Closing a stream frees the model
  (the next request finished in 0.09 s).
- **Models** come from a JSON config; adding one needs a restart.
- **Pocket voices:** one voice source per request; a name maps to
  `embeddings/<name>.safetensors`; a `voice_ref` WAV (at most 5 MiB) is cloned
  and cached per session; `reference_text` is ignored. Upstream packages ship
  only `alba` and `cosette`; Animama's 38 voices use the same layout.
- **Releases:** the macOS release targets macOS 13.3, is ad-hoc signed and not
  notarized, and leaves `ENGINE_ENABLE_NATIVE_CPU` on. `brew install audio-cpp`
  builds 0.9.7 with Metal and puts `audiocpp_server` and
  `audiocpp_model_manager` on `PATH`. In 0.9.7 the command-line `--host`,
  `--port` and `--no-ui` override the config, and `--help` prints the line
  Animama's probe looks for.

**Phase 1 measurements (M5):**

- **Parity (Q1):** with the same voice file the server was within 0.3–6.3 %
  of the app's median pitch, 1.3–3.9 % of its spectral centroid and 4 % of its
  length, and transcripts matched. G1 confirmed it by ear.
- **Route (Q2):** cloning `clara` from her recording drifted further (pitch
  8 % lower, centroid 10 % darker), so P13 installs voice files.
- **GPU (Q5):** the avatar ran 122.8 fps idle, 121.2 fps during Qwen3-TTS 1.7B
  CustomVoice and 119.6 fps during Pocket; weaker GPUs are unverified.
- **Compose (Q6):** on OrbStack, `host.docker.internal` reached a host server
  bound to `127.0.0.1`.

**Code facts:**

- The browser's zod request validation rejects new dispatch values until the
  client is regenerated.
- **httpx decodes before a byte cap:** a declared content encoding is decoded
  inside `aiter_bytes()`, so a few hundred bytes of brotli or stacked gzip can
  become hundreds of MiB. The client asks for `identity`, refuses encoded
  replies unread and reads `aiter_raw()`.
- **Mock replies arrive pre-read:** a plain `MockTransport` skips the real
  read path, so the fake server streams (`StreamedTransport`).
- **A timeout cannot span an async generator's yields:** the stream bounds each
  wait with `asyncio.wait_for`.
- The runtime voice projection listed only a clone's `.bin` catalog; it now
  carries `has_engine_reference`.
- A disabled TanStack query keeps its data, so a section can show a forgotten
  server's models unless it checks that a server is set.
- `pnpm -s desktop:test` fails without a reason (the silent flag reaches the
  packaging probe's nested pnpm); run it without `-s`.
- Since Phase 7 the voice script loads the backend's domain package: stock
  macOS Python 3.9 stops at import; 3.12.13 and 3.15 work; 3.11, the stated
  minimum, is untried.
- PowerShell also ends a single-quoted string at U+2018–U+201B, so quoting
  doubles each of them.

## Decision Log

Spec decisions D1–D21 are in the
[spec](audiocpp-tts-spec.md#open-questions-and-decisions), with D22 (Phase 7)
and D23 (Phase 8) added later. Planning decisions (proposed in this plan; the
owner's approval of the plan accepts them):

- **P1 — storage.** Migration `0005_audiocpp_server` adds a single-row
  `audiocpp_server_settings` table: `base_url` (required) and
  `pocket_model_id` (nullable). The URL must pass `normalize_base_url`, contain
  no whitespace or control characters, name a DNS host or IP address and pass
  `is_this_computer(canonical_origin(url))`, or it is refused with a clear
  code. `DELETE /v1/audiocpp/server` removes the row, turning the feature off.
- **P2 — the token is a managed credential (revised in Phase 2).**
  `ANIMAMA_CONNECTION_AUDIOCPP_API_KEY`, in the web search key's managed
  namespace, so the desktop vault stores it with its origin
  (`ANIMAMA_CONNECTION_AUDIOCPP_ORIGIN`) with no vault code change; a
  self-hosted operator sets both. It is sent only when `key_refusal` finds the
  saved address has exactly that origin, never logged or returned (the API
  reports `configured`, `not_set`, `other_address` or `no_origin`), and no
  owner model connection may name it (their ids are `c_<hex>`).
- **P3 — client.** `adapters/voice/audiocpp_client.py`, an httpx client for
  `/health`, `/v1/models`, `/v1/audio/voices` and SSE `/v1/audio/speech`: a
  bearer token when set; no environment proxies or redirects; its own
  deadlines (P22), 5 s per discovery exchange and 300 s per speech segment,
  request to last byte; uncompressed replies only, refused unread otherwise
  (both revised in Phase 2); SSE parsed into PCM16 chunks, done and error;
  every response bounded (lists by count and size, audio by 2 minutes and
  bytes, event lines, events per segment, error bodies to 64 KiB); failures
  mapped to P7 codes. It never sends a path-valued field: request fields and
  option names are allowlisted, voice, template and language values must be
  names, and a unit test checks every body against the allowlist.
- **P4 — family metadata.** `scripts/models/audiocpp_families.py`
  (`generate`/`check`) writes `resources/audiocpp-families.v1.json` (schema
  `animama-audiocpp-families/1`) from audio.cpp v0.9.6's model specs and
  licence table: per family the display name, languages, licence (name,
  commercial use yes/no/conditional/unclear, link), clone support (a `clone`
  task or a TTS `speaker_reference` capability), whether cloning needs
  `reference_text`, built-in voice IDs, `confirmed_style` variants (Qwen3-TTS
  1.7B CustomVoice, BreezeTTS 2), variants that take no voice (Qwen3-TTS 1.7B
  VoiceDesign) and `measured_memory_gb` from the 2026-11-27 bake-off (D15). An
  unknown family gets plain text, no memory, only its built-in voices and no
  clones (revised in Phase 3).
- **P5 — model identity and rate (Q4; settled in Phases 1 and 2).**
  - **Rate and channels:** a run's first segment on an uncached model is
    requested as a WAV, whose format is cached per server version, model ID and
    file name; later segments stream. No separate probe (one took 19 s on Ming
    3.0).
  - **Variant for R6:** `qwen3_tts` with a file name containing
    `1.7b-customvoice`, or `breeze_tts` with `breeze-tts-2`, and only when the
    model accepts `instruct`; anything else gets plain text.
  - **Memory (D15):** shown only for the exact file measured.
  - **Options:** only `voice_id`, `template_name`, `language`, `instruct`,
    `max_tokens` and `max_frames`, and only when the model lists them (the
    server refuses unknown options). Discovery keeps only parameter types that
    never name a path (`bool`, `int`, `float`, `string`, `enum`,
    `string_list`, `float_list`). A built-in voice ID may use any script but
    no separator or `..`; a file-backed (Pocket) voice name stays ASCII.
  - **Voices:** built-in voices come from the `voice_id` enum and go as the
    `voice_id` option (Ming 3.0 also needs `template_name=ip`); Pocket's
    installed voices go by `voice` name. Voices `/v1/audio/voices` lists are
    offered, and sent as `voice`, only to families the table marks as cloning,
    because the server turns a listed file into a cloning reference that other
    models ignore. A refused voice ends in a `tts.error`, never another voice.
- **P6 — routes and capability.** `GET /v1/audiocpp` (set, reachable, version,
  Pocket model, reason); `PUT /v1/audiocpp/server` sets the address and Pocket
  model, `DELETE` clears both; `GET /v1/audiocpp/models` (enriched from P4,
  Pocket models separate) and `GET /v1/audiocpp/models/{id}/voices`. A
  local-only `audiocpp_tts` capability (`configured`, `reachable`,
  `pocket_ready`, `reason`) is read per request with a short cache keyed by
  address and credential generation; any discovery failure becomes a reason,
  never an error. Hosted admission refuses it, like `gemini_tts` (Phase 4).
  The routes have disposition `local` in `product_http/inventory.py`, so
  `contracts/runtime-capabilities/hosted.json` is unchanged (revised in Phase
  2). `local-http` goes to 28.0.0 once for the PR, with `runtime-contracts`
  0.28.0.
- **P7 — error codes.** `audiocpp_server_not_set`,
  `audiocpp_server_unreachable`, `audiocpp_unauthorized` (401/403),
  `audiocpp_model_missing`, `audiocpp_model_failed`,
  `audiocpp_insufficient_memory`, `audiocpp_busy`, `audiocpp_stream_failed`,
  `audiocpp_voice_missing` (a voice the server lacks, or no usable clone),
  `audiocpp_model_not_chosen` and `audiocpp_stream_setup_failed` (Phase 3),
  `audiocpp_unsupported_server` (unrecognised responses), and Pocket's
  `pocket_voice_not_on_server`. Transport rule (Phase 2): a refused connection
  is `audiocpp_server_unreachable`, no answer within the deadline
  `audiocpp_busy`, and any failure after a speech reply began
  `audiocpp_stream_failed`.
- **P8 — native sample rate in the frames.** Frames declare
  `output_format: pcm_<rate>`, mono s16le. The backend downmixes stereo and
  frames and pads silence at the run's rate; the browser plays each run at its
  declared rate. Gemini stays `pcm_24000` with unchanged golden frames. No
  resampling dependency.
- **P9 — providers.** `audiocpp` is a finalized-speech provider, through a
  provider descriptor in `FinalizedTtsStreamBootstrap` and an optional
  `ChatTurnServices.audiocpp_speech` port (`None` for hosted). Pocket's server
  mode uses `transport: "server"` with the voice the browser resolved, which
  the backend validates. The chat model writes no audio tags for either. A
  non-streaming model is called per segment and its WAV framed the same way.
- **P10 — speech text.** audio.cpp models get `strip_audio_tags` on the
  emoji-free text. Pocket's server mode gets a Python port of
  `spellOutEnglish(stripTags(text))`, checked by a fixture both sides run
  (`tests/fixtures/pocket-speech-text-cases.json`). `part_text` is exactly the
  text spoken.
- **P11 — per-Anima storage.** `speech.audiocpp = {model_id, voice: {kind:
  "builtin", id} | {kind: "clone"}}` in Anima preferences; no migration. A
  clone uses the existing voice slot; switching provider asks before unbinding
  a clone of the other codec, which stays in the library. audio.cpp choices
  are not exported, so an imported Anima falls back to the importer's defaults.
- **P12 — clone references (R5, Q3).** A saved clone also stores a WAV
  reference (mono 16-bit, at most 15 s and 5 MiB, role `engine_reference`).
  Pocket clones keep codec `pocket-tts-catalog-v1` with the role optional.
  audio.cpp clones use codec `audiocpp-reference-v1` with `source_sample`,
  `engine_reference` and a typed `reference_transcript`, required when P4 says
  the model needs one. Recordings of 5–15 s are recommended and longer ones
  trimmed; no automatic transcription. Older clones have no reference and use
  browser Pocket (D4). Library and package export leave out audio.cpp clones
  and strip `engine_reference`.
- **P13 — Pocket voices on the server (Q2; settled in Phase 1).** Built-in
  voices are installed on the server and requested by name:
  `scripts/models/audiocpp_pocket_voices.py install --package-dir <Pocket
  package>` copies Animama's core and downloaded voices into
  `embeddings/<id>.safetensors`. Inline source recordings were rejected (their
  clones drifted further). A voice the server lacks fails inside the stream;
  Animama maps it to `pocket_voice_not_on_server`, that reply falls back to
  browser Pocket and the session remembers the voice, since a GGUF model path
  cannot list installed voices.
- **P14 — settings placement.** App Settings → Voice holds the provider
  option and an "audio.cpp server" section: address, token (a field on
  desktop, the variable names on self-host), status and version, the Pocket
  model choice, the model list with family facts and the language notice, the
  no-token warning (removed by P26) and a guide link. The Anima's Voice
  section holds model and voice pickers and audio.cpp clones. Setup and Create
  Anima are unchanged, as for Gemini. App Settings never rewrites a saved
  `audiocpp` choice while the server is briefly unreachable.
- **P15 — mid-reply Pocket fallback.** When the server fails during a reply,
  browser Pocket speaks from the first part whose audio did not arrive, without
  repeating earlier parts. While server mode is healthy, the browser engine is
  not warmed up.
- **P16 — tests.** Unit tests use a fake server (`tests/audiocpp_support.py`).
  The live contract test (`tests/live/test_audiocpp_contract.py`) runs only
  when `ANIMAMA_TEST_AUDIOCPP_SERVER_URL` (and optionally
  `ANIMAMA_TEST_AUDIOCPP_TOKEN`) is set; the suite's environment scrub keeps
  only `ANIMAMA_TEST_*` names. Browser checks run on a task stack with a server
  at `host.docker.internal`.
- **P17 — check cadence (owner direction, 2026-11-03).** Each phase runs the
  checks its changes affect, rerun by a checks subagent for high-risk phases.
  The full pre-push suite runs once on the final candidate, after asking the
  owner, and every phase records it as unrun. This replaces SDLC's per-phase
  full suite for this plan.
- **P18 — no sample playback** for audio.cpp voices; a possible follow-up.
- **P19 — ADR 0043** records connecting to an owner-run server instead of
  bundling one, and why (no upstream security model, release scope), with the
  token and no-path rules.
- **P20 — one branch and PR:** `feat/audiocpp-own-server`.
- **P21 — server error text never reaches the browser (Phase 1).** It names
  host file paths, so the backend maps errors to P7 codes and logs only the
  code and HTTP status.
- **P22 — the client never relies on the server's busy answer (Phase 1).** A
  second request to a busy model waited and succeeded despite a short
  `busy_timeout_ms`, so the client keeps its own timeouts; `audiocpp_busy`
  stays for a 503 if one arrives.
- **P23 — every composition's chat-turn services name the audio.cpp port
  (Phase 3).** `ChatTurnServices.audiocpp_speech` is part of the shared
  contract, and the shared dispatch accepts `provider: "audiocpp"` everywhere.
  A composition without audio.cpp returns `None`, so such a turn has no speech
  frames. When the hosted composition adopts this contract at its next repin,
  it must add `audiocpp_speech` returning `None`, or a hosted `audiocpp` turn
  fails inside the stream. Since Phase 5 a `pocket_tts` turn with
  `transport: "server"` reads the port too (`product_http/chat/stream.py`).
  Cloud is not changed in this plan (D1).
- **P24 — one implementation for the config and the voice copy (Phase 7).**
  `src/backend/animama/runtime/audiocpp_setup.py`, standard library only,
  scans a models folder, writes the config and installs Pocket voices. The
  desktop runs it through the frozen backend (`animama-runtime audiocpp-setup
  …`), which carries the family table, the model-asset catalog and the runtime
  manifest that pins the core voices. The voices script imports its copy,
  check and install, so the rules (pinned size and SHA-256 while copying,
  identical files left alone, no overwrite without `--replace`, symlinks
  refused) exist once.
- **P25 — the chosen folder stays in the desktop main process (Phase 7).** The
  native picker runs in main, which passes the path to the child as an
  argument. IPC carries only the owner's choices (backend, replace or not);
  replies carry file names relative to the folder, the port and the config's
  path for the start command (since P29, only file names). Nothing sends the
  path to the backend, and the child prints only codes on failure, so logs
  never hold it.
- **P26 — a shorter audio.cpp settings page (2026-12-07, the owner's
  request).** App Settings no longer warns about a server without a token; the
  guide and ADR 0043 explain the exposure. Start server lists no folder models,
  only files left out and folder problems (Make a config still lists them).
  The Pocket voice copy shows only how many are missing, the button and
  problems. Pocket models are listed under **Models on this server** like the
  rest, and the Pocket choice shows only with several. At the owner's request
  no checks, tests or review ran for this text removal; tests asserting the
  removed text were updated but not run.
- **P27 — a condensed record (2026-12-07, the owner's request).** Per-round
  review findings, revisions and check tables were folded into each phase's
  Outcome; the full record is in git history at
  `06a29f544:docs/plans/audiocpp-tts/audiocpp-tts-execplan.md`.
- **P28 — two pull requests and a smaller diff (2026-12-07, the owner's
  request).** PR #979 (`feat/audiocpp-own-server`) keeps Phases 1–6; Phases 7
  and 8 move to a pull request stacked on it (`feat/audiocpp-start-server`),
  through a revert commit on #979 and its revert on the stacked branch, so no
  published commit is rewritten. The family table is written one family per
  line (the same 63 families; `check` requires the layout). The shared Pocket
  text fixture keeps 47 of its 288 cases, one per rule. Tests whose behaviour a
  kept test at another layer checks, and settings tests that only checked copy
  text, were removed. Main's ADR 0042 (the Linux AppImage) was merged first,
  so this plan's ADR is 0043.
- **P29 — Make a config removed (2026-12-07, the owner's request; revises D22
  and Q8.5).** **Start server** writes the config in the models folder the
  owner chose, and **Copy Pocket voices** sits beside it, through the same
  main-only scan, write and voice copy (P24, P25). **Use a server I run
  myself** keeps only the address form and the guide link; the guide shows a
  hand-written config. The setup IPC channels, preload bridge, picked-folder
  state and start commands are gone.

## Implementation orientation

Backend under `src/backend/animama/`, frontend under `src/frontend/`:

- **Backend:** `adapters/voice/audiocpp_client.py`; `domain/audiocpp.py`;
  `server/audiocpp.py` with `server/routers/` and `server/schemas/`
  `audiocpp.py`; `server/audiocpp_tts_service.py`; `product_http/chat/tts.py`
  (finalized providers); `domain/pocket_speech_text.py`;
  `runtime/audiocpp_setup.py`; `resources/audiocpp-families.v1.json`.
- **Desktop and web:** `desktop/src/main-process/audiocpp/{setup,server}.ts`;
  `web/src/ui/settings/audiocpp/`; `web/src/ui/animas/AudiocppVoiceSection.tsx`;
  `web/src/hooks/{useTtsPlayback,useFinalizedTtsRuntime}.ts`.
- **Scripts and tests:** `scripts/models/audiocpp_{families,pocket_voices}.py`;
  `tests/audiocpp_support.py` (fake server);
  `tests/live/test_audiocpp_contract.py`.

## Phased implementation

Every phase records its checks (command, working directory, result, Git tree),
its commits as `<type>(<scope>)[p#]: …`, and the unrun full suite (P17). Every
new tracked file gets a `licenses/source-review.json` entry, checked by
`python3 scripts/public-release/check_source.py`.

### Phase 1: Server contract proofs

Review tier: light (research plus test-only code); the final integration
review covers it.

Requirements: settles Q1, Q2, Q4, Q5 and Q6 and confirms P3, P5, P8 and P13,
using the upstream v0.9.6 macOS release and the owner's bake-off models, kept
outside the repository.

Scope: Pocket parity for `eve`, `azelma` and `michael` (app, installed voice
files, inline source clones) with a private A/B page for G1; server behaviours
pinned in `tests/live/test_audiocpp_contract.py`; a `bearer_auth` build after
the download is approved; Compose reach; GPU sharing.

Gate G1: the owner confirms the built-in voices sound the same through the
server. If not, Phase 5 stops and the owner decides (for example voices cloned
from their source recordings, or a spec change).

#### Outcome

2026-11-28, `4f5464054` from `c228c2e58`. Only the contract test is tracked;
research scripts stay in the git-ignored `.animama-drafts/audiocpp-phase1/`.
The app side was rendered with `scripts/voices/pocket_onnx.py` (the browser's
ONNX graphs in Python) instead of a browser capture, and `clara` was added as
a fourth voice; results are under Surprises. The contract test passed against
upstream v0.9.6 (token case skipped) and the `bearer_auth` build. A busy 503
is not pinned (P22). G1 passed on 2026-11-29.

### Phase 2: Server setting, token, client and discovery (backend)

Review tier: high risk (credentials, a security boundary, a migration, the API
and shared contracts).

Requirements: R1, R4, R5 (voice lists), R7 (server reasons), D15, D17 data,
D21. Depends on Phase 1.

Scope: storage (P1), the managed token and its desktop delivery (P2), the
client (P3), the family table (P4), discovery with the rate and variant rules
(P5), routes, capability, the regenerated client and the `local-http` bump
(P6), and the fake server (P16).

#### Outcome

2026-11-28, `686543d74` from `4f5464054`: migration revision
`audiocpp_server_20261128`, a 63-family table (18 supported and streaming),
routes mounted only by `create_local_app`. Three review rounds; round 3
passed. Blockers fixed: path-valued options passing the option check;
unbounded reads; unexpected exceptions turning discovery into 500s; memory and
style markers broader than measured; byte caps applied after httpx's content
decoding. Also fixed: deadlines that trickled bytes could outlast, and the
post-reply failure rule (P7). Unrun: the full suite (P17).

### Phase 3: The audio.cpp voice on the finalized-speech path (backend)

Review tier: high risk (shared contracts, chat streaming).

Requirements: R3, R5, R6, R7. Depends on Phase 2.

Scope: a provider descriptor in place of Gemini's constants; the
`audiocpp_speech` port and `server/audiocpp_tts_service.py` (stream or
per-segment WAV, stereo downmix, native-rate frames, an in-flight limit, safe
error text); P9, P10 and the R6 tone; voices checked against the server and
clones sent inline (P12); each R7 reason as a visible `tts.error`.

#### Outcome

2026-11-28, `0278651c1` from `686543d74`. Gemini's frames are unchanged; its
bootstrap warnings now log the exception type and code, since provider text
can name host paths. Three review rounds; round 3 passed. Blockers fixed:
listed voices always failing (one rule now picks `voice_id` or `voice`); an
invalid equipped clone still counting; listed voice files sent to non-cloning
families, which speak their default voice. Round 3 gave VoiceDesign no voices,
counted XTTS v2's `speaker_reference` as cloning and refused clones for
unknown families. Recorded limits: VibeVoice gets only its own voice, and
option-only presets of non-cloning families are not offered. Unrun then: a
whole chat turn against a real server (Phase 4).

### Phase 4: The audio.cpp voice in the app (frontend and desktop vault)

Review tier: high risk (generated client, shared playback, credentials UI).

Requirements: R1 (settings), R3–R7 (UI), D15, D17, P14. Depends on Phases 2
and 3.

Scope: the `audiocpp` provider, never chosen automatically; playback at each
run's declared rate with tagless lip-sync text; the server settings and the
desktop token field (P2); the Anima's model and voice pickers, D17's notice
and audio.cpp clones; strings in five locales; hosted refusal of
`audiocpp_tts`.

#### Outcome

2026-11-28, `7c7834b34` from `0278651c1`. Deviations: the server form sits
under the provider's tab, so `audiocpp` is offered wherever the composition
reports it and a saved choice is never spoken by another voice; an Anima picks
it only while a server is set; the per-run playback mode and the Pocket model
choice moved to Phase 5. Three review rounds. Blockers fixed: another provider
speaking a saved choice; the language notice on descriptive lists; undeletable
audio.cpp clones; a test fake missing `check_server` (the owner accepted that
fix on 2026-11-28 without another recheck). A task-stack check played Kokoro,
Ming 3.0 and a clone at their rates. Unverified: Electron and listening (G2).

### Phase 5: Pocket through the server, with browser fallback

Review tier: high risk (recovery, shared playback). **Needs G1.**

Requirements: R2, D4 as revised, P9, P10, P13, P15. Depends on Phases 2–4.

Scope: Pocket with `transport: "server"` and the spell-out port; legacy
per-Anima catalogs stay in the browser; a clone without a reference or a voice
the server lacks returns `pocket_voice_not_on_server`. The browser uses server
mode when `pocket_ready`, falls back from the first part not received (P15)
and remembers missing voices. Pocket clones store `engine_reference`; the
voices command (P13).

#### Outcome

2026-11-29, `ef2a5c899` from `7c7834b34`, after G1. Every `tts.error` names
`part_index`; the shared fixture had 288 cases (47 since P28). Two review rounds. Blocker
fixed: renaming a Pocket clone deleted its `reference.wav`. Declined: checking
a built-in voice against the Anima's binding (it would change where a stale
voice is made, not which). On a task stack Azelma spoke through the server;
when the server stopped in part 2, the received audio played and the browser
spoke from part 2; a missing voice fell back once. Unverified: a Pocket clone
through a live server, Electron and listening (G2).

### Phase 6: Guidance, documentation and ADR

Review tier: light (documentation); the final integration review covers it.

Requirements: R8 and the spec's documentation acceptance.

Scope: "Run an audio.cpp server" in `docs/backend/operations/local-models.md`
(getting audio.cpp; a minimal config on `127.0.0.1` with a non-default port
and `--no-ui`, never `--cors-origins` or `--ui-management`; restarting after
adding models; `bearer_auth` and the token; Compose and the Linux bridge
address; installing Pocket voices); `voice-and-speech.md`; `voice.md`; ADR
0043 (P19); a release-note entry.

#### Outcome

2026-11-29, from `ef2a5c899`: the guide, backend and frontend docs, ADR 0043
(indexed as proposed) and the voices command in `scripts/models/README.md`.
Deviation: there is no release-notes file, so the entry and its evidence limits
(an M5 Mac only) go in the PR description. Checked by a link and anchor check
and `check_source.py`.

### Phase 7: Make a config from the desktop app

Review tier: high (desktop IPC, writes into a folder the owner picks, a new
frozen-runtime command). Requirement: D22. Depends on Phases 2–6. Starting
revision `8c62f2f80`.

Scope: `runtime/audiocpp_setup.py` (P24), run as `animama-runtime
audiocpp-setup scan|write|voices`, matches each `.gguf` in a picked folder to
one family and writes `animama-tts.json` atomically: `127.0.0.1`, the first
free port from 8091 (never 8080), `metal` on macOS or the owner's `cpu`,
`vulkan` or `cuda`, `lazy_load`, two loaded models, relative paths; it keeps
an existing config unless replacing and refuses links. Main holds the folder
(P25). App Settings gains **Make a config** with a copyable start command.

Gate: G2 gains a step: make a config from the G2 models folder, start the
server with the shown command, and connect.

#### Outcome

2026-12-05, `64809188b`, type fix `c7b3e263b`. Matching uses only the family
table (7 variant markers, 8 measured file names); a scan of the G2 models
folder matched six models. Two review rounds. Blockers fixed: PowerShell
quoting, where a curly apostrophe could break or inject into the copied
command; start-command help that was wrong on macOS and Linux. Full suite after
the owner's go-ahead: `make check-test` failed at mypy and passed after the
type fix, and the frontend, journey and staging steps passed (`web_javascript`
25,551,524 bytes). For G2, pick a privacy-protected models folder (Documents or
an external volume). On 2026-12-07 P29 removed the settings step; Start server
keeps the scan, the config write and the voice copy.

### Phase 8: Start the owner's audio.cpp server from the desktop app (D23)

Review tier: high (a new owned child process, its exposure, desktop IPC, the
settings flow). Requirement: D23. Depends on Phase 7. Starting revision
`c7b3e263b`.

#### Owner decisions

Accepted as recommended on 2026-12-07:

- **Q8.1:** the server runs from **Start server** until **Stop server** or
  quitting Animama, not on demand with an idle stop (whose next reply would
  wait for a model load, about 20 s for Qwen3-TTS).
- **Q8.2:** **Start with Animama**, on by default, restarts it at launch if it
  was running when Animama quit.
- **Q8.3:** its output goes to a bounded `audiocpp-server.log` in the
  profile's logs folder (1 MB, one previous file), never `main.log` or the
  app, as it holds host paths.
- **Q8.4:** each start gets a fresh random `AUDIOCPP_BEARER_AUTH_TOKEN`; if
  the server then refuses an unauthenticated `GET /v1/models`, main saves the
  token for its address in the vault.
- **Q8.5:** Make a config stays, under **Use a server I run myself**
  (reversed by P29).
- **Q8.6:** Homebrew is the guide's macOS route; the live contract test is
  rerun against 0.9.7, which then joins 0.9.6 as tested.

Scope: the owner picks `audiocpp_server` (found in Homebrew's folders or on
`PATH`; no search on Windows) and a models folder. **Start server** writes the
config if there is none (asking before replacing one), starts the server on
`127.0.0.1`, waits for `/health` and saves its address through the existing
`PUT /v1/audiocpp/server`. Main (`src/main-process/audiocpp/server.ts`)
launches it through `spawnService` (inside the Windows guard's kill-on-close
job), records ownership to find a crash's leftover, stops it with `SIGTERM`
then `SIGKILL` after 5 s, and never restarts it itself. No IPC request carries
a path.

#### Security notes

- The exposure D20 avoided is the point of D23: while Animama runs a server
  without `bearer_auth`, any web page or program on this computer can use it.
  Mitigations: loopback forced on the command line; never the WebUI, its
  management or CORS; running only while Animama is open (Q8.1); the token
  whenever the build honours it (Q8.4). The planned visible warning was later
  removed (P26); the guide and ADR 0043 explain the exposure.
- Animama runs only a program the owner picked or Homebrew installed (a
  regular file not writable by others), never one a request names.
- A config that enables the WebUI, its management, CORS, an extra listener or
  a models root is never started (`config_unsafe`).
- Server error text and output stay out of the renderer and `main.log`.

#### Gates

- **G2 steps:** install with Homebrew; download Qwen3-TTS with
  `audiocpp_model_manager`; Start server from a fresh profile and give Annie a
  Qwen voice; quit and relaunch with and without Start with Animama; stop the
  server mid-reply; check the macOS-blocked path with the release download.
- **G3:** start and stop on Windows, including the guard and CUDA builds.

#### Recovery

- **Stop server** or quitting Animama ends the server.
- Deleting the profile's `audiocpp-server.json` forgets the program and folder.
- The server address and token stay in their current settings, so **Use a
  server I run myself** still works if the managed start is not wanted.

#### Outcome

2026-12-07, `2b8354ec1`. The server and Make a config use separate folder
pickers; an always-mounted `DesktopAudiocppServerAddress` saves a running
server's address however it started; the command line also passes `--backend`
and an empty `--cors-origins`. Two review rounds. Blockers fixed: a Stop or
quit during the scan still spawned a server that outlived Animama; a config's
UI management or CORS survived the forced flags; Start with Animama saved no
address and could race a leftover for the port. Kept as designed: `running`
survives a crash, so the next launch retries. The full suite passed on
`2b8354ec1` once Docker was running (`web_javascript` 25,566,754 bytes).
Unverified: the contract test against 0.9.7, a real start from the app, and
Windows (G3).

## Final integration review

After Phase 6: an independent high-tier review of combined acceptance,
covering the light Phases 1 and 6 and reusing still-valid phase evidence (one
initial review, at most two repair rounds). Then, after asking the owner, the
full pre-push suite once through the heavy slot, `pnpm e2e:test:fast` on a
disposable built stack and the runtime audit; the results go in the PR.

#### Outcome

Reviewed on `62d48186a` (main `1abeb548d` merged cleanly), repaired in
`a291aee6d`; the recheck passed, and the security boundaries and the forward
migration were confirmed. Blocker fixed by the owner's decision (2026-11-29):
the family table's licence entry is AGPL-3.0-only like other factual catalogs,
with the audio.cpp source link, since only facts were read. Also fixed: a
forgotten server's cached models, docs gaps, the guide's two waits and the
PowerShell forms; Phase 5's deferred notes were accepted unchanged.

Full suite (2026-11-29): `make check-test` passed after `929d0d9f3` listed the
token tests in the boundary check; `pnpm verify`, Prettier, browser tests and
`e2e:test:fast` passed (one load failure passed alone); staging passed once the
owner raised the 0.1.7 `web_javascript` exception from 25,500,000 to 25,600,000
bytes (it measured 25,524,628). The full `pnpm e2e:test` later passed all 40
journeys at `8de63ba90`.

## Validation and acceptance

| Spec acceptance | Evidence | Where |
|---|---|---|
| R1: address rules; token only to the server, never logged or in the browser | Backend and desktop vault tests | Phases 2, 4 |
| R1/R4: settings show the server and its models (the no-token warning was removed by P26) | Frontend tests; G2 | Phase 4; G2 |
| R2: Pocket through the server, same sound | Server-use tests; G1, then G2 listening | Phases 1, 5; G1, G2 |
| R2/R7: server stopped before or during a reply; browser finishes; server resumes | Backend and frontend tests; G2 | Phase 5; G2 |
| R2: new clone through the server, missing voice in the browser | Tests; G2 | Phase 5; G2 |
| R3/R5: model speaks with lip-sync in built-in and cloned voices at its own rate | Backend and frontend tests; G2 | Phases 3, 4; G2 |
| R6: tone only to confirmed models; no tags | Backend tests; owner listening at G2 | Phase 3; G2 |
| R7: each failure shows its reason, reply visible | Backend and frontend tests | Phases 2–4 |
| Windows flow and Pocket speed numbers | G3 | G3 |
| Self-host reaches a host server | Task-stack check | Phases 1, 4 |
| Hosted unchanged | Hosted capability and voice tests | Phases 2–4 |
| Runtime inventory, notices and size unchanged | Staging audit | Final review |
| Guidance and docs | Review | Phase 6 |
| D22 (revised by P29): Start server writes the config; voices copied with checks | Module, CLI, IPC and settings tests; G2 | Phases 7, 8; G2 |
| D23: Start server runs the owner's server on loopback while Animama is open | Desktop and settings tests; G2; G3 | Phase 8; G2; G3 |

**G2 (owner, the M5):** a desktop build from this branch with an audio.cpp
server running:

- set the server, with and without a token;
- Pocket's built-in voices through the server, A/B with the browser;
- stop the server mid-reply;
- an audio.cpp model with a built-in voice and a clone, and the tone on
  Qwen3-TTS 1.7B CustomVoice;
- the language notice;
- **Start server** (Phase 8): the steps under Phase 8's Gates.

**G3 (owner, Windows PC from source):** run audio.cpp's Windows build as the
server, set it in Animama, speak Pocket and one other model, and record
Pocket's speed against browser Pocket; then Phase 8's start and stop.

## Idempotence and recovery

- **Migration:** `0005_audiocpp_server` is forward-only (ADR 0035) and
  additive; an older build ignores the table.
- **Turning it off:** clearing the address removes the capability; audio.cpp
  choices then show their reason and Pocket uses the browser, so the app stays
  usable. A broken or stopped server has the same effect.
- **Token:** removing it from the vault or environment stops sending it; a
  protected server then reports `audiocpp_unauthorized`.
- **Caches:** model rates and voice lists are cached per server version and
  dropped when the address or version changes.
- **Voices command:** copying is idempotent and verifies each file; rerunning
  replaces only changed files.
- **Family metadata:** generation is deterministic from the pinned audio.cpp
  tag; `check` fails on drift.
- **Managed server (Phase 8):** see Phase 8's Recovery.

## Outcomes & Retrospective

Not started.
