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
2026-11-28. Explicit gates, preserved unless the owner changes them:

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
unaffected: nothing here changes what the desktop runtime ships.

Planning baseline: `origin/main` at `a9834ae96`; branch
`feat/audiocpp-own-server` in worktree `stoic-hypatia-5417de`, pushed with the
spec and plan at `c228c2e58`; no PR and no Compose stack yet. The code survey below was taken at `4ba6db1c5`, 86 commits earlier; the
touched areas changed little since (one import in `product_http/ports.py`, new
migrations `0003` and `0004`), but each phase re-checks its line references.
Superseded drafts for a bundled engine remain uncommitted on `feat/audiocpp-tts`
in worktree `audio-cpp-intent-discovery-7e6cda`; they are history, not inputs.

## Purpose and context

After this plan, an installation owner who runs an audio.cpp server on the same
computer can give Animama its address and an optional token. Animama then
offers an **audio.cpp** voice: the owner picks one of the server's models and a
voice per Anima, including a voice cloned from a recording, and replies stream
from the server with lip-sync at the model's own sample rate. When that server
serves Pocket, Pocket TTS speaks through it, much faster than the
single-threaded browser engine, which remains the fallback. Animama ships,
downloads and launches nothing of audio.cpp. Hosted compositions are unchanged.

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
- **Rules:**
  - Only the backend talks to the server, and only on this computer.
  - The token goes only to the configured server's origin, never to the
    browser, the database or a log.
  - No request names a file path. Clones go inline; built-in voices go by name.
  - Server responses are untrusted input: bounded and validated.
  - No Cloud change (D1). A hosted composition supplies no audio.cpp port and
    reports no audio.cpp capability.

## Progress

- [x] Phase 1: Server contract proofs. Done 2026-11-28 (light; covered by
      the final integration review), commit `4f5464054`. G1's listening page
      is ready.
- [x] Gate G1: owner listening check of server against browser Pocket.
      Passed 2026-11-29: the owner heard the same voices ("They sound the
      same") on the private parity page.
- [x] Phase 2: Server setting, token, client and discovery (backend). Done
      2026-11-28 (high risk; Code Review #3 passed after two repair rounds),
      commit `686543d74`.
- [x] Phase 3: The audio.cpp voice on the finalized-speech path (backend).
      Done 2026-11-28 (high risk; Code Review #3 passed after two repair
      rounds; its non-blocking revisions go to the final integration review).
- [x] Phase 4: The audio.cpp voice in the app (frontend and desktop vault).
      Done 2026-11-28 (high risk). Code Review #3, the last round, found one
      blocker, a missing method on a test fake; it was fixed and checked, and
      the owner accepted the fix without another recheck.
- [x] Phase 5: Pocket through the server, with browser fallback. Done
      2026-11-29 (high risk). Code Review #1 found one blocker (renaming a
      clone deleted its server reference); the repair recheck passed, with
      two optional notes deferred to the final integration review.
- [x] Phase 6: Guidance, documentation and ADR. Done 2026-11-29 (light;
      covered by the final integration review).
- [x] Final integration review, then the full pre-push suite (after asking
      the owner). Review passed after one repair round (2026-11-29); the full
      suite passed after a boundary-test listing fix and the owner's raised
      size ceiling.
- [ ] Gates G2 and G3.

## Surprises & Discoveries

Planning survey, 2026-11-27 (code at `4ba6db1c5`) and 2026-11-28. Paths are
relative to the owning package unless stated.

**audio.cpp server (v0.9.6 source, read-only review):**

- **No security model, by design.** No authentication, token, Host or Origin
  check. `POST /v1/audio/speech` parses JSON whatever the Content-Type, so a web
  page can send blind cross-site requests, and DNS rebinding gives a page full
  access. The maintainer leaves security to a gateway
  ([0xShug0/audio.cpp#1093](https://github.com/0xShug0/audio.cpp/issues/1093))
  and calls the server "intentionally designed without a security model"
  ([0xShug0/audio.cpp#1151](https://github.com/0xShug0/audio.cpp/issues/1151)).
- **Optional protection exists upstream.** A `bearer_auth` server-frontend
  module ([0xShug0/audio.cpp-server-frontends#2](https://github.com/0xShug0/audio.cpp-server-frontends/pull/2),
  merged 2026-10-26) requires `Authorization: Bearer <token>` (token from
  `AUDIOCPP_BEARER_AUTH_TOKEN`), answers 401 or 403, leaves `GET /health` public
  by default, and can allow or deny routes. Neither upstream release binaries
  nor the documented frontends Docker images include it, so using it means
  building audio.cpp with server frontends.
- **Path inputs.** Requests may name server-side paths (`voice_ref` strings or
  `type: path`, Pocket's `voice_embedding_file`, `noise_file` and
  `export_voice_state_file`, which writes a file). Animama never sends these.
- **Discovery.**
  - `GET /health`: version, git revision, backend, number of models.
  - `GET /v1/models`: `id`, `family`, `task`, `mode`, `loaded`, `configured`,
    `path`; `?include_params=true` adds the model spec's request parameters
    (expected to carry built-in voice IDs; Phase 1 confirms).
  - `GET /v1/audio/voices?model=`: presets, a package's `embeddings/` voices
    (not when the configured path is a GGUF file) and `voice_dir` WAVs.
- **Streaming.** SSE (`speech.audio.delta` with base64 PCM16,
  `speech.audio.done`, or an `error` event) reports failures; raw PCM ends
  silently on error, so the client uses SSE. Audio is 16-bit little-endian at
  the model's native rate, with no rate or channel field and no resampling. A
  non-streamed WAV response carries the rate in its header.
- **Concurrency and errors.** Each model serves one request at a time; others
  wait up to `busy_timeout_ms` (a request may ask for less). Closing the
  connection aborts a streaming run. An unknown model or failed load returns
  500, memory refusal and busy return 503, invalid requests 400.
- **Models need a restart.** Models come from a JSON config; adding one means
  editing it and restarting the server.
- **Pocket voices.**
  - Exactly one voice source per request.
  - A voice name maps to `embeddings/<name>.safetensors` in the Pocket package.
  - `voice_ref` WAV (base64, at most 5 MiB decoded) is cloned with Pocket's
    Mimi encoder, and prepared voices are cached per session.
  - Pocket ignores `reference_text`.
  - Upstream GGUF packages ship only `alba` and `cosette`. Animama's 38 voices
    are its own voice-state files with the same layout.
- **Releases.** The upstream macOS release targets macOS 13.3, is ad-hoc
  signed only (not notarized) and leaves `ENGINE_ENABLE_NATIVE_CPU` on. Owners
  who download it must allow it in System Settings, or build it.

**Backend:**

- **Finalized speech is Gemini-specific.**
  - `FinalizedSpeechPort` (`product_http/ports.py:265`) is exposed only as
    `ChatTurnServices.gemini_speech` (`ports.py:489`).
  - `FinalizedTtsStreamBootstrap` (`product_http/chat/tts.py:371-731`)
    hard-codes Gemini's name, codes, model, voice,
    `ProviderSpeechText("gemini")` and `pcm_24000`.
  - Its batching, silence, cancellation and ordering (`tts.py:309-480`) are
    already provider-neutral.
  - Server-spoken providers are `{"elevenlabs", "gemini"}` (`tts.py:72`).
- **24 kHz is assumed in the backend.** `server/finalized_speech.py:10-20` uses
  9,600-byte frames and `pcm_24000`; silence is 24 kHz (`tts.py:66, 607-621`);
  `sse_events.py:274-302` has Gemini defaults.
- **Dispatch.** `app/contracts/dispatch.py:17` (provider Literal) and
  `app/chat/options.py:192-209` drop unknown providers. `transport` is parsed
  but unused.
- **Tags and text.**
  - `ProviderSpeechText` (`domain/audio_tags.py:260-309`) raises for providers
    other than Gemini and ElevenLabs.
  - `strip_audio_tags` exists.
  - `gemini_speaking_style` (`app/voice_emotional_tone.py:112-137`) builds the
    style sentence.
  - Pocket's number spell-out exists only in the browser
    (`web/src/lib/speech/pocket-speech-text.ts`).
- **Voices and content.**
  - Anima voices live in `anima_settings.preferences.speech` (unvalidated JSON;
    `speech.gemini.voice` precedent, `tts.py:131-140`).
  - There is one `voice` loadout slot (database CHECK).
  - A Pocket clone is codec `pocket-tts-catalog-v1` with a `pocket_voice_catalog`
    `.bin` (Animama's own embedding format) and an optional `source_sample`
    (`app/services/content_voice.py:15-41`); other codecs are not validated.
  - Package export keeps only Pocket voices
    (`adapters/repositories/sqlalchemy/anima_package_source_repo.py:71-82`).
- **Pocket voice files.** Core voices are
  `<web root>/onnx/models/pocket-tts/voices/<id>.safetensors`; downloaded voices
  are model assets at `<data root>/internal/model-assets/pocket-voice-<id>/<sha256>`
  with no extension. Downloadable voices stop being downloadable when Animama's
  downloads end.
- **Addresses and keys.**
  - `normalize_base_url` (`app/services/model_configuration_service.py:198`)
    checks syntax only.
  - `is_this_computer(canonical_origin(url))` (`app/model_clients/key_origins.py:19, 73`)
    accepts localhost, `*.localhost`, loopback and `host.docker.internal`.
  - `ELEVENLABS_API_KEY` and `GEMINI_API_KEY` are deliverable process
    credentials (`app/model_clients/credential_store.py:30-31, 106, 128`),
    stored in the desktop vault (`desktop/src/main-process/runtime/vault.ts:91-97`)
    and passed through Compose (`docker-compose.yml:72`).
  - `web_search_settings` is the precedent for a single-row settings table.
- **Migrations.** The latest is `0004_content_generation`.
- **Contract version.** `contracts/versions.json` has `local-http` at 27.0.0.

**Frontend:**

- **Provider routing.**
  - Providers are listed in `web/src/lib/speech/tts-provider.ts`; Gemini is
    offered by capability and never chosen automatically.
  - `useTtsPlayback.ts` routes by provider string, and `"pocket_tts"` always
    means the browser engine.
  - product-ui fixes the finalized mode per run
    (`useProductChatSession.ts:999-1003`).
- **Fixed playback format.** `useFinalizedTtsRuntime.ts` hard-codes 24 kHz mono,
  decodes in host byte order and tags the PCM tap `gemini`. Lip-sync already
  works at any rate per run (`lib/lipsync/lipsync-runs.ts:92-96`).
- **Fallback.**
  - `onTtsError` (`useProductChatSession.ts:1340-1352`) marks the run skipped,
    with no Pocket fallback.
  - `fallBackToPocketTts` (`useTtsPlayback.ts:1642-1695`) covers only
    ElevenLabs and is refused once audio has started.
  - `runSpeechTextRef` holds the reply's full speech text.
- **Clones.** Clones are uploaded files (wav, mp3, ogg), encoded in the
  browser, and keep their recording as `source_sample`. There is no transcript
  field, and the clone list filters by the Pocket codec.
- **Settings.**
  - App Settings writes the resolved provider back when it opens
    (`ApplicationSettingsModal.tsx:817-843`).
  - The per-Anima voice section is `VoiceLoadoutSection.tsx`.
  - Desktop keys are edited in `ui/settings/DesktopCredentialsPanel.tsx`.
  - Setup and Create Anima offer only Pocket and ElevenLabs.
- **Request validation.** The browser's zod request validation rejects new
  dispatch values until the client is regenerated.

**Phase 2 (2026-11-28):**

- **httpx decodes before a caller sees bytes.** A reply that declares a
  content encoding is decoded inside `aiter_bytes()`, and brotli or stacked
  gzip can expand a few hundred bytes into hundreds of MiB before a byte cap
  applies. The client asks for `identity`, refuses encoded replies unread and
  reads `aiter_raw()`. audio.cpp v0.9.6 never compresses.
- **Mock replies arrive pre-read.** httpx reads a `Response` built from
  `content=` or `json=` at once, which a reply from a connection never is, so
  tests through a plain `MockTransport` skipped the real read path. The fake
  server streams its replies (`StreamedTransport`).
- **A timeout cannot span an async generator's yields.** The stream bounds each
  wait separately with `asyncio.wait_for`; whole-exchange `asyncio.timeout` is
  used only in plain coroutines.
- **Request parameters can be typed as path lists.** v0.9.6's option types
  include `path_list` and `audio_path_list`, and some TTS request options name
  files to write (`export_voice_state_file`). Every TTS request option in the
  pinned specs declares a type, so discovery keeps only safe types.
- **Some built-in voices have non-ASCII names.** Ming 3.0 Audio Tiny names 6
  of its 484 voices in Chinese.

**Phase 5 (2026-11-29):**

- **The runtime hides a clone's reference.** The runtime voice projection
  lists only the `.bin` catalog, so the browser could not tell which Pocket
  clones the server can speak. The runtime voice now says so
  (`has_engine_reference`) without listing the file.
- **The chat-option merge drops unknown transports.** `_normalize_tts_options`
  kept only `auto` and `direct`, so a request validated with `transport:
  "server"` reached the turn as browser Pocket and produced no speech frames.
  The golden transcript caught it; the merge now keeps the server transport and
  its voice.
- **Pocket's browser engine loaded before the choice was known.** While the
  Anima's runtime loads, its mounted voice reads as unavailable, so the first
  renders resolved no server voice and warmed up the browser engine. The
  manual check showed the worker starting; playback now waits until the
  capabilities, the Anima and its equipped voice are known.

## Decision Log

Spec decisions D1–D21 are in the
[spec](audiocpp-tts-spec.md#open-questions-and-decisions). Planning decisions
(proposed in this plan; the owner's approval of the plan accepts them):

- **P1 — storage.** Migration `0005_audiocpp_server` adds a single-row
  `audiocpp_server_settings` table: `base_url` (required) and
  `pocket_model_id` (nullable). The URL must pass `normalize_base_url`, contain
  no whitespace or control characters, name a DNS host or IP address and pass
  `is_this_computer(canonical_origin(url))`; anything else is refused with a
  clear code. `DELETE /v1/audiocpp/server` removes the row, which turns the
  feature off.
- **P2 — the token is a managed credential (revised in Phase 2).** The token
  is `ANIMAMA_CONNECTION_AUDIOCPP_API_KEY`, inside the managed connection
  namespace the web search key already uses, so the desktop vault stores it with
  the origin it was entered for (`ANIMAMA_CONNECTION_AUDIOCPP_ORIGIN`) and no
  vault code changes; a self-hosted operator sets both names. It is sent only
  when `key_refusal` finds the saved server's address has exactly that origin,
  never logged, never returned (the API reports `configured`, `not_set`,
  `other_address` or `no_origin`), and no owner model connection may name it. Connection ids
  are `c_<hex>`, so no generated connection key can collide with it.
- **P3 — client.** `adapters/voice/audiocpp_client.py`, an httpx client for
  `/health`, `/v1/models`, `/v1/audio/voices` and SSE `/v1/audio/speech`:
  - bearer token when set; no proxies from the environment and no redirects;
  - its own deadlines rather than the server's busy answer (P22): 5 s for a
    discovery exchange and 300 s for one speech segment, from the request to
    the last byte (revised in Phase 2);
  - asks for uncompressed replies and refuses any reply with a content
    encoding before reading it, since httpx decodes before a byte cap applies
    (revised in Phase 2);
  - parses SSE into PCM16 chunks, done and error;
  - bounds every response: model and voice lists by count and size, audio per
    request by duration (2 minutes) and bytes, an event line by size, the
    events per segment by count, and an error body to 64 KiB;
  - maps failures to codes (P7);
  - never sends a path-valued field: request fields and option names are
    allowlisted, voice, template and language values must be names, and a unit
    test asserts every request body against the allowlist.
- **P4 — family metadata.** `scripts/models/audiocpp_families.py`
  (`generate`/`check`) writes `src/backend/animama/resources/audiocpp-families.v1.json`
  (schema `animama-audiocpp-families/1`) from audio.cpp v0.9.6's model specs
  and its licence table at the same tag. Per family: display name, languages,
  licence (name, commercial use yes/no/conditional/unclear, link), clone
  support (a `clone` task or a TTS `speaker_reference` capability), whether
  cloning needs `reference_text`, built-in voice IDs where the spec lists them,
  `confirmed_style` variant rules (Qwen3-TTS 1.7B CustomVoice, BreezeTTS 2),
  variants that speak no chosen voice (Qwen3-TTS 1.7B VoiceDesign), and
  `measured_memory_gb` from the 2026-11-27 bake-off (D15). An unknown family
  gets defaults: plain text, no memory, its built-in voices only and no clones
  (revised in Phase 3).
- **P5 — model identity and rate (Q4; settled in Phases 1 and 2).** Model
  specs declare no output rate, and `include_session_options` returns nothing
  useful, so:
  - **Rate and channels:** learned from a WAV reply, which a non-streamed
    request returns even from a streaming-mode model. The first segment of a
    run on a model whose format is not cached is requested as a WAV and its
    format cached per server version, model ID and file name; later segments
    stream. No separate probe synthesis is needed (a one-word probe ran 19 s on
    Ming 3.0's default voice).
  - **Variant for R6:** the family plus the model file's name: `qwen3_tts`
    whose file name contains `1.7b-customvoice`, or `breeze_tts` whose file
    name contains `breeze-tts-2`, and only when the model accepts an
    `instruct` option. Anything else gets plain text.
  - **Memory (D15):** shown only for the exact file measured (name and
    quantization); another quantization of the same model shows none.
  - **Options:** only an allowlist Animama sends (`voice_id`,
    `template_name`, `language`, `instruct`, `max_tokens`, `max_frames`), and
    only when the model lists it. Discovery keeps only parameters of types that
    never name a path (`bool`, `int`, `float`, `string`, `enum`, `string_list`,
    `float_list`). A built-in voice ID may use letters of any script (Ming 3.0
    Audio Tiny names some voices in Chinese) but no separator or `..`; a
    file-backed voice name (Pocket's) stays ASCII.
  - **Built-in voices:** the `voice_id` enum in the model's request parameters
    (`GET /v1/models?include_params=true`), sent as the `voice_id` option (Ming
    3.0 also needs `template_name=ip`, recorded in the family table); Pocket's
    installed voices go by `voice` name. `/v1/audio/voices` lists presets,
    `voice_dir` WAVs and package voices only when the configured path is a
    directory. For a family the table marks as cloning, such a listed voice is
    offered and sent as the request's `voice` (Phase 3); the server turns a
    listed voice file into a cloning reference, which a model that cannot
    clone ignores, so other families (and unknown ones) are offered only their
    built-in voices. A voice the route offers goes in the field the model
    takes; a model can still refuse a voice it needs given differently (for
    example Qwen3-TTS CustomVoice with a voice file), which ends in a
    `tts.error`, never another voice.
    Options a model does not list are never sent: the server refuses an
    unknown option.
- **P6 — routes and capability.**
  - `GET /v1/audiocpp`: whether a server is set, reachable, its version, the
    chosen Pocket model, and a reason when not usable.
  - `PUT /v1/audiocpp/server`: set the address and the Pocket model;
    `DELETE /v1/audiocpp/server` clears both.
  - `GET /v1/audiocpp/models`: the server's text-to-speech models enriched
    from P4 (Pocket models listed separately for the Pocket choice).
  - `GET /v1/audiocpp/models/{id}/voices`: the model's voices.
  - A local-only `audiocpp_tts` runtime capability (`configured`, `reachable`,
    `pocket_ready`, `reason`), read per request with a short cache keyed by
    address and credential generation; discovery uses short timeouts, and any
    failure becomes a reason, never an error. Hosted admission refuses it,
    like `gemini_tts` (Phase 4).
  - The routes have disposition `local` in `product_http/inventory.py`, like the
    Gemini voice samples, so the hosted capability fixture
    (`contracts/runtime-capabilities/hosted.json`) stays unchanged (revised in
    Phase 2).
  - `contracts/versions.json` `local-http` is bumped once for the PR (28.0.0,
    with `runtime-contracts` 0.28.0).
- **P7 — error codes.** `audiocpp_server_not_set`, `audiocpp_server_unreachable`,
  `audiocpp_unauthorized` (401/403), `audiocpp_model_missing`,
  `audiocpp_model_failed`, `audiocpp_insufficient_memory`, `audiocpp_busy`,
  `audiocpp_stream_failed`, `audiocpp_voice_missing` (a voice the server does
  not have, or no usable clone equipped), `audiocpp_model_not_chosen` (the
  Anima's settings name no model; Phase 3), `audiocpp_stream_setup_failed`
  (any other setup failure; Phase 3), `audiocpp_unsupported_server`
  (unrecognised responses), and for Pocket `pocket_voice_not_on_server`. Transport failures follow one rule
  (Phase 2): a refused connection is `audiocpp_server_unreachable`, no answer
  within the deadline `audiocpp_busy`, and once a speech reply has begun any
  failure (a stall, a dropped connection, the segment deadline) is
  `audiocpp_stream_failed`.
- **P8 — native sample rate in the frames.** Frames declare
  `output_format: pcm_<rate>`, mono s16le. The backend downmixes stereo and
  frames by the run's rate; silence is generated at that rate; the browser
  plays each run at its declared rate. Gemini stays `pcm_24000` and its golden
  frames are unchanged. No resampling dependency is added.
- **P9 — providers.**
  - `audiocpp` is a finalized-speech provider, reached through a provider
    descriptor in `FinalizedTtsStreamBootstrap` and an optional
    `ChatTurnServices.audiocpp_speech` port (`None` for hosted).
  - Pocket's server mode is requested with the existing `transport` field,
    value `"server"`, carrying the voice the browser resolved; the backend
    validates it.
  - The chat model writes no audio tags for either (`app/chat/speech_tags.py`).
  - A non-streaming model is called per segment without streaming, and its WAV
    is framed the same way.
- **P10 — speech text.** audio.cpp models get `strip_audio_tags` on the
  emoji-free text. Pocket's server mode gets a Python port of
  `spellOutEnglish(stripTags(text))`, checked by a shared fixture
  (`tests/fixtures/pocket-speech-text-cases.json`) that the backend and the
  browser both run. `part_text` is exactly the text spoken.
- **P11 — per-Anima storage.** `speech.audiocpp = {model_id, voice: {kind:
  "builtin", id} | {kind: "clone"}}` in Anima preferences; no migration. A
  clone uses the existing voice slot; switching an Anima's provider asks before
  unbinding a clone of the other codec, and the clone stays in the library.
  audio.cpp choices are not exported in packages, so an imported Anima falls
  back to the importer's defaults.
- **P12 — clone references (R5, Q3).** When a clone is saved, the browser also
  stores a WAV reference: mono 16-bit, at most 15 s and 5 MiB, file role
  `engine_reference`.
  - Pocket clones keep codec `pocket-tts-catalog-v1`, with the new role
    optional.
  - audio.cpp clones use a new codec `audiocpp-reference-v1` with
    `source_sample`, `engine_reference` and `reference_transcript` (UTF-8 text).
  - The owner types the transcript; it is required when P4 says the model needs
    one, offered otherwise. Recordings of 5–15 s are recommended; longer ones
    are trimmed. No automatic transcription.
  - Clones saved before this change have no reference and use browser Pocket
    (D4 allows it).
  - Library and package export leave out audio.cpp clones and strip
    `engine_reference`, as they strip source samples.
- **P13 — Pocket voices on the server (Q2; settled in Phase 1).** Built-in
  voices are installed on the server and requested by name:
  `scripts/models/audiocpp_pocket_voices.py install --package-dir <server's
  Pocket package directory>` copies Animama's core voices, and any downloaded
  voices it finds, into `embeddings/<id>.safetensors`. Sending a voice's source
  recording inline was measured and rejected: the server's clone drifted
  further from the app's voice than the installed file did. A voice the server
  lacks fails inside the stream (Phase 1); Animama maps that to
  `pocket_voice_not_on_server`, that reply falls back to browser Pocket and the
  session remembers the voice. The server cannot list installed Pocket voices
  when its model path is a GGUF file, so availability is learned this way.
- **P14 — settings placement.**
  - **App Settings → Voice:** the provider option and an "audio.cpp server"
    section: address, token (a field on desktop; the environment variable's
    name on self-host), status and version, the Pocket model choice, the model
    list with family information and the language notice, the no-token warning
    and a link to the guidance.
  - **The Anima's Voice section:** model and voice pickers, and audio.cpp
    clones.
  - **Unchanged:** Setup and Create Anima, as for Gemini.
  - **No overwrite:** App Settings never rewrites a saved `audiocpp` choice
    while the server is briefly unreachable.
- **P15 — mid-reply Pocket fallback.** When the server fails during a reply,
  browser Pocket speaks from the first part whose audio did not arrive, without
  repeating earlier parts. While server mode is healthy, the browser engine is
  not warmed up.
- **P16 — tests.** Unit tests use a fake server (`tests/audiocpp_support.py`:
  health, models, voices, SSE speech, WAV probes, 401, errors). A live contract
  test (`tests/live/test_audiocpp_contract.py`) runs only when
  `ANIMAMA_TEST_AUDIOCPP_SERVER_URL` (and optionally
  `ANIMAMA_TEST_AUDIOCPP_TOKEN`) is set; the suite's environment scrub keeps
  only `ANIMAMA_TEST_*` names.
  Browser checks run on a task stack with a server at `host.docker.internal`.
- **P17 — check cadence (owner direction, 2026-11-03).** Each phase runs the
  checks its changes affect, and a checks subagent reruns them for high-risk
  phases. The full pre-push suite runs once on the final candidate, after
  asking the owner. Every phase records the unrun suite. This replaces SDLC's
  per-phase full suite for this plan.
- **P18 — no sample playback** for audio.cpp voices; a possible follow-up.
- **P19 — ADR 0042** records connecting to an owner-run audio.cpp server
  instead of bundling one, and why (no security model upstream, release
  scope), with the token and no-path rules.
- **P20 — one branch and PR:** `feat/audiocpp-own-server`.
- **P21 — server error text never reaches the browser (Phase 1).** The server's
  error messages include host file paths (for example a missing Pocket voice's
  full `embeddings/` path), so the backend maps errors to P7 codes and logs only
  the code and HTTP status.
- **P22 — the client never relies on the server's busy answer (Phase 1).** A
  second request to a busy model waited and then succeeded despite a short
  `busy_timeout_ms`, so the client applies its own timeouts; `audiocpp_busy`
  stays for a 503 if one arrives.
- **P23 — every composition's chat-turn services name the audio.cpp port
  (Phase 3).** `ChatTurnServices.audiocpp_speech` is part of the shared
  contract, and the shared dispatch accepts `provider: "audiocpp"` everywhere.
  A composition without audio.cpp voices returns `None`, which leaves such a
  turn without speech frames. When the hosted composition adopts this contract
  at its next repin, its chat-turn services must add `audiocpp_speech`
  returning `None`; without it, a hosted turn that asks for `audiocpp` would
  fail inside the stream. Since Phase 5 a `pocket_tts` turn with `transport:
  "server"` reads the port too (`product_http/chat/stream.py`), and with no
  port it has no speech frames. Cloud is not changed in this plan (D1).

## Implementation orientation

Backend paths are under `src/backend/animama/`, tests under `tests/`; frontend
under `src/frontend/`. Line numbers are from the survey and are re-checked per
phase.

- **Finalized speech:**
  - `product_http/ports.py:265, 456-489`;
  - `product_http/chat/tts.py:66-154, 309-735`;
  - `product_http/chat/stream.py` (turn wiring, cancellation, completion);
  - `product_http/chat/sse_events.py:274-302, 344-387, 465-480`;
  - `server/finalized_speech.py`;
  - `server/gemini_tts_service.py` (the model for the adapter);
  - `server/product_ports.py` (port wiring).
- **Contracts:**
  - `app/contracts/dispatch.py:13-38`;
  - `app/chat/options.py:181-211`;
  - `app/contracts/runtime_capabilities.py` and `server/runtime_capabilities.py`;
  - `contracts/versions.json`.
- **Text and tone:** `domain/audio_tags.py:239-309`;
  `app/chat/speech_tags.py:79-90`; `app/voice_emotional_tone.py:112-137`.
- **Voices and content:** `app/services/content_voice.py`;
  `adapters/repositories/sqlalchemy/anima_package_source_repo.py:71-82`;
  `app/services/content_package_export.py` (source-sample stripping).
- **Settings, addresses and keys:**
  - `app/services/model_configuration_service.py:198`;
  - `app/model_clients/key_origins.py`, `credentials.py:61`,
    `credential_store.py`;
  - `orm/web_search_settings.py` and its service (single-row precedent);
  - `migrations/versions/0004_content_generation.py` (latest);
  - `docker-compose.yml:72` (key passthrough).
- **Desktop:** `src/main-process/runtime/vault.ts:91-97`;
  `web/src/ui/settings/DesktopCredentialsPanel.tsx`;
  `shared/desktop-runtime.ts` (provider names).
- **Frontend:**
  - **provider and settings:** `web/src/lib/speech/tts-provider.ts`,
    `web/src/lib/settings/preferences.ts`,
    `web/src/ui/sidebar/ApplicationSettingsModal.tsx`,
    `web/src/ui/animas/VoiceLoadoutSection.tsx`,
    `web/src/ui/settings/SpeechLanguageNotice.tsx`;
  - **session:** `web/src/ui/main/chat/useChatSession.ts`,
    `web/src/lib/chat/chat-tts-dispatch.ts`,
    `packages/product-ui/src/chat/{session-bindings,useProductChatSession}.ts`,
    `packages/product-ui/src/query/mutations/useChatSse.ts`;
  - **playback and lip-sync:** `web/src/hooks/{useTtsPlayback,useFinalizedTtsRuntime}.ts`,
    `web/src/lib/lipsync/*`, `web/src/lib/speech/speech-pcm-tap.ts`;
  - **Pocket and clones:** `web/src/lib/speech/pocket/*`,
    `web/src/lib/runtime-content/mountedPocketVoice.ts`,
    `web/src/ui/animas/VoiceCloneLibrary.tsx`,
    `web/src/query/hooks/useVoiceClones.ts`;
  - **errors and strings:** `web/src/lib/errors/userVisibleCodes.json`,
    `web/src/locales/*`, `i18n/terms.json`;
  - **hosted:** `web/src/app/hosted-runtime/hosted-composition.ts`.
- **Tests to mirror:**
  - backend: `tests/test_gemini_tts.py`, `tests/test_anima_chat_sse.py`
    (finalized cases), `tests/test_chat_sse_golden.py`,
    `tests/test_audio_tags.py`, `tests/test_speech_tags_prompt.py`,
    `tests/test_model_key_destinations.py`, `tests/test_runtime_capabilities.py`,
    `tests/test_web_search_api.py`, `tests/test_portable_anima_voice.py`,
    `tests/test_content_package_voice_export.py`,
    `tests/test_alembic_fresh_install.py`;
  - frontend: `web/tests/speech/*`, `web/src/hooks/useTtsPlayback.test.tsx`,
    `web/src/hooks/useFinalizedTtsRuntime.test.ts`,
    `packages/product-ui/tests/chat-lifecycle.test.mjs`,
    `web/src/ui/settings/DesktopCredentialsPanel.test.tsx`;
  - desktop: `tests/runtime-state.test.ts` (vault entries).

## Phased implementation

Every phase records its checks in the check-record format (command, working
directory, result, Git tree), its commits as `<type>(<scope>)[p#]: …`, and the
unrun full suite (P17). Every new tracked file gets a
`licenses/source-review.json` entry, and
`python3 scripts/public-release/check_source.py` runs in each phase that adds
one.

### Phase 1: Server contract proofs

Review tier: light (research plus test-only code: a live contract test and
throwaway scripts). The final integration review covers it.

Requirements: settles Q1, Q2, Q4, Q5 and Q6, and confirms P3, P5, P8 and P13
before dependent phases. It uses the upstream v0.9.6 macOS release binary and
the models already on the owner's machine from the bake-off, kept outside the
repository.

Steps:

1. **Pocket parity (Q1, Q2).** For `eve`, `azelma` and `michael`, synthesize
   the same three sentences three ways:
   - the app's browser Pocket (a dev stack in the browser pane, PCM captured
     with the lip-sync capture tool);
   - the server with Animama's voice-state files installed in `embeddings/`
     (P13 route 1);
   - the server cloning each voice's pinned source recording inline (P13 route
     2).

   Compare transcribe-back character error, duration ratio, median pitch and
   spectral centroid; repeat with the bf16 GGUF if q8_0 differs audibly. Build
   a private A/B listening page for G1.
2. **Server behaviours**, pinned in `tests/live/test_audiocpp_contract.py`:
   - SSE delta, done and error events, and a failure mid-stream;
   - the shapes of `/health`, `/v1/models` (with `include_params` and
     `include_session_options`) and `/v1/audio/voices`, including where
     built-in voice IDs appear;
   - an unknown model (500), a busy model (503) and the busy timeout;
   - closing the connection cancels the run;
   - a non-streamed WAV gives the rate and channels (P5 rule 2), for every
     model the bake-off used;
   - Pocket by voice name from `embeddings/`, and by base64 `voice_ref`;
   - a missing Pocket voice fails only its request, with which error.
3. **Token.** After the source download is approved, build `audiocpp_server`
   from the v0.9.6 tag with server frontends and the `bearer_auth` module.
   Confirm 401 without the token, success with it, and the public `/health`.
   Record the exact build commands for the guidance (Phase 6).
4. **Compose reach (Q6).** From a task stack's backend container, reach a host
   server bound to `127.0.0.1` through `host.docker.internal`, on the macOS
   Docker runtime in use. Note the Linux bind guidance from Docker's docs.
5. **GPU sharing (Q5).** With a task stack and the server, record the avatar's
   frame rate (debug panel) while Pocket and Qwen3-TTS 1.7B CustomVoice speak,
   against idle.

Checks: the live contract test against the upstream binary
(`ANIMAMA_TEST_AUDIOCPP_SERVER_URL=http://127.0.0.1:<port> uv run pytest -q tests/live/test_audiocpp_contract.py`),
and again against the token build with `ANIMAMA_TEST_AUDIOCPP_TOKEN` set;
`uv run ruff check tests/live/test_audiocpp_contract.py`.

Completion: the findings and any revised P-decisions are recorded under
Surprises and the Decision Log; P5 and P13 each name their chosen rule; the G1
listening page is ready.

#### Phase 1 results (2026-11-28)

Done; light tier, covered by the final integration review. Starting source
`c228c2e58`. Research scripts and outputs stay in the worktree's git-ignored
`.animama-drafts/audiocpp-phase1/`; only the live contract test is tracked.

Deviation from step 1: the app side was rendered with
`scripts/voices/pocket_onnx.py` (the browser bundle's ONNX graphs and the
worker's conditioning, sampling and stopping rules, run in Python) instead of
capturing the browser. It is deterministic and needs no capture. Routes 1 and 2
were compared on four voices: the core voices `eve`, `azelma` and `michael`
(Kyutai's states) and the downloadable `clara` (Animama's encoding of a VCTK
clip, whose source recording is local, so route 2 needed no download).

- **Q1, parity (pending G1).** Three sentences, two seeds each, Pocket q8_0 on
  Metal. Through the server with the same voice file, median pitch was within
  0.3–6.3 % and spectral centroid within 1.3–3.9 % of the app runtime, speech
  length within 4 %, and Parakeet heard every take the same way in both (WER 0
  for the core voices; the same one-word slip on one `clara` sentence in both).
  The bf16 GGUF was not needed. A private A/B listening page for G1 is retained
  by the maintainer.
- **Q2, route.** Cloning `clara` from her source recording drifted further
  (pitch 8 % lower, centroid 10 % darker than the app), so P13 installs voice
  files.
- **Q4, discovery and rate.** See P5. Model specs carry no output rate; WAV
  probes gave Pocket 24 kHz mono, Kokoro 24 kHz mono and Ming 3.0 44.1 kHz
  mono.
- **Q5, GPU sharing.** On the M5, headless Chromium with Metal rendering the
  starter Avatar: 122.8 fps idle (p95 frame 9.4 ms), 121.2 fps while Qwen3-TTS
  1.7B CustomVoice streamed (p95 10.0 ms, worst 24.7 ms), 119.6 fps during
  Pocket (p95 9.5 ms). No visible effect on this machine; weaker GPUs are
  unverified.
- **Q6, Compose reach.** From a container on OrbStack, `host.docker.internal`
  reached a host server bound to `127.0.0.1` (`/health` 200). `docker-compose.yml`
  already maps `host.docker.internal:host-gateway` and notes the Linux bind
  rule.
- **Token build.** audio.cpp v0.9.6 pins its frontends submodule at `070e695`
  (2026-09-13), which predates `bearer_auth`; building with frontends
  `fba668d43` (2026-10-26) works unchanged. Recorded command (Pocket-only for
  speed; the guidance drops the model-set flags):
  `cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DENGINE_ENABLE_METAL=ON
  -DENGINE_ENABLE_NATIVE_CPU=OFF -DENGINE_ENABLE_OPENMP=OFF -DGGML_OPENMP=OFF
  -DAUDIOCPP_DEPLOYMENT_BUILD=ON -DAUDIOCPP_BUILD_NATIVE_MODEL_MANAGER=OFF
  -DAUDIOCPP_BUILD_SERVER_FRONTENDS=ON
  -DAUDIOCPP_SERVER_FRONTENDS_DIR=<frontends checkout>
  -DAUDIOCPP_SERVER_FRONTEND_MODULES=bearer_auth
  -DAUDIOCPP_MODEL_SET=custom -DAUDIOCPP_MODELS=pocket_tts`, then
  `cmake --build build --target audiocpp_server`. Configure fetched nothing.
  Without the token `/v1/models` answered 401 and `/health` 200; the token never
  appeared in the server log.
- **Server behaviours pinned by the contract test:** SSE `speech.audio.delta`
  (base64 PCM16), `speech.audio.done` and `[DONE]`; an unknown model is 500
  before the stream; streaming an `offline` model is 500 ("mode=streaming"); a
  missing Pocket voice is a 200 stream with one `error` event naming the host
  path; a voice name plus a reference is an `error` event; an inline WAV
  reference clones; closing a stream frees the model (the next request finished
  in 0.09 s). Not pinned: a busy 503 (see P22). A `voice` containing `../`
  read a file outside `embeddings/`, so the client validates voice names (P3).

Check record (worktree `stoic-hypatia-5417de`, tree
`d5697348407a9ec46bfa79f1f4e1df877e8fed71`: `c228c2e58` plus the contract
test):

| Command | Directory | Result |
|---|---|---|
| `uv run --offline --script parity.py --server <upstream v0.9.6> --pocket-gguf <q8_0> --out parity` (heavy slot) | `.animama-drafts/audiocpp-phase1` | Exit 0; results above |
| `uv run pytest -q tests/live/test_audiocpp_contract.py` against upstream v0.9.6 (`…_POCKET_VOICE=eve`, VCTK reference) | root | 10 passed, 1 skipped (token) |
| The same against the `bearer_auth` build with `ANIMAMA_TEST_AUDIOCPP_TOKEN` | root | 11 passed |
| `uv run ruff check tests/live/test_audiocpp_contract.py`; `uv run ruff format --check …` | root | Passed |
| `docker run --rm … python -c "urlopen('http://host.docker.internal:<port>/health')"` | root | 200, version 0.9.6 |
| `node gpu_fps.mjs …` against task stack `animama-audiocpp` (heavy slot) | `.animama-drafts/audiocpp-phase1` | Numbers above |

Unrun: the full pre-push suite (P17). Task stack `animama-audiocpp` runs at
`http://localhost:9100` (development mode) for later phases.

Gate G1: the owner listens to server against browser Pocket and confirms that
the built-in voices sound the same. If they do not, Phase 5 stops and the
owner decides, for example voices cloned from their source recordings or a
spec change.

### Phase 2: Server setting, token, client and discovery (backend)

Review tier: high risk (credentials, a security boundary, a migration, the API
and shared contracts).

Requirements: R1, R4, R5 (voice lists), R7 (server reasons), D15, D17 data,
D21. Depends on Phase 1.

Steps:

1. **Migration and storage.** `0005_audiocpp_server` with its ORM model,
   repository and service (P1).
2. **Token.** The managed key `ANIMAMA_CONNECTION_AUDIOCPP_API_KEY` with its
   origin (P2, revised in Phase 2): the credential store, desktop delivery
   (`PUT /_desktop/credentials` accepts it), the origin rule and exclusion
   from owner model connections. Compose already passes managed keys through
   `ANIMAMA_CONNECTION_KEYS_FILE`.
3. **Client.** `adapters/voice/audiocpp_client.py` (P3).
4. **Family metadata.** `scripts/models/audiocpp_families.py` and
   `resources/audiocpp-families.v1.json` (P4).
5. **Discovery.** Model listing enriched from P4, Pocket models separated,
   voice listing, and rate and variant identification by the rule Phase 1
   chose (P5), cached per server version.
6. **Routes and capability (P6).** Hosted parity tests show the capability
   absent there. Regenerate the client (`pnpm openapi-ts` from `src/frontend`)
   and bump `local-http` once for the PR.
7. **Fake server.** `tests/audiocpp_support.py` (P16).

Tests:

- **Address validation:** loopback, `localhost`, `*.localhost` and
  `host.docker.internal` accepted; a LAN address, a public host, credentials in
  the URL and a non-HTTP scheme refused.
- **Token:**
  - sent on every request to the saved server, and to nothing else (including
    after the address changes to another origin);
  - never in logs, responses, capabilities or the database;
  - refused as an owner model connection's key;
  - desktop delivery applies without a restart.
- **Client:** request bodies contain only allowlisted fields; oversized lists,
  oversized audio and malformed SSE fail cleanly with their codes; 401 and 403
  map to `audiocpp_unauthorized`.
- **Discovery:** models enriched by family; an unknown family still listed;
  rate probed once and cached; Pocket models listed separately.
- **Family catalog:** `audiocpp_families.py check` passes; the confirmed-style
  rules match only the two named variants.
- **Migrations:** `tests/test_alembic_fresh_install.py`.

Checks: `uv run pytest -q tests/test_audiocpp_server.py tests/test_audiocpp_client.py tests/test_audiocpp_families.py tests/test_model_key_destinations.py tests/test_runtime_capabilities.py tests/test_alembic_fresh_install.py tests/test_openapi_export.py`;
`uv run ruff check`; `uv run --no-sync python scripts/repository-boundary/check-python-imports.py`;
`uv run python scripts/models/audiocpp_families.py check`;
`pnpm openapi-ts:check` (from `src/frontend`).

Completion: the backend reaches a fake server with and without a token,
reports every reason, and lists models and voices. Review passes.

#### Phase 2 results (2026-11-28)

Starting source `4f5464054` (Phase 1). Implemented as planned, with the
revisions to P2, P5 and P6 recorded above:

- **Storage.** Migration `0005_audiocpp_server` (revision
  `audiocpp_server_20261128`) adds the single-row `audiocpp_server_settings`;
  `ORMAudiocppServerSettings`, its port, repository and
  `AudiocppSettingsService` (address on this computer only, Pocket model ID).
- **Token.** `AUDIOCPP_MANAGED_CREDENTIAL_ENV` in the credential store;
  excluded from owner model connections, loaded at startup, deliverable by the
  desktop vault.
- **Client.** `adapters/voice/audiocpp_client.py`: health, models (with request
  parameters), voices, WAV synthesis and SSE streaming; allowlisted request
  fields, voice-name and option-name checks, bounded responses, no proxies or
  redirects, and `audiocpp_*` codes without the server's text.
- **Family table.** `scripts/models/audiocpp_families.py` and
  `resources/audiocpp-families.v1.json` (63 families from audio.cpp v0.9.6;
  18 supported and streaming), loaded by `domain/audiocpp.py`.
- **Composition and API.** `server/audiocpp.py` (token origin rule, 5 s
  discovery cache, status, Pocket model choice, confirmed-style rule),
  `server/routers/audiocpp.py` and `server/schemas/audiocpp.py`; routes mounted
  only by `create_local_app` and listed as `local` in the route inventory; the
  `audiocpp_tts` runtime capability. `local-http` 28.0.0 and
  `runtime-contracts` 0.28.0 with the regenerated client; the versions in
  `contracts/hosted-web.md` follow. Its `audiocpp_tts` row lands in Phase 4
  with the hosted adapter's refusal. The HTTP API and data model docs describe
  the routes, capability and table.

#### Code Review #1 Findings

Independent `sdlc-reviewer`, high-risk tier, initial round, on the working tree
`4d425a1a` (baseline `4f5464054`). It reran every recorded check (361 passed)
and probed the client with scratch scripts outside the repository.

- **P2-R1-F1 (blocking):** the option check refused name endings, so
  path-valued options from the pinned specs passed (`lora`, `g2p_library`,
  `target_voice`, `source_audio`, `voice_samples`, `model_gguf`, bare `path`
  and others). Phase 3 sends options the model lists, so a host path could
  reach a server with no security model.
- **P2-R1-F2 (blocking):** four reads were unbounded: error bodies (discovery
  and stream), the WAV reply (read whole before the size check), an SSE line
  without a newline, and an endless stream of non-audio events.
- **P2-R1-F3 (blocking):** an exception other than `AudiocppError` escaped
  discovery, so capabilities, `GET /v1/audiocpp` and `PUT` answered 500 and
  the app could not be entered: a tab in the saved address (`httpx.InvalidURL`)
  or a deeply nested reply (`RecursionError`).
- **P2-R1-F4 (blocking):** variant markers were broader than what was measured
  or confirmed: one memory figure covered bf16, q8_0 and q4_0 files, and
  `customvoice` would mark a 0.6B CustomVoice as confirmed style.
- **P2-R1-F5:** a test reached real sockets (no default transport).
- **P2-R1-F6:** any safetensors error mapped to `audiocpp_voice_missing`
  (model-weight errors too), and a failing `/health` or `/v1/models` mapped to
  `audiocpp_model_failed`.
- **P2-R1-F7:** a token saved without its origin was reported as
  `other_address`.
- **P2-R1-F8:** `AUDIOCPP_POCKET_MODEL_NOT_CHOSEN` was unused; two Pocket
  models with none chosen gave `pocket_ready: false` and no reason.
- **P2-R1-F9:** the cache key held whether a token existed, so a corrected
  token waited up to 5 s.
- **P2-R1-F10:** a silent server delayed capability reads by up to 10 s, and a
  server that answered `/health` but refused the token lost its version.
- **P2-R1-F11:** missing tests: the capability absent without
  `audiocpp_enabled`, delivery without a restart, a malformed SSE event, and
  the family script's `validate()`.
- **P2-R1-F12:** records: the `hosted-web.md` row claimed a refusal that
  Phase 4 adds; `http-api.md` lacked `invalid_model_id`; P1 and P6 still
  described a nullable address cleared by `PUT`.
- **P2-R1-F13 (hardening):** `is_this_computer` accepts names such as
  `evil.com\.localhost`, which httpx passes to the resolver unchanged.

#### Code Review #1 Revisions

All findings were verified and accepted.

- **F1:** the client sends only the allowlist `SENT_OPTIONS` (`voice_id`,
  `template_name`, `language`, `instruct`, `max_tokens`, `max_frames`) and
  drops parameters typed `path` or `audio_path` from discovery. The request
  test refuses every name the review listed.
- **F2:** error bodies are read up to 64 KiB, the WAV reply streams under the
  PCM cap, SSE lines are split from bytes with an 8 MiB limit, and a stream
  stops after 100,000 events or a 300 s segment deadline. A test covers each
  path with a 64 MiB counting body.
- **F3:** the settings refuse whitespace and control characters and require a
  DNS name or IP address; the client maps `httpx.InvalidURL` and
  `RecursionError` to codes; discovery turns any other exception into
  `audiocpp_unsupported_server` and logs only its type. Tests cover both inputs
  end to end.
- **F4:** the family table separates `variants` (label and confirmed style by
  marker; Qwen's is `1.7b-customvoice`) from `measured` (exact lowercase file
  names). `validate()` requires exactly the two confirmed variants. Tests
  cover a bf16 file (no memory), a 0.6B CustomVoice (not confirmed) and a
  1.7B Base (labelled, not confirmed).
- **F5:** `_app()` installs a refusing transport by default.
- **F6:** only "failed to open safetensors file" under `embeddings/` means a
  missing voice; a discovery failure is `audiocpp_unsupported_server`.
- **F7:** the token state adds `no_origin`.
- **F8:** status gains `pocket_reason` (`audiocpp_no_pocket_model`,
  `audiocpp_pocket_model_missing`, `audiocpp_pocket_model_not_chosen`).
- **F9:** the cache key includes the credential generation; a test fails when
  the generation is removed from the key.
- **F10:** discovery uses a 3 s timeout (1 s connect) and keeps the health
  result when the model list fails, so a refused token still shows the
  version.
- **F11:** added the four tests, including `tests/test_audiocpp_families.py`.
- **F12:** the `hosted-web.md` row moves to Phase 4 with the refusal (Phase 4
  step 6 says so); `http-api.md` documents `invalid_model_id`,
  `pocket_reason` and the four token states; P1, P5 and P6 match the code.
  Phase 4 now names the managed key and `tests/runtime-ipc.test.ts`.
- **F13:** the settings require a valid DNS name or IP address, so the
  example is refused with `invalid_base_url`.

#### Code Review #2 Findings

Independent `sdlc-reviewer`, high-risk tier, repair round 1, on code tree
`c0f10771` (baseline `4f5464054`). It reran every check (415 passed) and probed
the client. P2-R1-F1 and F3 to F13 are resolved; F2 is partly resolved.

- **P2-R2-F1 (blocking):** the byte caps applied after content decoding. httpx
  decodes a declared `Content-Encoding` before any cap, so a 405-byte brotli or
  590-byte stacked-gzip reply allocated about 256 MiB in `models()`,
  `synthesize()` and `stream()`, and the capability probe could repeat it every
  5 s.
- **P2-R2-F2:** the segment deadline was checked only when a whole line
  arrived, and `synthesize()` and discovery had no overall deadline, so a
  server sending a byte at a time without a newline kept an exchange open.
- **P2-R2-F3:** parameters typed `path_list` or `audio_path_list` (for example
  Ming 3.0's `speaker_embedding_file`) still reached `AudiocppModel.options`;
  `speech_body` refused them.
- **P2-R2-F4 (note for Phase 3):** option values were checked only by length;
  `voice_id` will come from Anima preferences.

#### Code Review #2 Revisions

All findings were verified and accepted.

- **F1:** requests send `Accept-Encoding: identity`, a reply with any content
  encoding is refused before its body is read (`audiocpp_unsupported_server`;
  an encoded error body is classified by its status), and bodies are read raw.
  Tests send a gzip body that would expand to 64 MiB to each call and assert
  that no byte was read. The reviewer's probe now reads 0 bytes with no memory
  growth.
- **F2:** discovery exchanges have a 5 s overall deadline and a WAV segment
  300 s. A stream bounds its request and headers and every wait for bytes by
  the segment deadline; each wait is bounded separately, because a timeout
  cannot span the generator's yields. An error body gets 5 s. The WAV
  request's read timeout rises to 300 s so a slow non-streaming model is not
  cut off at 120 s (R7). Tests trickle bytes without newlines, comment lines,
  a stalled response and slow discovery replies; each fails within 2 s of its
  patched deadline. Concurrent probes during one slow discovery remain, now
  each bounded.
- **F3:** discovery keeps only parameters of types that never name a path
  (`bool`, `int`, `float`, `string`, `enum`, `string_list`, `float_list`);
  path types, their lists, untyped and unknown types are dropped. All
  text-to-speech request parameters in the pinned specs declare a type.
- **F4:** `voice_id`, `template_name` and `language` values must be names,
  `max_tokens` and `max_frames` positive counts, and `instruct` a sentence of
  1 to 4000 characters. Phase 3 still checks a voice against the model's list.
- P3 in the Decision Log now describes the deadlines and the encoding rule.

#### Code Review #3 Findings and Revisions

Independent `sdlc-reviewer`, high-risk tier, repair round 2 (the last), on
code tree `5a0cb2d8`. P2-R2-F1 to F4 are resolved, and no finding blocks. It
probed real loopback sockets: a 256 MiB brotli body was refused with a 0.3 MiB
peak, every deadline case ended on time with the connection closed, and seven
cancellation scenarios left no connection, task or warning behind. The
non-blocking findings were verified and handled before the commit:

- **P2-R3-F1 (accepted):** after a speech reply began, a stall gave
  `audiocpp_busy` and a dropped connection `audiocpp_server_unreachable`, and
  the rule was written nowhere. Any failure after the reply began is now
  `audiocpp_stream_failed`; no answer within the deadline stays
  `audiocpp_busy`. The module docstring and P7 state the rule, and tests cover
  a lost connection and a trickling WAV after headers, and a WAV whose headers
  never come.
- **P2-R3-F2 (accepted):** an error body that broke off mid-read raised an
  httpx error and became `audiocpp_server_unreachable`. Such a body is now
  classified by its status, with a test for 503 and 500.
- **P2-R3-F3 (accepted):** successful tests used replies httpx had read in
  advance, so the read path to a body's natural end was never exercised. The
  fake server's `StreamedTransport` now delivers every reply in small chunks,
  as a connection does. The client lost its branch for pre-read bodies; such a
  reply now counts as unsupported. New tests read replies split into 7-byte
  pieces, a stream ending without `[DONE]` or a final newline, and a chunked
  44.1 kHz stereo WAV.
- **P2-R3-F4 (accepted):** a parameter whose `type` was a list raised
  `TypeError`; non-string types are now skipped, with a test.
- **P2-R3-F5 (accepted):** P5 now states the safe-type allowlist.
- **P2-R3-F6 (accepted):** Ming 3.0 Audio Tiny names 6 of its 484 voices in
  Chinese, which the ASCII name rule dropped. A built-in voice ID is a preset
  key, not a file, so it may now use letters of any script but no separator or
  `..`; Pocket's file-backed voice names stay ASCII. A test covers both.

Phase 2 check record (worktree `stoic-hypatia-5417de`, tree
`c51c7135c253a8a0bae2049e3ad13aaa0331f65e`: `4f5464054` plus the Phase 2
changes after Code Review #3's non-blocking fixes, with this plan file at its
`4f5464054` content; Code Review #3 reran the checks on `5a0cb2d8` with 434
passed):

| Command | Directory | Result |
|---|---|---|
| `uv run pytest -q tests/test_audiocpp_server.py tests/test_audiocpp_client.py tests/test_audiocpp_families.py tests/test_product_http_inventory.py tests/test_runtime_capabilities.py tests/test_openapi_export.py tests/test_alembic_fresh_install.py tests/test_web_search_api.py tests/test_web_search_backends.py tests/test_desktop_credentials_route.py tests/test_model_key_destinations.py tests/test_local_http_admission.py tests/live/test_audiocpp_contract.py` (heavy slot) | root | 444 passed, 11 skipped (live, no server) |
| `uv run ruff check`; `make format-check` | root | Passed |
| `uv run mypy src/backend/animama tests` (heavy slot) | root | No issues in 989 files |
| `uv run --no-sync python scripts/repository-boundary/check-python-imports.py` | root | 0 forbidden edges |
| `uv run python scripts/models/audiocpp_families.py check --source <pinned v0.9.6 checkout>` | root | 63 families, valid; regenerates identically |
| `pnpm -s openapi-ts`, then `pnpm -s openapi-ts:check` | `src/frontend` | Generated SDK is current (17 files) |
| `python3 scripts/public-release/check_source.py` | root | Every tracked file covered once |
| Client smoke against the Phase 1 `bearer_auth` build serving Pocket (offline and streaming; heavy slot), rerun on the final tree | root | Health, models with options, WAV 24 kHz mono in 0.34 s, stream first audio 0.10 s; unknown model `audiocpp_model_missing`, missing voice `audiocpp_voice_missing`, no token `audiocpp_unauthorized`; the token absent from the server log |
| Code Review #2's `probe_decode.py` and `probe_pathlist.py` (scratch, not tracked) | root | Encoded replies refused with 0 bytes read and no memory growth; path-list parameters absent from discovery |

Unrun: the full pre-push suite (P17) and the live contract test against a
server (unchanged since Phase 1 apart from type annotations).

### Phase 3: The audio.cpp voice on the finalized-speech path (backend)

Review tier: high risk (shared contracts, chat streaming).

Requirements: R3, R5, R6, R7. Depends on Phase 2.

Steps:

1. **Descriptor refactor.** Replace the Gemini constants in
   `FinalizedTtsStreamBootstrap` with a provider descriptor (port, label,
   codes, text preparer, model and voice resolver, output format). Gemini's
   behaviour and golden frames stay identical.
2. **Port.** An optional `ChatTurnServices.audiocpp_speech` port, with the local
   `server/audiocpp_tts_service.py`:
   - streams from the server (or calls a non-streaming model per segment, P9);
   - downmixes stereo;
   - frames at the native rate (`pcm_<rate>`; frame size from the rate in
     `server/finalized_speech.py`);
   - generates silence at the run's rate;
   - applies an in-flight limit and safe error text.
3. **Dispatch.** `audiocpp` joins the provider Literal, the options allowlist,
   the server-spoken providers and the no-tag prompt providers. Model and voice
   resolve on the server from `speech.audiocpp` (P11).
4. **Text and tone.** Tags stripped and emoji dropped (P10); the style sentence
   only for `confirmed_style` variants (R6).
5. **Voices.** A built-in voice is checked against the server's list. A clone
   uses the bound `audiocpp-reference-v1` content: the `engine_reference` WAV
   as base64 `voice_ref`, plus the transcript as `reference_text`. Validation
   for the new codec, and for the optional `engine_reference` role on Pocket's
   codec, goes in `content_voice.py`. Library and package export leave out
   audio.cpp clones and strip `engine_reference`.
6. **Failures.** Each R7 reason produces `tts.error` with its code and leaves
   the reply visible.
7. **Golden frames.** Add a golden SSE fixture for an audio.cpp run.

Tests:

- **Finalized cases** in `tests/test_anima_chat_sse.py`, mirrored for
  `audiocpp`:
  - a 44.1 kHz model frames as `pcm_44100`, and a stereo model as mono;
  - a non-streaming model is framed the same way;
  - the tone sentence reaches a confirmed model only;
  - no tag reaches any server request;
  - a missing model, a rejected token, an unreachable server and a mid-stream
    error each yield their code;
  - cancellation closes the server stream.
- **Golden frames:** Gemini's fixture unchanged; the new audio.cpp fixture.
- **Prompt:** the audio-tag prompt omits tags for `audiocpp`.
- **Export:** a content package export leaves out an audio.cpp clone and any
  `engine_reference` file.
- **Hosted:** a composition with no port produces no speech frames.

Checks: `uv run pytest -q tests/test_anima_chat_sse.py tests/test_chat_sse_golden.py tests/test_gemini_tts.py tests/test_audio_tags.py tests/test_speech_tags_prompt.py tests/test_audiocpp_tts.py tests/test_content_package_voice_export.py`;
`uv run ruff check`; `pnpm openapi-ts:check`.

Completion: a chat turn with the fake server streams correct frames for both
rates, every failure is visible, and Gemini is unchanged. Review passes.

#### Phase 3 results (2026-11-28)

Starting source `686543d74` (Phase 2). Implemented as planned:

- **Descriptors.** `FinalizedTtsStreamBootstrap` takes a `FinalizedProvider`:
  `GeminiFinalizedProvider` (unchanged frames; every Gemini test and golden
  frame passes unchanged, while its two bootstrap warnings now log the
  exception type and code instead of its text) and `AudiocppFinalizedProvider`. The run's
  `output_format` comes from its latest prepared segment, so the paragraph
  pause is silence at the run's rate. The bootstrap now closes each provider
  stream when its batch ends or the reply is cancelled.
- **Port.** `AudiocppSpeechPort` takes the resolved `AudiocppVoiceChoice` whole
  (model, built-in voice or clone reference and transcript) rather than a
  `voice_id` string; `ChatTurnServices.audiocpp_speech` is `None` where a
  composition offers none. The local `server/audiocpp_tts_service.py` reads the
  saved server once per reply and keeps P5's rule: a model whose format is not
  cached speaks its first segment as a WAV during preparation, so that segment
  waits for its whole synthesis. It downmixes stereo, cuts 0.2 s frames at the
  model's rate, sends a built-in voice as `voice_id` and a server-listed voice
  as `voice`, limits requests to two at once and flushes audio received before
  a mid-stream failure.
- **Dispatch and text.** `audiocpp` joins the dispatch provider values and the
  server-spoken providers; the Speech section already writes no tags for it.
  `TaglessSpeechText` (`domain/audio_tags.py`) drops every tag and bracket, as
  Gemini's preparer does for tags it does not perform.
- **Voices.** `anima_audiocpp_voice` reads `speech.audiocpp` defensively and
  refuses a malformed voice entry; a clone is the Anima's equipped Voice
  content (only the voice slot is read), which must use the
  `audiocpp-reference-v1` codec (`read_audiocpp_clone`, bounded and
  re-validated). `content_voice.py` validates the new codec, whose transcript
  is optional as P12 says, and the optional Pocket `engine_reference`. Package export strips `engine_reference` with
  `source_sample`, and an Anima package leaves out an audio.cpp clone. Library
  export cannot select a voice at all (voices are not package roots), so it
  needs no change.
- **Records.** Golden transcript `tests/fixtures/chat_sse_golden/tts-audiocpp.sse`;
  the voice, chat and HTTP API docs describe the provider, codec and codes;
  the generated client lists `audiocpp` (`local-http` stays 28.0.0 for the PR).
  The export tests live in `tests/test_audiocpp_voice_content.py` rather than
  `tests/test_content_package_voice_export.py`.

#### Code Review #1 Findings

Independent `sdlc-reviewer`, high-risk tier, initial round, on code tree
`ed0707a6` (baseline `686543d74`). It reran every check (669 and 1918 passed),
drove the real bootstrap and port against the Phase 1 server, and confirmed
the acceptance criteria apart from F1.

- **P3-R1-F1 (blocking):** the voices route lists the server's presets,
  cached voices and voice files, but a reply sent a voice only as the
  `voice_id` option and refused any other, so a listed voice (for example a
  BreezeTTS 2 preset) always failed with `audiocpp_voice_missing`. The voice
  docs disagreed with the HTTP API docs.
- **P3-R1-F2:** every audio.cpp clone needed a transcript, against P12
  ("required when P4 says the model needs one"), while the speech code handled
  a missing one.
- **P3-R1-F3:** `ChatTurnServices.audiocpp_speech` is a new obligation on every
  composition, and the hosted one lacks it; unrecorded.
- **P3-R1-F4:** a malformed voice entry spoke the model's default voice,
  substituting a voice against R7.
- **P3-R1-F5:** the clone path built the whole loadout to find the voice slot
  (43–160 ms per reply on the task stack).
- **P3-R1-F6:** a segment spoken as a WAV arrived as one frame (a 15 s
  sentence at 44.1 kHz would be about 1.8 MB of base64 in one event).
- **P3-R1-F7:** the provider `model_id` docstring was inaccurate for audio.cpp;
  setup-failure frames named `pcm_24000` rather than the run's format;
  Gemini's bootstrap warnings changed although the records said its behaviour
  was unchanged.
- **P3-R1-F8 (optional):** the built-in voice rule was repeated in `tts.py`;
  the clone file checks repeat the Pocket source-sample check.

#### Code Review #1 Revisions

- **F1, accepted:** one rule for both sides. A voice the model declares goes as
  the `voice_id` option; any other voice must be one the server lists for the
  model (asked once per reply) and goes as the request's `voice`. A new test
  lists every model's voices through the route and speaks each one, checking
  the field it was sent in. The voice, HTTP API and plan (P5) texts agree.
- **F2, accepted:** the transcript is optional in the codec; Qwen3-TTS and
  BreezeTTS 2 still refuse a clone without one. Tests cover a clone without a
  transcript (valid, read with none) and the refusal.
- **F3, accepted:** recorded as P23, for the PR's Cloud notes.
- **F4, accepted:** only an absent voice speaks the model's own voice; any
  other entry that is not a built-in voice or a clone is refused with
  `audiocpp_voice_missing`, with tests.
- **F5, accepted:** `AnimaLoadoutService.voice_item_id` reads only the voice
  slot's row.
- **F6, accepted:** the port cuts audio into 0.2 s frames, so a WAV segment
  arrives as many frames; a test speaks a 1 s WAV as five frames.
- **F7, accepted:** the docstring is corrected, every bootstrap error frame
  carries the run's format (Gemini's stay `pcm_24000`), and the results above
  record the log change, kept because exception text from a provider can name
  host paths.
- **F8:** the voice and model ID rules now live in `domain/audiocpp.py` and
  serve the client, the route and the turn. The clone file checks keep their
  own codes, because Pocket's diagnostic codes are pinned by existing tests.

#### Code Review #2 Findings

Independent `sdlc-reviewer`, high-risk tier, repair round 1, on code tree
`2ff01729`. P3-R1-F2, F3, F4, F6 and F7 are resolved and F8 partly; F1 and F5
are fixed as reported, but their fixes caused two blocking defects. It reran
every check (671 passed, and 2267 across 145 broader files).

- **P3-R2-F1 (blocking, from the F5 fix):** `voice_item_id` returned any item
  in the voice slot, where `read_model` kept only valid, parseable ones; an
  equipped clone that turned invalid gave the catch-all
  `audiocpp_stream_setup_failed`, or kept speaking although the library
  showed it unavailable.
- **P3-R2-F2 (blocking, from the F1 fix):** a server-listed name went as
  `voice` to any family. audio.cpp lists its voice files for every model and
  turns a named file into a cloning reference, which a model that cannot clone
  (Kokoro, for example) ignores, speaking its default voice with no error,
  against R7.
- **P3-R2-F3:** the client listed voice names containing `..`, which a reply
  then refused.
- **P3-R2-F4:** the client listed model IDs starting with `.`, which the voices
  route and the Anima setting refuse.
- **P3-R2-F5:** `finalized_speech.py` still said frames are at least 0.2 s,
  while audio.cpp cut exact frames in its own code.
- **P3-R2-F6:** when to ask for the voice list repeated `speech_request`'s
  branch order.
- **P3-R2-F7:** no tests for an error frame after a prepared segment carrying
  the run's format, or for a voice list that fails during a reply.
- **P3-R2-F8:** records: P5 overstated; P23 before P22; the broad check's
  description did not reproduce its count; an import alias in a test.

#### Code Review #2 Revisions

All findings were verified and accepted.

- **F1:** a clone counts only when its item is valid, has a revision and
  parses, as the loadout requires; anything else is `audiocpp_voice_missing`.
  Tests invalidate an equipped clone two ways (an unparseable descriptor, a
  stray file) and fail when the check is removed.
- **F2:** `lists_server_voices` and `voice_route` in `server/audiocpp.py` hold
  one rule for the voices route and the reply: listed voices only for families
  the table marks as cloning. Kokoro and an unknown family are now offered
  only their built-in voices, and a Kokoro reply naming a voice file is
  refused before any request.
- **F3, F4:** the client lists only voice names a request may send and only
  model IDs that pass the shared rule, with a test.
- **F5:** `pop_exact_pcm_frames` in `finalized_speech.py` serves the port, and
  the module describes both framings.
- **F6:** the reply asks for the voice list exactly when `voice_route` says
  `listed`.
- **F7:** tests cover a busy refusal after a 44.1 kHz segment (its error names
  `pcm_44100`) and a voice list that fails during a reply (its code, and no
  speech request).
- **F8:** P5 corrected and P23 moved; the check record gives the exact
  command; the alias is gone.

#### Code Review #3 Findings and Revisions

Independent `sdlc-reviewer`, high-risk tier, repair round 2 (the last), on code
tree `d8042bee`. P3-R2-F1 to F7 are resolved and F8 partly; no finding blocks.
It reran every check (677 and 1843 passed), probed the clone validity rule
with mutations, and drove a family matrix with the fake server and the live
Phase 1 build. Its non-blocking findings were verified and handled before the
commit; these changes are covered by the final integration review.

- **P3-R3-F1 (accepted, R7):** Qwen3-TTS 1.7B VoiceDesign speaks only from its
  instruction and ignores built-in and listed voices, so it was offered voices
  that let another voice speak. The table now marks that variant as taking no
  voice (`voices: false`); `takes_voices` makes the route offer none and a
  reply refuse any, with a test.
- **P3-R3-F2 (accepted, R5):** XTTS v2 speaks from a reference but declares no
  `clone` task, so it lost the server's voice files. The generator now counts a
  TTS `speaker_reference` capability as cloning. VibeVoice declares neither and
  stays non-cloning, so it is offered only its own voice; a preset that only
  sets options on a non-cloning family is not offered either (pick its
  built-in voice instead). Both are recorded limits.
- **P3-R3-F3 (accepted):** P4 and P5 now describe the unknown-family and
  offered-voice rules as implemented.
- **P3-R3-F4 (accepted):** the Pocket model setting uses the shared model ID
  rule, so a saved choice can always match a listed model; the HTTP API doc
  and a parametrized test follow.
- **P3-R3-F5 (accepted):** a test makes a valid clone's projection fail to
  parse and expects `audiocpp_voice_missing`.
- **P3-R3-F6 (accepted, R7):** a clone reference no longer goes to a family
  Animama does not know, which might ignore it; a test covers the refusal.

Phase 3 check record (worktree `stoic-hypatia-5417de`, tree
`6c39a020a2e2d76a2d57b3fce946192a98ca6848`: `686543d74` plus the Phase 3
changes after Code Review #3's non-blocking revisions, with this plan file at
its `686543d74` content; Code Review #3 reran the checks on `d8042bee` with 677
and 1843 passed):

| Command | Directory | Result |
|---|---|---|
| `uv run pytest -q` on the Phase 3 files (`test_anima_chat_sse`, `test_chat_sse_golden`, `test_gemini_tts`, `test_audio_tags`, `test_speech_tags_prompt`, `test_audiocpp_tts`, `test_content_package_voice_export`, `test_audiocpp_voice_content`, `test_pocket_voice_content`, `test_content_package_voice_admission`, `test_anima_creation_voice`, `test_main_structured_response`, the three Phase 2 audio.cpp files, `test_openapi_export`, `test_product_http_inventory`, `test_chat_message_readers_audio_tags`, `test_gemini_voice_samples`, `test_anima_voice_catalog_api`, `test_pocket_voice_set`, `test_non_portable_packages`, `test_content_package_export_review`) (heavy slot) | root | 685 passed |
| `bash -c 'uv run pytest -q -n 2 $(ls tests/test_*.py \| grep -iE "content\|loadout\|anima_runtime\|chat_\|voice\|tts\|speech\|package\|typed\|dispatch\|options\|portable\|creation")'` (heavy slot) | root | 1846 passed |
| `tests/test_chat_sse_golden.py` twice without recording | root | 8 passed each time |
| Each export fix reverted in turn | root | The export test fails both times |
| `uv run ruff check`; `make format-check` | root | Passed |
| `uv run mypy src/backend/animama tests` (heavy slot) | root | No issues in 992 files |
| `uv run --no-sync python scripts/repository-boundary/check-python-imports.py` | root | 0 forbidden edges |
| `uv run python scripts/models/audiocpp_families.py check --source <pinned v0.9.6 checkout>` | root | 63 families, valid; regenerates identically |
| `pnpm -s openapi-ts`, then `pnpm -s openapi-ts:check` | `src/frontend` | Generated SDK is current (17 files) |
| `pnpm -s check` (heavy slot) | `src/frontend` | Passed |
| `python3 scripts/public-release/check_source.py` | root | Every tracked file covered once |
| `LocalAudiocppSpeech` against the Phase 1 `bearer_auth` build serving Pocket (scratch harness; heavy slot), rerun after the revisions | root | First segment as a WAV (0.44 s), second streamed (0.16 s), both `pcm_24000` and `done`; unknown model refused `audiocpp_model_missing`; missing voice ends with `audiocpp_voice_missing`; the token absent from the server log |

Unrun: the full pre-push suite (P17), a whole chat turn against a real server
(Phase 4's manual check), and the browser playing `pcm_<rate>` frames
(Phase 4).

### Phase 4: The audio.cpp voice in the app (frontend and desktop vault)

Review tier: high risk (generated client, shared playback, credentials UI).

Requirements: R1 (settings), R3–R7 (UI), D15, D17, P14. Depends on Phases 2–3.

Steps:

1. **Provider.** Provider `audiocpp` in `tts-provider.ts` and `preferences.ts`:
   offered by capability, never chosen automatically, supported with Web Audio
   alone. App Settings stops writing a downgrade over a saved `audiocpp`
   choice (P14).
2. **Playback.**
   - `useTtsPlayback` records a per-run mode (browser Pocket, server audio,
     realtime).
   - `useFinalizedTtsRuntime` takes each run's rate from `output_format`,
     decodes little-endian explicitly, carries an odd byte over, tags the PCM
     tap with the real provider and keeps error codes.
   - Lip-sync text is stripped of tags and emoji for `audiocpp`.
   - Add `audiocpp` to the lip-sync provider sets, the product-ui unions and
     the `useChatSse` frame fields.
3. **Dispatch.** The dispatch builder for `audiocpp`, after the client is
   regenerated.
4. **Server settings.** The "audio.cpp server" section (P14), modelled on
   `ModelConnectionDialog`, with the no-token warning and a link to the
   guidance. Desktop: the token field writes the managed key
   `ANIMAMA_CONNECTION_AUDIOCPP_API_KEY` with the saved server's origin through
   `applyCredentialChanges`, as the web search settings do (P2, revised in
   Phase 2; no vault code change). Self-host: the two variable names and
   whether a token applies (`token` state).
5. **Anima voice section.** A model picker and a voice picker
   (`GeminiVoicePicker` and `PocketVoiceList` patterns), the language notice
   (D17), and audio.cpp clones: upload, transcript (required when P4 says so),
   the browser-written `engine_reference` WAV and a codec-aware clone library.
   Switching provider asks before unbinding a clone of the other codec.
6. **Errors and strings.** Codes are worded through `errors:` and
   `userVisibleCodes.json`. Every string goes through i18n in all five
   locales, with `audio.cpp` added to `i18n/terms.json` (`keep: true`). Bump
   the product-ui declaration version if its emitted declarations change.
   Hosted admission refuses `audiocpp_tts`, and `contracts/hosted-web.md`
   gains its row.

Tests:

- **Vitest:** provider and offers; dispatch; per-rate playback (24 and 44.1 kHz,
  an odd byte split across frames); the lip-sync provider; the settings section
  and warning; the credentials panel field; the clone save writing WAV and
  transcript; no provider downgrade.
- **Desktop:** the vault accepts and delivers
  `ANIMAMA_CONNECTION_AUDIOCPP_API_KEY` with its origin
  (`tests/runtime-ipc.test.ts`).
- **product-ui chat-lifecycle** cases for `audiocpp`.
- **Browser test:** the voice settings on the task stack (`pnpm web:test:browser`
  for the touched specs).

Checks: `pnpm verify`; `pnpm i18n:check`; `pnpm openapi-ts:check`;
`pnpm desktop:test -- tests/runtime-ipc.test.ts`; targeted
`pnpm web:test:browser` specs; `pnpm --filter @animama/product-ui test`.

Manual: on a task stack with a server reached through `host.docker.internal`,
set the server, choose `audiocpp`, speak with a built-in voice and a clone,
stop the server and check the visible failure. Desktop size first, then a
narrow width.

Completion: the owner-visible flow works end to end on the task stack. Review
passes.

#### Phase 4 results (2026-11-28)

Starting source `0278651c1` (Phase 3). Implemented as planned, except where
noted:

- **Provider.** `audiocpp` is a `TtsProviderPreference`, supported with Web
  Audio alone and never chosen automatically. `ttsProviderOffers` offers it
  wherever the composition reports `audiocpp_tts`, server set or not. So a
  saved choice is spoken by no other voice: with no server set, or a stopped
  one, the reply says why (`audiocpp_server_not_set`, `…_unreachable`; R7,
  D6). An Anima chooses it only while a server is set (R3).
  **Deviation (P14):** the server form lives under the provider's tab in App
  Settings → Voice, so App Settings lists `audiocpp` before a server is set,
  and resolving the saved choice with the same offers means it never writes
  another provider over a saved `audiocpp`.
  **Deviation (step 2):** a per-run playback mode waits for Phase 5, whose
  fallback needs it. Phase 4 routes each event by the provider resolved for
  its run, as Gemini did.
- **Playback.** `useFinalizedTtsRuntime` plays each chunk at the rate its
  `output_format` names, decodes little-endian with a carried odd byte, tags
  the PCM tap with the run's provider and fails with the frame's code, so the
  warning is worded from `errors:audiocpp`. `useTtsPlayback` prepares
  finalized runs per provider and gives lip-sync the tagless text
  (`createTaglessSpeechText` in product-ui). `audiocpp` joins the lip-sync
  provider sets, the capture files, the product-ui speech policy union and the
  chat session's finalized-audio choice.
- **Server settings.** `ui/settings/audiocpp/` holds the section: address,
  status and version, token state, the no-token warning, Forget server, the
  model list with family facts and D17's language notice, and the guide link
  to "Run an audio.cpp server" in `local-models.md`, which Phase 6 writes.
  The desktop token field writes
  `ANIMAMA_CONNECTION_AUDIOCPP_API_KEY` with the saved address's origin through
  `applyCredentialChanges`; Forget server also removes it. **Refinement
  (R1):** the warning appears only when the server listed its models without
  a token. A server built with `bearer_auth` answers `/health` without one and
  refuses the model list, which shows as `audiocpp_unauthorized` ("requires a
  token that matches its own"). Family names that already carry their variant
  (BreezeTTS 2, Ming 3.0 TTS 0.5B) are not repeated.
- **Anima voice section.** `AudiocppVoiceSection` offers the server's models,
  the model's own voice, its built-in voices and, for a cloning model, the
  owner's audio.cpp clones (a model that needs a transcript lists clones
  without one as unavailable), with D17's language notice; the notice is
  given only for families that list language tags. Choosing a clone equips it
  first; a switch to another model keeps a clone choice only where that model
  clones and has the transcript it needs. The owner's audio.cpp clones are
  listed for deletion through the shared confirmation. The clone form reuses
  Pocket cloning's name field, upload control, strings, identity and file
  checks (`voiceCloneIdentity`), and writes a 24 kHz mono WAV reference of at
  most 15 s plus the optional transcript. `useVoiceClones` filters by codec.
  Switching provider, or equipping an audio.cpp clone over a Pocket one, asks
  first. **Deviation:** the Pocket model choice waits for
  Phase 5, since G1 may change that phase.
- **Errors, strings, contracts.** The `errors:audiocpp` area and
  `userVisibleCodes.json` word every code the section and replies show; all
  strings are in five locales and `audio.cpp` is a kept term. Hosted admission
  refuses `audiocpp_tts` (`contracts/hosted-web.md` row); product-ui is 0.24.0
  because its declarations changed. The desktop test pins the vault's
  delivery of the token with its origin in `tests/runtime-state.test.ts`: the
  IPC layer already admits any managed connection name by pattern. The model
  list's `clone` flag now uses the reply's rule (`takes_clones`), so a
  VoiceDesign variant is offered no clones.

Manual check (2026-11-28) on task stack `animama-audiocpp` (development mode,
`http://localhost:9100`), driven with headless Chromium at 1440×900 because
the session's browser pane was hidden. The upstream v0.9.6 release served
Kokoro, Ming 3.0 TTS 0.5B and Pocket on loopback, reached through
`host.docker.internal`:

- App Settings → Voice listed audio.cpp before a server was set. Saving the
  address showed "Connected to audio.cpp 0.9.6.", the self-host token text,
  the no-token warning and both non-Pocket models with their facts.
- Annie's Voices section saved Kokoro with one of its 54 built-in voices, then
  Ming with its own voice, then a clone saved from a 6 s local recording.
- Spoken turns: Kokoro sent eight `pcm_24000` frames and the browser played
  1.6 s tagged `audiocpp`; Ming played 6.6 s at 44.1 kHz over two parts; the
  clone played 1.3 s at 44.1 kHz with no error. With the server stopped, the
  turn got one `audiocpp_server_unreachable` frame and the toast "The audio.cpp
  server could not be reached. Check that it is running at the saved address."
- The Phase 1 `bearer_auth` build (Pocket only) with no token set showed the
  token refusal and no open-server warning.
- At 390×844 the settings section and the Anima section laid out without
  clipping; only the existing scrollable section list extends past the dialog.

Not checked here: the desktop token field in a real Electron window and how
the clone sounds; component tests cover the field, and G2 covers both.

Phase 4 check record (worktree `stoic-hypatia-5417de`, tree
`2daafefb579def24a5e90633971d4b97255b4332`: `0278651c1` plus the Phase 4
changes after Code Review #3's fix, with this plan file at its `0278651c1`
content). Rows marked ‡ ran on `290eefc4`, which differs only by that fix to a
backend test fake; rows marked † ran on `305e025e` and are unaffected by the
changes since, which touch the audio.cpp section, its tests and the backend
speech port:

| Command | Directory | Result |
|---|---|---|
| `pnpm -s verify` ‡ (heavy slot) | `src/frontend` | Passed: 744 test files, 7164 tests (2 skipped), lint, types and build |
| `pnpm -s i18n:check`; `pnpm -s openapi-ts:check` ‡ | `src/frontend` | Passed; Generated SDK is current (17 files) |
| `pnpm -s prettier:check` ‡ | `src/frontend` | Passed |
| `uv run --no-sync mypy src/backend/animama tests` (heavy slot) | root | No issues in 992 files |
| `uv run --no-sync pytest -q` on `test_audiocpp_tts`, `_server`, `_families`, `_client`, `_voice_content`, `test_audio_tags`, `test_anima_chat_sse`, `test_chat_sse_golden`, `test_product_http_chat_turns`, `test_openapi_export` (heavy slot) | root | 506 passed |
| `uv run --no-sync ruff check`; `ruff format --check src/backend/animama tests` | root | Passed |
| `python3 scripts/public-release/check_source.py` ‡ | root | Every tracked file covered once |
| `node --test --test-concurrency=1 scripts/voice-clone-library.browser.test.mjs scripts/hosted-composition.browser.test.mjs` ‡ (heavy slot, run alone) | `src/frontend/web` | 34 passed. Two hosted sign-out cases timed out at 30 s in two earlier runs made while another heavy job ran; the hosted spec alone passed three times (29 each) |
| `pnpm desktop:test` † (without `-s`, whose silence reaches the packaging probe's nested pnpm) | `src/frontend` | 683 passed, 14 skipped |
| `pnpm -s --filter @animama/product-ui test`, on `3f8c215a`; no product-ui source changed since | `src/frontend` | 52 passed |
| Mutation probes: either codec confirmation, the Anima menu's server check, the router's clone flag, the server check before the Anima's model | `src/frontend/web`, root | Each fails one test |
| The manual check above, plus after the revisions: forgetting the server (the next reply's toast said no server is set; nothing else spoke), the Anima section's reason without a model request, and deleting a clone through the new list (an in-use clone is refused with the Anima named) | `.animama-drafts/audiocpp-phase4` | As described |

Unrun: the full pre-push suite (P17), a real Electron window and listening
(G2).

#### Code Review #1 Findings

Independent `sdlc-reviewer`, high-risk tier, initial review, on code tree
`3f8c215a` (the full tree with plan edits, `48019c85`, was unchanged after
it). It reran the affected checks: `pnpm -s verify` (7153 tests),
`openapi-ts:check`, product-ui (52), `desktop:test` (683 passed without `-s`),
the two browser specs (34), `packages:check`, the audio-tag tests (132) and the
licence check.

- **P4-R1-F1 (blocking, R7, D6):** with no server set, a saved audio.cpp
  choice was spoken by another provider, usually ElevenLabs, while App
  Settings still showed audio.cpp; the backend's `audiocpp_server_not_set`
  notice could never appear. The record's "(spec R1)" justification was
  wrong, and the playback tests' resolver mock hid it.
- **P4-R1-F2 (blocking, D17):** the language notice warned under every
  locale for the ten families whose lists hold descriptions, such as "auto",
  "80+ languages" or language names.
- **P4-R1-F3 (blocking, step 5, R5):** audio.cpp clones could not be deleted
  anywhere; the only Voice delete sat in the Pocket section.
- **P4-R1-F4:** a model switch kept a clone choice that the new model's
  transcript rule refuses.
- **P4-R1-F5:** the model list reported `clone` by family, so Qwen3-TTS 1.7B
  VoiceDesign was offered clones that every reply refuses.
- **P4-R1-F6:** the section's selects dropped rejections (a dismissed
  confirmation, a failed save) as unhandled.
- **P4-R1-F7:** no tests for the codec confirmations' confirm and cancel paths,
  the provider-switch question, App Settings' offers or the clone form's save.
- **P4-R1-F8:** a failed voice list said nothing.
- **P4-R1-F9:** clone preparation repeated Pocket's identity and file checks,
  and the decoder resampled the whole recording before trimming it.
- **P4-R1-F10:** the codec confirmation returned focus nowhere, and the
  memory figure was not formatted for the locale.
- **P4-R1-F11:** records and docs: `gemini-tts.md` still described Gemini
  as the only pushed-audio provider at 24 kHz; step 2's per-run mode was not
  recorded as deferred; P14's language notice was missing from App Settings;
  the desktop test failure needed its cause.

The reviewer judged the other deviations sound and found nothing in the token
boundary, hosted refusal, version, playback, query keys, i18n, licences or
generated code.

#### Code Review #1 Revisions

All findings were verified and accepted.

- **F1:** `ttsProviderOffers` offers audio.cpp wherever the composition
  reports it, so a reply with no server set says why; `ttsSettingsOffers` is
  gone. The Anima menu offers it only while a server is set (R3), and an Anima
  already on it keeps its section, which shows the reason. A resolver test
  pins the no-substitution rule with the real resolver; the Voice section test
  fails if the menu ignores the server.
- **F2:** the notice is given only when every listed entry is a language tag;
  a test covers the five kinds of description.
- **F3:** the audio.cpp section lists the owner's clones with a delete button
  that opens the shared confirmation, now one dialog for both clone kinds;
  focus returns to the button, or to the model picker after a delete.
- **F4:** a switch keeps a clone choice only where the model clones and the
  transcript rule allows it, with a test.
- **F5:** `takes_clones` (`server/audiocpp.py`) is the one rule for the model
  list's `clone` flag, the listed voices and a reply's reference; the
  VoiceDesign test asserts `clone: false` and fails with the old rule.
- **F6:** the selects catch rejections; the parent already reports a failed
  save, and a dismissed confirmation is no failure.
- **F7:** `VoiceLoadoutSection.audiocpp.test.tsx` now renders interactively:
  equipping over a Pocket clone (cancel keeps it, confirm equips), switching
  to Pocket (the clone is removed before the provider is saved) and the shared
  delete. Removing either confirmation, or the menu's server check, fails one
  test each. The clone form's save and failure paths have tests. App Settings
  and replies now share `ttsProviderOffers`, pinned by the resolver test.
- **F8:** a failed voice list shows its worded reason, with a test.
- **F9:** `voiceCloneIdentity` (`lib/speech/pocket/voice-clones.ts`) names and
  checks a clone for both codecs; the decoder resamples at most 15 s.
- **F10:** the codec confirmation returns focus to the control that asked;
  the memory figure uses `useFormatters()`, with a test.
- **F11:** `gemini-tts.md`, `chat.md` and `elevenlabs-tts.md` name audio.cpp
  where they listed Gemini alone; `voice.md` stays with Phase 6. The results
  above record the step 2 deviation and the corrected provider rule, and App
  Settings' model list shows the language notice. The desktop test fails only
  under `pnpm -s`: the silent flag reaches the probe's nested pnpm, which then
  prints no reason; without `-s` it passes.

#### Code Review #2 Findings

Same reviewer, repair round 1, on code trees `305e025e` and `129b4019` (the
latter only retypes three test mocks). F1 to F11 are resolved and nothing
blocks. It reran the web tests (7161), bundle, type check, lint, client check,
the two browser specs (34), the audio.cpp backend tests (190), ruff and mypy,
and replayed the language rule over the whole family table.

- **P4-R2-F1:** on `305e025e`, `pnpm verify` failed web lint on three unused
  mock parameters; the reviewer confirmed the retyped mocks in `129b4019`.
- **P4-R2-F2:** with no server set and no model chosen, a reply asked for a
  model, which cannot be chosen without a server; the Anima's model was read
  before the server (Phase 3 order, reachable since F1).
- **P4-R2-F3:** catching the select's rejection also hid a failed direct clone
  equip, which nothing reported.

#### Code Review #2 Revisions

All findings were accepted.

- **F1:** the mocks are typed through `vi.fn<…>` as elsewhere.
- **F2:** `AudiocppSpeechPort.check_server` refuses with
  `audiocpp_server_not_set`, and a reply asks it before reading the Anima's
  setting. A chat test with neither expects that code (it fails without the
  call); a port test covers both states.
- **F3:** a failed direct equip shows "The voice could not be changed." and
  passes the failure on, with a test.

Two more follow-ups came from rechecking F1 and F3 on the task stack. With no
server set, the section asked for the model list and logged its 409; it now
takes `serverSet`, asks nothing and states the reason itself. After the last
clone is deleted with no server set, focus went to the page, since the model
picker is then disabled; it now goes to the clone list, else an enabled model
picker, else the section. Each has a test. Deleting a clone an Anima still
uses is refused by the shared dialog, which names the Anima, as for Pocket.

#### Code Review #3 Findings and Revisions

Same reviewer, repair round 2 (the last), on code tree `290eefc4`. P4-R2-F1
to F3 and both follow-ups are resolved; the R2-F2 revision caused one blocker.
It ran targeted checks only (36 and 8 pytest cases, 46 vitest cases, eslint,
mypy on the touched files), leaving the whole suites to the implementer's
sequenced run.

- **P4-R3-F1 (blocking):** the test fake `_EndlessPort` in
  `test_a_cancelled_reply_closes_the_audiocpp_stream` lacked the new
  `check_server` protocol member, so `mypy` (part of `make check-test`)
  failed; the test itself passed, since its provider already has a voice.
  **Revision:** the fake gained `async def check_server(self) -> None`, the
  reviewer's suggested line. Full `mypy` then reported no issues in 992 files,
  and the 506 backend tests in the check record passed on the fixed tree.
  The review budget was spent, so the owner decided: on 2026-11-28 the owner
  accepted this fix without another reviewer recheck.
- **P4-R3-F2 (optional):** after Forget server, an Anima section that stays
  open can show the old server's cached model list above the no-server
  notice, since a disabled query keeps its data (not a regression).
  **Deferred** to the final integration review, which should also pin that
  the editor passes `serverSet={false}`.

### Phase 5: Pocket through the server, with browser fallback

Review tier: high risk (recovery, shared playback). **Needs G1.**

Requirements: R2, D4 as revised, P9, P10, P13, P15. Depends on Phases 2–4.

Steps:

1. **Backend server mode.**
   - Pocket with `transport: "server"`, using the chosen Pocket model; the
     voice the browser resolved is validated against the server's voices (or
     the P13 route Phase 1 chose) and the Anima's binding.
   - The Python spell-out port and the shared fixture.
   - A legacy per-Anima voice catalog holds embeddings, not voice states, so
     the server cannot use it; the browser engine speaks it as today, emotion
     voices included.
   - A clone without `engine_reference`, or a voice the server lacks, returns
     `pocket_voice_not_on_server`.
2. **Browser.**
   - Pocket counts as supported when either the browser or the server can run
     it.
   - Server mode is used when `pocket_ready` and the voice is usable there.
   - The browser engine is not warmed up while server mode is healthy.
   - `onTtsError` falls back before the skip mark and replays from the first
     part that did not arrive (P15).
   - The session remembers voices the server lacks.
3. **Clone save.** Pocket clones also store an `engine_reference` WAV (P12).
4. **Voices command.** `scripts/models/audiocpp_pocket_voices.py`, if Phase 1
   kept P13 route 1, with tests for its copy and verification logic.
5. **Docs.** Remove the "no Pocket fallback" statement from
   `docs/frontend/runtime/gemini-tts.md`.

Tests:

- **Spell-out:** the fixture passes in pytest and Vitest.
- **Golden frames:** for Pocket's server mode.
- **Fallback:**
  - an error before any audio speaks the whole reply in the browser;
  - an error after two parts speaks only the rest;
  - a voice missing on the server falls back once, then goes straight to the
    browser.
- **product-ui lifecycle** cases.
- **Clone save:** writes the reference.

Checks: `uv run pytest -q tests/test_pocket_server_speech.py tests/test_pocket_speech_text.py tests/test_anima_chat_sse.py tests/test_chat_sse_golden.py tests/test_audiocpp_pocket_voices.py`;
`pnpm verify`; `pnpm --filter @animama/product-ui test`.

Manual: on a task stack with the server, Pocket's built-in voices and a new
clone speak through the server; stopping the server mid-reply finishes the
reply in the browser.

Completion: no reply goes silent across the fault cases. Review passes.

#### Phase 5 results (2026-11-29)

Starting source `7c7834b34` (Phase 4), after G1 passed. Implemented as
planned, except where noted:

- **Backend server mode.** The chat request asks for it with
  `{provider: "pocket_tts", transport: "server", pocket_voice, finalized_chunking:
  "sentence"}`; `pocket_voice` is `{kind: "builtin", id}` (a name matching
  `^[a-z0-9][a-z0-9_]{0,63}$`) or `{kind: "clone"}`, and the dispatch contract
  refuses either half without the other. `PocketServerFinalizedProvider`
  resolves the Pocket model once per reply (`pocket_model()`: the only one, or
  the owner's choice; otherwise `audiocpp_no_pocket_model`,
  `…_pocket_model_missing` or `…_pocket_model_not_chosen`), sends a built-in
  voice by name and a clone's `engine_reference` inline, and sends no tone or
  language. A voice the server lacks, before or during its audio, and a clone
  without a usable reference are `pocket_voice_not_on_server`. Every
  `tts.error` frame now names a `part_index`: the first part whose audio has
  not all been sent (`FinalizedTtsStreamBootstrap.resume_part`).
  `domain/pocket_speech_text.py` ports `spellOutEnglish(stripTags())`;
  `tests/fixtures/pocket-speech-text-cases.json` (288 cases, values produced
  by the TypeScript) runs in pytest and Vitest. A legacy per-Anima catalog
  never asks for the server.
- **Browser.** Pocket counts as supported where the browser or the server can
  run it (`pocketServer` offer from `pocket_ready`). `resolvePocketServerVoice`
  picks the server voice in `useChatSession`, which passes the same choice to
  the request (`chatTtsDispatchOptions`), the finalized-audio policy and
  `useTtsPlayback`; the run takes it from the request's own snapshot
  (`ChatSpeechPolicy.runPlayback`, handed to `startTtsRun`). A clone is known
  to the server by its item and revision. A server run plays through the finalized runtime, which
  names it `audiocpp` to the PCM tap, so lip-sync starts a new plan when the
  browser engine takes over. The browser engine is neither warmed up nor
  preloaded while the server speaks, nor while the capabilities, the Anima or
  its equipped voice still load, since the choice is not known until then (the
  manual check caught the engine loading in that gap). A clone's server
  eligibility comes from the issued runtime, so it holds before the browser's
  catalog is prepared. `fallBackFromPocketServer` (product-ui
  calls it before the skip mark) lets the audio that arrived play out, then
  speaks the reply in the browser from the failed `part_index` (the whole
  reply when the failure names none), and ends a reply with nothing left;
  later frames for the run are ignored. `usePocketServerVoicesStore`
  remembers voices the server lacked for the app session.
- **Clone save.** Pocket clones also store `reference.wav`
  (`engine_reference`), best effort: a recording Web Audio cannot turn into a
  reference still saves and speaks in the browser. The reference helpers moved
  to `lib/speech/engine-reference.ts`, shared by both clone codecs.
  **Deviation (runtime contract):** the runtime voice projection lists only a
  clone's `.bin` catalog, so the browser could not see a reference. The
  runtime voice now carries `has_engine_reference` (the file stays in the
  library; the backend reads it).
- **App Settings.** The audio.cpp section shows the Pocket model in use, a
  choice when the server has several (saved with the address), the reason when
  none is usable and a pointer to installing Animama's voices. Strings and the
  six new codes are in five locales; `ttsWarningText` words the Pocket server
  codes.
- **Voices command.** `scripts/models/audiocpp_pocket_voices.py install|check
  --package-dir DIR` copies the core voices from the browser speech set and
  any voices downloaded in Animama into `embeddings/`, each verified against
  its pinned size and SHA-256 while copied; identical files are left alone,
  different ones kept unless `--replace`, links refused. Its use is documented
  in Phase 6's guide.
- **Docs.** `gemini-tts.md` no longer says the Pocket fallback applies only
  to an ElevenLabs decline.

Manual check (2026-11-29) on task stack `animama-audiocpp` (development mode,
`http://localhost:9100`), driven with headless Chromium at 1440×900. The
upstream v0.9.6 release served Pocket (with Kokoro and Ming) on loopback,
reached through `host.docker.internal`; its Pocket package held the Azelma,
Clara, Eve and Michael voice files, which `audiocpp_pocket_voices.py check`
reported as installed and identical (the other 34 voices as not downloaded
here):

- App Settings → Voice showed "PocketTTS speaks through this server with
  PocketTTS English." with the voice-install pointer. Annie was set to PocketTTS
  with Azelma.
- Spoken turns asked for `transport: "server"` with `{kind: "builtin", id:
  "azelma"}`; the server's audio played at 24 kHz (3.4 to 4.1 s per reply,
  tagged `audiocpp` on the PCM tap) with spelled-out parts such as "I have two
  cats." and "It's seven p.m.". The browser engine did not load on the chat
  page after the warm-up fix (it did before it).
- Stopping the server mid-reply: parts 0–2 had arrived when the stream failed
  in part 2 (`audiocpp_stream_failed`, `part_index` 2). The 9.1 s received
  played out, then the browser spoke 101 characters, parts 2 and 3 only, for
  7.4 s. One audio start, one natural end, no notice.
- With Michael's file hidden from the server, the first reply got
  `pocket_voice_not_on_server` and the browser spoke all of it; the second
  reply in the same page asked for no server speech and spoke in the browser.
  The file was restored afterwards.

Not checked here: a new Pocket clone through the server (the stack's browser
cloning model is not downloaded, and downloading it needs the owner's
approval) and how any voice sounds; tests cover the clone path, and G2 covers
both.

Phase 5 check record (worktree `stoic-hypatia-5417de`, code tree
`cdc49b184b3af57512b573492069654b2aea4eff`: `7c7834b34` plus the Phase 5
changes, with this plan file at its `7c7834b34` content). Rows marked † ran on
an earlier tree that differs only in the frontend warm-up hold, the mounted
clone's server flag and their tests:

| Command | Directory | Result |
|---|---|---|
| `pnpm verify` (heavy slot) | `src/frontend` | Passed: 747 test files, 7481 tests (2 skipped), lint, types and build |
| `pnpm -s i18n:check`; `pnpm -s openapi-ts:check`; `pnpm -s prettier:check` | `src/frontend` | Passed; Generated SDK is current (17 files) |
| `pnpm packages:check` | `src/frontend` | Passed |
| `pnpm --filter @animama/product-ui test` (heavy slot) | `src/frontend` | 55 passed, including the three Pocket server cases |
| † `uv run --no-sync pytest -q` on `test_pocket_server_speech`, `test_pocket_speech_text`, `test_anima_chat_sse`, `test_chat_sse_golden`, `test_audiocpp_pocket_voices`, `test_audiocpp_tts`, `test_audiocpp_voice_content`, `test_pocket_voice_content`, `test_anima_runtime_bundles`, `test_content_package_voice_admission`, the other `test_audiocpp*` and `test_*runtime*` files (heavy slot) | root | 893 passed |
| † `make mypy` (heavy slot) | root | No issues in 996 files |
| † `uv run --no-sync ruff check`; `ruff format --check src/backend tests scripts/models` | root | Passed |
| † `python3 scripts/public-release/check_source.py` against a temporary index holding the new files | root | Every tracked file covered once |
| `python3 scripts/models/audiocpp_pocket_voices.py check --package-dir <Phase 1 Pocket package>` | root | Four voices installed and identical; 34 not downloaded here; exit 0 |
| The manual check above | `.animama-drafts/audiocpp-phase5` | As described |

Unrun: the full pre-push suite (P17), a real Electron window, a Pocket clone
through a live server, and listening (G2).

#### Code Review #1 Findings

Independent `sdlc-reviewer`, high-risk tier, initial review, on code tree
`cdc49b18` (the full tree with plan edits, `e2532837`, was unchanged after
it). It reran the backend tests in the record (893), `mypy`, `ruff`, the
import boundary check, product-ui (55), `openapi-ts:check`, `tsc -b` and
ESLint on the changed web files; host Vitest was not rerun, since the record's
run used the same tree.

- **P5-R1-F1 (blocking, R2, P12):** renaming a Pocket clone kept only its
  recording and catalog, and typed Save deletes companions the descriptor
  leaves out, so a rename deleted `reference.wav` and the clone stopped
  speaking through the server for good.
- **P5-R1-F2:** a clone the server could not use was remembered by the
  Anima's voice-slot binding, which survives equipping another clone, so a
  good clone in the same slot stayed in the browser until reload.
- **P5-R1-F3:** the bootstrap's outer exception handler, and the
  `missing_tts_text` frame, sent `tts.error` without `part_index`, so an
  unexpected failure mid-reply made the browser repeat parts already heard.
- **P5-R1-F4:** `startTtsRun` read the hook's latest server choice after
  `createChat` was awaited, while the request used the earlier render's: a
  capability change in between could start a server run for a browser request,
  leaving the reply silent and its speech never ended.
- **P5-R1-F5:** a built-in voice was not checked against the Anima's binding,
  as plan step 1 says.
- **Other notes:** a misplaced docstring in `tts.py`; P23 should name the new
  `pocket_tts` server trigger; `chat.md` still called `part_index` diagnostic
  only; playback logged the saved voice key; the voices command allowed a
  leading underscore the backend refuses; a hung (not stopped) server keeps a
  reply silent for up to 120 s before the browser takes over; a part whose
  audio partly arrived is spoken again from its start.

#### Code Review #1 Revisions

- **P5-R1-F1 (fixed):** `renameSavedVoiceClone` keeps at most one
  `engine_reference` with the catalog and recording, in the descriptor and the
  retained files. A rename test with a reference checks both.
- **P5-R1-F2 (fixed):** `serverClone` is `<item_id>@<revision>` from the issued
  runtime's source; the mount test checks that another item in the same slot
  gets its own key.
- **P5-R1-F3 (fixed):** the bootstrap tracks `resume_part`, the first part
  whose audio has not all been sent, and every `tts.error` names it. A test
  raises mid-part and expects that part.
- **P5-R1-F4 (fixed):** the speech policy carries `runPlayback` (opaque to
  product-ui), which `startTtsRun` receives from the same snapshot as the
  request; playback uses it over its current choice. Tests cover both
  directions and the product-ui hand-over.
- **P5-R1-F5 (declined, deviation from step 1):** the browser names a built-in
  voice only when its mounted runtime has no equipped Voice, and a client with
  a stale runtime would speak the same stale voice in its browser fallback, so
  refusing it would change where that voice is generated, not which voice
  speaks. The backend checks the name, and for a clone reads the Anima's
  current binding, since it needs the reference.
- **Other notes:** the docstring is back on its constant; P23 names the
  `pocket_tts` server trigger; `chat.md` says what `part_index` is for; the log
  names only the voice kind; the voices command uses the backend's name rule.
  The 120 s wait and the repeated part are recorded for G2.

Repair checks (code tree `9e7e3302b575b561c0c556f5ecde2af7e0a8ba9e`, after Code
Review #1's revisions): `pnpm verify` (heavy slot) passed with 747 test files
and 7483 tests (2 skipped), lint, types and build; product-ui 55 passed;
`uv run --no-sync pytest -q` on `test_pocket_server_speech`,
`test_pocket_speech_text`, `test_anima_chat_sse`, `test_chat_sse_golden`,
`test_audiocpp_pocket_voices`, `test_audiocpp_tts`, `test_audiocpp_voice_content`
and `test_pocket_voice_content` passed (560); `make mypy`, `ruff`, Prettier,
`openapi-ts:check` and the licence check passed.

#### Code Review #2 Findings and Revisions

The same reviewer's targeted recheck of repair round 1, on code tree
`9e7e3302`, passed: P5-R1-F1 to F4 are resolved, and F5's reason holds. It
reran the Pocket, chat and audio.cpp backend tests with `test_gemini_tts`
(590 passed), `mypy`, `ruff`, product-ui (55), `tsc -b` and ESLint on the
changed web files.

- **P5-R2-F1 (optional):** two paths still read the hook's latest server
  choice rather than the run's snapshot: `appendToken` restarting a cancelled
  run, and the guard for a browser that cannot run Pocket. Both need a
  mid-run cancel or a capability change during chat creation. **Deferred** to
  the final integration review.
- **P5-R2-F2 (optional):** `runPlayback` is typed `unknown` across product-ui,
  so the web side casts it. **Deferred** to the final integration review, as a
  style point.

### Phase 6: Guidance, documentation and ADR

Review tier: light (documentation); covered by the final integration review.

Requirements: R8 and the spec's documentation acceptance. Depends on the
behaviour of Phases 2–5.

Steps:

- **Guidance** in `docs/backend/operations/local-models.md`, "Run an audio.cpp
  server":
  - getting audio.cpp on macOS (allowing the unsigned release, or building),
    Windows and Linux;
  - a minimal config with a Pocket model and one other model, `--host
    127.0.0.1`, a non-default port and `--no-ui`; never `--cors-origins` or
    `--ui-management`;
  - adding models with audio.cpp's tools and restarting;
  - protecting the server with `bearer_auth` (the build commands recorded in
    Phase 1) and entering the token in Animama;
  - Compose: `host.docker.internal`, and on Linux binding to Docker's bridge
    address, never all interfaces;
  - installing Animama's Pocket voices on the server (P13).
- **Backend docs:** `docs/backend/integrations/voice-and-speech.md` gains an
  audio.cpp section (provider, tone, tags, errors, Pocket's server mode).
- **Frontend docs:** `docs/frontend/runtime/voice.md` (the provider, Pocket
  modes, fallback, sample rates).
- **ADR 0042** (P19) and a release-note entry.

Checks: link check by review; `python3 scripts/public-release/check_source.py`.
Markdown is left unformatted by Prettier, per repository practice.

#### Phase 6 results (2026-11-29)

Starting source `ef2a5c899` (Phase 5). Light tier, covered by the final
integration review. Facts about audio.cpp come from its v0.9.6 source (README,
`app/server`, `docs/model_manager.md`, the frontends' `docs/bearer_auth.md`)
and from Phase 1.

- **Guide:** "Run an audio.cpp server" in `docs/backend/operations/local-models.md`
  (the anchor the app links to): getting audio.cpp on each platform (Homebrew
  or the release on macOS, whose release is not notarized), the model manager,
  a minimal Pocket-plus-Kokoro config on `127.0.0.1` with a non-default port,
  `backend` (which defaults to `cuda`) and `--no-ui`, never `--cors-origins`,
  `--ui-management` or another host; restarting after config changes;
  installing Animama's Pocket voices; the `bearer_auth` build and entering the
  token; Compose and the Linux bridge address; troubleshooting rows.
- **Backend docs:** `voice-and-speech.md` gains "Pocket TTS through the
  server" (request, model, voice, text, failures and `part_index`), and its
  finalized-speech, dispatch and clone-storage notes now include audio.cpp,
  Pocket's server mode and the runtime's `has_engine_reference`.
- **Frontend docs:** `voice.md` lists `audiocpp` in the provider table and
  ids, and adds "audio.cpp TTS" and "Pocket TTS through the owner's server"
  (offers, the server voice, the warm-up hold and the fallback); `chat.md`
  links `part_index` to it (Phase 5).
- **ADR 0042** records the owner-run server, the token and the no-path rules
  (P19), indexed as proposed. `scripts/models/README.md` names the voices
  command.
- **Deviation (release note):** the repository keeps no release-notes file;
  stable releases' notes are drafted from merged pull requests
  (`docs/frontend/desktop/release-process.md`). The entry, with the evidence
  limits (tested on an M5 Mac; older or Intel Macs, Windows and Linux
  unverified), goes in the pull request description.

Phase 6 check record (worktree `stoic-hypatia-5417de`, starting from
`ef2a5c899`, documentation only): a relative-link and anchor check over the
touched Markdown files found none broken; `check_source.py` against a
temporary index with the new ADR covers every tracked file once. Markdown is
left unformatted by Prettier, per repository practice.

## Final integration review

After Phase 6:

- An independent review of combined acceptance and integration, at the high
  tier. It covers the light Phases 1 and 6 and reuses still-valid phase
  evidence.
- One full initial review, at most two repair rounds.
- Then, after asking the owner, the full pre-push suite runs once through the
  heavy slot: `python3 scripts/heavy-slot.py -- make check-test`, and from
  `src/frontend` `pnpm verify`, `pnpm web:test:browser` and `pnpm prettier:check`.
- `pnpm e2e:test:fast` runs once against a disposable built stack.
- `pnpm desktop:runtime:audit -- --platform darwin --arch arm64` confirms the
  runtime inventory and size are unchanged.
- The results go in the PR, with the compact revision reference.

### Final integration review records

#### Code Review #1 Findings

Independent `sdlc-reviewer`, high-risk tier, full initial review of the whole
plan on candidate `62d48186a` (tree `5134e4dd`; main `1abeb548d` merged
cleanly), reusing the phase evidence. It reran 795 backend tests across the
audio.cpp, Pocket, chat, capability, route-inventory and fresh-install files,
`mypy`, `ruff`, the import boundary check, `audiocpp_families.py check`,
`check_source.py`, `openapi-ts:check`, `i18n:check`, `tsc -b` and a link
check. Security boundaries (token, paths, server error text, address, hosted
refusal, Cloud imports) and the merge were confirmed. It noted that the
schema does change, by the compliant forward revision
`0005_audiocpp_server` (P1).

- **FIR-R1-F1 (blocking, licence record):** the entry for
  `src/backend/animama/resources/audiocpp-families.v1.json` said "Apache-2.0
  (upstream portions)" without notices or an `adapted-code.md` row, so a build
  would ship material its own record calls Apache-2.0 without the notice. The
  owner chooses how to resolve it.
- **FIR-R1-F2 (settles P4-R3-F2):** after Forget server, an Anima voice
  section kept offering the old server's cached models (a disabled query keeps
  its data), and the editor's `serverSet` was not pinned by a test.
- **FIR-R1-F3:** `http-api.md` still said Gemini is the only pushed voice and
  that `transport` is intent only, and named neither `pocket_voice` nor
  `part_index`; `avatar-lipsync.md` and `voice.md`'s settings tabs omitted
  audio.cpp; the `audiocpp_speech` port docstring omitted Pocket's trigger.
- **FIR-R1-F4:** the guide's two-minute wait holds only while a server
  streams (a sentence spoken whole may wait five minutes); the ADR called the
  macOS release unsigned (it is not notarized); the token command lacked a
  PowerShell form; one troubleshooting row was not phrased as a check.
- **FIR-R1-F5:** `tests/live/README.md` did not list the audio.cpp contract
  test, and `scripts/models/README.md` did not name `audiocpp_families.py`.
- **FIR-R1-F6:** the contract test's voice-plus-reference case would fail
  with a `KeyError` if a later server refused before streaming.
- **Deferred items:** P5-R2-F1 and P5-R2-F2 accepted without change (narrow
  paths with no security or persistence effect; the opaque type keeps a host
  value out of the public package); Phase 3's Code Review #3 changes verified.

#### Code Review #1 Revisions

- **FIR-R1-F1 (fixed, owner decision 2026-11-29):** the owner chose to record
  the table like the other factual catalogs: AGPL-3.0-only, keeping the
  audio.cpp source link, with a basis saying the facts (family names,
  statuses, languages, tasks, licence names) were read from audio.cpp v0.9.6
  with no upstream text copied. Shipped notices stay unchanged, as the spec
  requires; `check_source.py` covers every tracked file once.
- **FIR-R1-F2 (fixed):** the section offers models only while a server is set
  (`modelsData`); the section test's mock now keeps data when disabled, as
  TanStack does, and checks no model is offered; the editor test pins
  `serverSet` true and false.
- **FIR-R1-F3 (fixed):** `http-api.md` describes the pushed voices, the
  ElevenLabs-only meaning of `auto`/`direct`, `transport: "server"` with
  `pocket_voice` and its 422s, and `part_index`; `avatar-lipsync.md` covers
  audio.cpp parts and the server-to-browser restart; `voice.md` names the
  audio.cpp tab; the port docstring names Pocket's trigger.
- **FIR-R1-F4 (fixed):** the guide and G2 give both waits; the ADR says "not
  notarized"; the guide adds the PowerShell form; the row reads as a check.
- **FIR-R1-F5 (fixed):** both READMEs describe the commands.
- **FIR-R1-F6 (fixed):** the case accepts a 4xx refusal before the stream,
  else checks the in-stream error. Not rerun against a live server; skipped
  without one, as before.

#### Code Review #2 Findings and Revisions

The same reviewer's targeted recheck of repair round 1, on `a291aee6d` (tree
`1e8d72ad`), passed: FIR-R1-F1 to F6 are resolved. It reran `check_source.py`,
`ruff`, the contract test (skipped without a server), `tsc -b`, ESLint on the
changed web files and a link check.

- **FIR-R2-F1 (optional, fixed):** `http-api.md` said every finalized
  `tts.error` names `part_index`; a reply that queued no speech has none. It
  now says so once a speech part was queued.
- **FIR-R2-F2 (optional, fixed):** the PowerShell form ran from the server's
  folder, where `animama-tts.json` is not; it now runs from the config's
  folder with the path to the server.

#### Full pre-push suite

Run once on the final candidate after the owner's go-ahead (2026-11-29), on an
Apple M5 Mac with OrbStack, through the heavy slots:

| Command | Directory | Revision | Result |
|---|---|---|---|
| `make check-test` | root | `e1563eec8` | 1 failed: the header boundary rule did not yet list the audio.cpp tests that check which token reaches the server; fixed in `929d0d9f3` |
| `make check-test` | root | `929d0d9f3` | Passed: ruff, mypy, typed-content audit; 7214 passed, 41 skipped |
| `pnpm verify` | `src/frontend` | `e1563eec8` (frontend unchanged since) | Passed: 749 test files, 7495 tests (2 skipped), lint, types and build |
| `pnpm prettier:check` | `src/frontend` | `e1563eec8` | Passed |
| `pnpm web:test:browser` | `src/frontend` | `929d0d9f3` | 143 passed |
| `pnpm e2e:test:fast` against a disposable built stack (`animama-audiocpp-e2e`, `ANIMAMA_LLM_SKIP=1`, production build) | `src/frontend` | `e1563eec8` | 37 passed, 1 failed while the backend suite loaded the machine ("imported playback covers every supported content kind …": execution context destroyed by a navigation); rerun alone at load ~5: passed |
| `pnpm desktop:runtime:stage -- --platform darwin --arch arm64` | `src/frontend` | `929d0d9f3` | Failed the size gate: `web_javascript` 25,524,628 bytes, over the 0.1.7 exception's 25,500,000 ceiling (78,790 bytes, 0.3%, over the 0.1.7 release, with main's later changes); every other component passed |
| The same, then `pnpm desktop:runtime:audit -- --platform darwin --arch arm64` and `pnpm desktop:test -- runtime-packaging` | `src/frontend` | `929d0d9f3` plus the raised ceiling | Passed: manifest 4351 files, none missing or unexpected; starter Animas without diagnostics; pgvector 0.8.6; native backup restore preserved; download 396,835,827 and installed 881,939,602 bytes within limits; runtime-packaging 76 passed |

After the PR opened, the owner asked for the full browser suite: `pnpm
e2e:test` on the disposable stack rebuilt with `--purge` at `8de63ba90`
(production build, `ANIMAMA_LLM_SKIP=1`) passed all 40 journeys, including the
two `@complete-anima` journeys, in 51.2 minutes at load 2–4.

The owner raised the 0.1.7 `web_javascript` exception to 25,600,000 bytes on
both targets (2026-11-29), recorded in `size-exceptions.json`,
`size-approvals.json` and `docs/frontend/desktop/size-decisions.md`. Before
`pnpm install --frozen-lockfile --offline` relinked the two bumped workspace
packages, staging refused the stale `node_modules`. The e2e stack was stopped
afterwards, keeping its volumes; the PostgreSQL and
pgvector source archives for staging were copied from another checkout's cache
and match their pinned digests, so nothing was downloaded.

## Validation and acceptance

| Spec acceptance | Evidence | Where |
|---|---|---|
| R1: address rules; token only to the server, never logged or in the browser | Backend and desktop vault tests | Phases 2, 4 |
| R1/R4: settings show the server, models and the no-token warning | Frontend tests; G2 | Phase 4; G2 |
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

**G2 (owner, the M5):** a desktop build from this branch with an audio.cpp
server running:

- set the server, with and without a token;
- Pocket's built-in voices through the server, A/B with the browser;
- stop the server mid-reply;
- an audio.cpp model with a built-in voice and a clone, and the tone on
  Qwen3-TTS 1.7B CustomVoice;
- the language notice.

**G3 (owner, Windows PC from source):** run audio.cpp's Windows build as the
server, set it in Animama, speak Pocket and one other model, and record
Pocket's speed against browser Pocket.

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

## Outcomes & Retrospective

Not started.
