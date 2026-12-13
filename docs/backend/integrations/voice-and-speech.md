# Voice And Speech

The backend contains integrations for ElevenLabs TTS/voice operations and
Gemini text-to-speech. Current frontend and desktop speech flows primarily use
client-side STT/VAD/turn detection plus `chat:sse` TTS/session events.

## ElevenLabs

The shared `product_http/routes/elevenlabs.py` exposes voice cloning,
text-to-speech synthesis and sound effects through the composition's speech
port; the local port (`LocalSpeech` in `server/elevenlabs_service.py`) keeps the
key, retries, concurrency limit and owner labels. Audio isolation stays a local
route in `server/routers/elevenlabs.py`.

Anima-specific ElevenLabs configuration contains one voice only:
`speech.elevenlabs.primary_voice`. Legacy persisted `variants` maps are accepted
as ignored input for compatibility and are not serialized back on profile saves.
When a new anima saves an `elevenlabs_voice_profile`, the backend validates the
selected voice against the configured ElevenLabs API key before persisting it.
That fresh save-time check also primes a small process-local runtime cache.

Configuration lives in `server/config.py`, including the API key. The realtime
model is `eleven_v4_turbo`; the former
`ANIMAMA_ELEVENLABS_REALTIME_TTS_DEFAULT_MODEL_ID` setting was removed and is
ignored. Do not return backend API keys to clients. For realtime chat, return
short-lived direct websocket credentials in `chat:sse` `tts.session` events.

## Realtime TTS

For normal chat turns, `POST /v1/animas/{anima_id}/chat:sse` is the
preferred ElevenLabs realtime bootstrap path. The frontend sends explicit TTS
intent in `dispatch_options.tts` when TTS is enabled and the resolved provider
is ElevenLabs:

- `enabled: true`
- `provider: "elevenlabs"`
- `transport: "auto" | "direct"` as request intent
- optional `language_code`; the frontend sends none. A turn whose
  `client_context.ui_locale` is a non-English UI Locale fills it with that
  language's ISO 639-1 code (`ja`, `ko`, `zh`) for ElevenLabs and Gemini, the
  conversation language ([ADR 0024](../../adr/0024-ui-locale-is-the-conversation-language.md)).
- optional `model_id`: `eleven_v4_turbo`, the only ElevenLabs model. The
  retired ids `eleven_flash_v2_5`, `eleven_multilingual_v2` and `eleven_v3` are
  accepted and mapped to it (`RETIRED_ELEVENLABS_TTS_MODEL_REPLACEMENTS`), so
  every ElevenLabs reply speaks in realtime.

Session setup starts concurrently with the primary direct model turn, so model
invocation does not wait for direct-mode token minting. Runtime voice
accessibility validation uses the process-local cache populated at save time or
by recent chat runs; if the cache misses, the setup task validates once and
caches the result instead of checking repeatedly.
When session setup succeeds, `chat:sse` emits `tts.session` as soon as it is
ready, which may be before the turn's AI notice or after the final
`user.response`. The event includes a
single-use `ttd_websocket` token, which admits one browser connection to
ElevenLabs' Text to Dialogue socket. That socket refuses `tts_websocket`
tokens. The event also sets `sync_alignment: true`, so ElevenLabs returns
character timing with the audio. The browser keeps it as lip-sync evidence
([provider character timing](../../frontend/runtime/elevenlabs-tts.md#provider-character-timing));
the lip-sync planner does not use it yet. If setup fails, `chat:sse` emits
`tts.session.error` and continues the assistant response.

An omitted `model_id` selects `eleven_v4_turbo`. The backend returns the
selected model in `tts.session.model_id`, and the browser uses it in the
upstream ElevenLabs websocket URL. An unknown explicit realtime id is refused
with 422. Each open dialogue socket holds an ElevenLabs dialogue session from a
pool separate from ordinary request concurrency, so the browser closes it as
soon as the reply ends.

Speech is sent as written, in any language, without its emoji: a voice would
read out their names. Its audio tags are prepared for the voice that speaks it
(see [Audio tags](#audio-tags)). Gemini and ElevenLabs read numbers and symbols
themselves, and the browser spells them out only for Pocket TTS
([voice](../../frontend/runtime/voice.md)). The only speech field the backend
adds to `user.response` is an ElevenLabs reply's `speech_tone_tag`.
For an active TTS run, `_record_tts_speech_segment` in
`product_http/chat/sse_events.py` queues each main-structured `speech` sentence
for finalized speech (Gemini or audio.cpp), emoji dropped. A segment with no letters or
digits, such as an emoji after the last sentence, stays visible text and is not
spoken.

Realtime TTS uses a direct browser-to-provider connection after `tts.session`.

## Finalized TTS

Finalized speech is pushed by the backend over `chat:sse` instead of a realtime
session. The finalized providers are Gemini (see [Gemini TTS](#gemini-tts)), the
owner's audio.cpp server (see [audio.cpp TTS](#audiocpp-tts)) and Pocket TTS
spoken by that server (see
[Pocket TTS through the server](#pocket-tts-through-the-server)); ElevenLabs
always speaks in realtime. `FinalizedTtsStreamBootstrap` in
`product_http/chat/tts.py` starts once the main-structured speech stream has
queued a sentence, synthesizes the speech in order, and pushes `tts.audio`, one
final `tts.done`, or `tts.error` over the same stream. Each provider is a
`FinalizedProvider` there: its port, codes, voice resolution and speech-text
preparer.

What is sent:

- **Sentence mode**, the default `finalized_chunking="sentence"`, sends one
  request per speech sentence, using its visible text without emoji and with
  its audio tags prepared for the voice: Gemini's spellings, or none for
  audio.cpp.
- **Paragraph mode**, `finalized_chunking="paragraph"`, keeps the public
  sentence-level `user.response` events but joins the visible sentence text of
  each paragraph, without emoji and with its tags prepared the same way, into
  one request. A batch flushes when a new paragraph starts,
  at four sentence segments, at about 600 visible characters, or when the
  speech stream closes.

Response handling:

- `chat:sse` audio chunks include `type: "tts.audio"`, `run_id`, `provider`,
  `model_id`, `output_format` and `audio_base64`. The backend coalesces
  upstream PCM bytes into frames of at least 0.2 s, to avoid many tiny browser
  playback buffers.
- The first frame of each batch also carries `part_text`, the batch's text,
  so the browser's lip-sync planner fits each batch's words to that batch's own
  audio.
- In paragraph mode, a generated 400 ms silence frame is inserted before each
  later paragraph batch, using the same `tts.audio` shape and the run's
  `output_format`, without `part_text`.
- The stream ends with one `type: "tts.done"` after the last batch.
- If batch setup or upstream streaming fails, the backend emits one
  `type: "tts.error"`, skips `tts.done` and still completes the chat run. The
  error's `part_index` names the first speech part whose audio was not all
  sent.

Voice-structured responses are prompted and schematized to include
`emotional_tone`, `emotional_intensity`, `gesture`, then `speech`. The tone and intensity
fields are backend-internal metadata: they are not emitted as visible chat text
and are not stored as assistant messages. Normal `chat:sse` uses them to compute
and persist a full-state `emotion.update`, whose `emotional_intensity` is the
Reaction intensity 0–4 (see [chat](../runtime/chat.md)); the frontend still treats the
resulting `emotions` array, not raw tone metadata, as canonical avatar emotion
state. Gemini speech also takes its speaking style from the tone (see
[Gemini TTS](#gemini-tts)), and ElevenLabs from a leading tone tag (see
[Audio tags](#audio-tags)). Persisted speech, Gemini request text, Pocket TTS
text and browser speech text carry no tone tag. If the model sends `neutral`,
omits `emotional_tone`, sends it blank, or returns a value outside the
allowlist, the backend logs a warning for malformed metadata when applicable,
emits a no-op emotion update with `emotional_intensity=0`, and speaks in the
friendly default tone instead of failing the chat turn.

The frontend finalized runtime decodes and plays PCM audio from SSE events.
Avatar lip-sync is planned in the browser from the played audio and each
batch's `part_text` ([lip-sync pipeline](../../frontend/runtime/avatar-lipsync.md)).

## Audio tags

The chat model may write short bracketed directions in `speech`, such as
`[laughs]` or `[long pause]`, which the voice performs and never speaks as words.
`animama.domain.audio_tags` (backend) and `@animama/product-ui/audio-tags`
(browser) hold one grammar. Both run `tests/fixtures/audio-tag-cases.json`.

- **Grammar.** A tag starts with a letter and holds only letters, spaces and
  `,.!?'’-`, at most 64 characters, in `[…]` or `<…>`. A `[…]` followed by `(`
  is a Markdown link label, not a tag.
- **Prompt.** `app/chat/speech_tags.py` adds a "Speech" section to the stable
  instructions, chosen by the turn's speech options. With a voice on it first
  asks for `speech` that reads naturally aloud, with links, URLs, file paths,
  code, markdown, lists, tables and emoji moved to `display`. The web client
  sends `tts` for every voice: Pocket TTS in the browser and browser speech
  send only `enabled` and their `provider` for this rule, and the server
  speaks (and queues speech segments) only for ElevenLabs, Gemini, audio.cpp
  and Pocket TTS through the owner's server. Its audio-tag
  rules:
  - **Gemini:** the neutral set: `[laughs]`, `[chuckles]`, `[giggles]`,
    `[sighs]`, `[gasps]`, `[breathes]`, `[short pause]`, `[long pause]` and
    `[whispers]`.
  - **ElevenLabs:** the neutral set, plus emotion and delivery directions,
    other non-verbal sounds and sound effects, but no accents.
  - **Every other turn** (speech off, Pocket TTS, browser speech) is told not
    to write tags.

  Tag names stay in English in every language, and a sound is written as its
  tag, never spelled out in words. How often to tag follows the row's
  instruction style: Anthropic rows are asked to tag sparingly, while other
  rows are told the moments a sound belongs to (a laugh, sigh, gasp or
  whisper), since GPT-6 Luna read "sparingly" as almost never. Changing the
  voice changes the stable prefix once
  ([prompt caching](../runtime/prompt-caching.md)).
- **Provider text.** `ProviderSpeechText(provider)`, one instance per reply:
  - respells neutral tags (`[laughs]` becomes `<laugh>` on Gemini and stays
    `[laughs]` on ElevenLabs);
  - keeps other well-formed directions on ElevenLabs only, and drops accents;
  - passes at most two sounds per reply (non-verbal sounds, sound effects and
    pauses); emotion and delivery directions are not capped;
  - drops every other tag, and removes stray brackets.

  The backend prepares Gemini's finalized batches. The browser prepares
  ElevenLabs' chunks, and the shared chat route prepares them for a composition
  that speaks through its own socket.
- **Splitting.** `UserResponseSegmenter` never ends a sentence inside a tag.
- **Tone.** On an ElevenLabs run, the first speech `user.response` carries
  `speech_tone_tag`, such as `[very happy]`, from `elevenlabs_tone_tag`
  (`app/voice_emotional_tone.py`). It has the same tone and degree as Gemini's
  speaking style. It is omitted when the speech opens with the model's own
  emotion or delivery direction (`opens_with_delivery_tag`). It is never stored.
- **Readers.**
  - Stored replies keep the tags the model wrote.
  - Reflection reads speech without tags; a tag-only speech gives no text.
  - Search snippets show speech without tags and display as written. Search
    matching is unchanged.
- **Server speech.** A composition that speaks ElevenLabs through its own
  socket (a `transport: "server"` session, as hosted does) never speaks the
  browser's socket text. The shared chat route hands it each piece through
  `ChatTurnServices.server_speech_text`, prepared as the browser prepares its
  chunks, with the tone tag first (`product_http/chat/server_speech.py`).

## Gemini TTS

Gemini text-to-speech is a cloud voice offered only by the local composition
(self-hosted web and desktop). That composition supplies
`ChatTurnServices.gemini_speech` (`LocalGeminiSpeech` in
`server/gemini_tts_service.py`) and reports the
`gemini_tts` runtime capability defined in `app/contracts/gemini.py`: the
models `gemini-3.8-flash-lite-tts` (default) and `gemini-3.8-flash-tts`,
Google's 30 prebuilt voices, and the default voice `Kore`. Where
`gemini_speech` is `None`, as in a hosted composition, a Gemini request gets no
speech frames. Browser playback, settings and Google's terms are in
[Gemini TTS](../../frontend/runtime/gemini-tts.md).

The key is `GEMINI_API_KEY`: loaded from the process environment at startup
(Compose forwards it to `animama-server`) or delivered from the desktop vault,
and read per request from the runtime credential store. It is not in
`KNOWN_PROVIDER_CREDENTIAL_ENVS`, so no owner model connection can name it, and
`GOOGLE_API_KEY` is never read. Build SDK clients only with
`adapters/voice/gemini_client.py`. It passes the key explicitly, pins
`https://generativelanguage.googleapis.com/` on `v1beta` (Interactions audio
output exists only there), overrides the SDK's environment fallbacks for the
key, base URL, Vertex mode, replays and default headers, and turns off the
Interactions sub-client's own retries and header debug logging, so a failed
request is not retried. The service imports `google-genai` on the first Gemini
request and keeps one client per key.

A chat request selects Gemini with `dispatch_options.tts`
`{enabled: true, provider: "gemini", model_id, finalized_chunking}`; a
`model_id` that belongs to another provider is rejected. Gemini always uses the
[finalized flow](#finalized-tts) (`FinalizedTtsStreamBootstrap` in
`product_http/chat/tts.py`), with its sentence or paragraph batching,
paragraph pause and frame order. Each batch is one streamed Interactions
request with `store: false`, `audio/l16` at 24 kHz and
`speech_config: [{voice, language}]`, where the voice is the Anima's
`speech.gemini.voice`, resolved once per run; a missing or unknown name speaks
`Kore`. `language` is the turn's conversation language code and is omitted
under English, so Gemini detects the language. Gemini receives no continuity
text. Its stream is
16-bit little-endian PCM (measured), which `server/finalized_speech.py`
re-frames into `pcm_24000` `tts.audio` frames of at least 0.2 s each, except
the last of each request. Frames carry `provider: "gemini"` and the Gemini `model_id`. At most
three Gemini requests run at once per process.

Every request in a reply carries the same speaking style as a
`speech_metadata` annotation. `gemini_speaking_style` in
`app/voice_emotional_tone.py` builds it from the reply's tone and its level in
the Anima's emotional state: for example `Speak in a slightly happy tone.`, `Speak in a happy tone.`
or `Speak in a very happy tone.`, and `Speak in a friendly tone.` for neutral,
missing or unrecognized tones. Without a backend-visible emotional state the
style has no intensity word.

A Gemini failure emits one `tts.error` and no `tts.done`; the reply text and
`run.completed` still arrive. The Gemini-specific codes are
`gemini_tts_missing_credential` (no key), `gemini_tts_stream_setup_failed` (segment setup) and
`gemini_tts_stream_failed` (a request error, an `error` event, or a stream that
ends without completing). The `error` text asks for the key when it is missing
and otherwise names at most the HTTP status (a 429 says the rate limit or daily
quota was reached), never request text or the key. The opt-in
[live test](../../../tests/live/README.md) re-measures format, byte order and
latency against the real API.

### Gemini voice samples

Google publishes no sample audio for its prebuilt voices, so the voice picker
asks the local route `GET /v1/gemini/voices/{voice}/sample`
([HTTP API](../architecture/http-api.md#gemini-voice-samples)).

- **Generation.** On the first play, `server/gemini_voice_samples.py` speaks
  "Hi there! This is how I sound when we talk." in the friendly default style
  through `stream_gemini_finalized_speech`. It therefore shares the key check,
  the client, the three-request limit and the status-only errors. The audio is
  cut at 10 s.
- **Storage.** Each sample is stored as a 24 kHz mono WAV at
  `<data root>/internal/derivatives/gemini-voice-samples/<model>/<voice>.<digest>.wav`.
  The digest covers `SAMPLE_VERSION`, the line and the style. Changing any of
  them, or bumping the version after Google changes a voice, replaces the old
  files on their next play.
- **Writes and concurrency.** Writes are atomic, and a damaged file is spoken
  again. Plays of the same file share one request, which a stopped play does
  not cancel, so a sample is billed once.

## audio.cpp TTS

The owner's audio.cpp server speaks a reply when `dispatch_options.tts` is
`{enabled: true, provider: "audiocpp", finalized_chunking}` and the composition
offers `ChatTurnServices.audiocpp_speech`; only the local composition does
(`server/audiocpp_tts_service.py`), and elsewhere the run has no speech frames.
The server's address and token are set as in
[HTTP API: audio.cpp Server](../architecture/http-api.md#audiocpp-server).

- **Voice.** The Anima's `speech.audiocpp` setting names `model_id` and `voice`:
  `{kind: "builtin", id}`, `{kind: "clone"}` (the Anima's equipped audio.cpp
  clone, its reference sent inline as base64 with any transcript), or no
  `voice` (the model's own voice); any other entry is refused. A voice must be
  one the [voices route](../architecture/http-api.md#audiocpp-server) lists: a
  built-in voice the model declares goes as the `voice_id` option (Ming 3.0
  also gets `template_name=ip`), and a preset, cached voice or voice file the
  server lists goes as the request's `voice`. The server lists its voice files
  for every model and turns one into a cloning reference, which a model that
  cannot clone ignores, so listed voices are offered only for families the
  family table marks as cloning (a `clone` task or a `speaker_reference`
  capability); other models, and families Animama does not know, get only
  their built-in voices, and a clone only goes to a cloning family. A variant
  that speaks only from its instruction (Qwen3-TTS 1.7B VoiceDesign) is offered
  no voice.
- **Text and tone.** Speech arrives with every tag dropped (`TaglessSpeechText`),
  and the chat model is told to write none. Only Qwen3-TTS 1.7B CustomVoice and
  BreezeTTS 2 receive `instruct`, Gemini's speaking-style sentence. `language`
  goes only to a model that takes it, mapped by the family table.
- **Audio.** audio.cpp declares no output rate, so a model's format is learned
  from a WAV reply and cached per server address, version, model ID and file
  name: the first segment on a new model is requested as a WAV, later segments
  stream. A model that does not stream speaks every segment as a WAV. Audio is
  downmixed to mono and cut into 0.2 s `pcm_<rate>` `tts.audio` frames (the
  last of a segment shorter) at the model's own rate, with no resampling. At
  most two requests run at once per process.
- **Failures.** One `tts.error` with an `audiocpp_*` code, and the reply text
  and `run.completed` still arrive: `audiocpp_server_not_set`,
  `audiocpp_model_not_chosen`, `audiocpp_model_missing`,
  `audiocpp_voice_missing`, `audiocpp_unauthorized`,
  `audiocpp_server_unreachable`, `audiocpp_busy`,
  `audiocpp_insufficient_memory`, `audiocpp_model_failed`,
  `audiocpp_stream_failed` or `audiocpp_unsupported_server`, and
  `audiocpp_stream_setup_failed` for any other setup failure. Audio received
  before a failure still plays. The server's own error text, which can name
  host paths, never reaches the browser.

### Pocket TTS through the server

When the owner's server has a Pocket model, the browser asks it to speak a
Pocket reply with `dispatch_options.tts = {enabled: true, provider:
"pocket_tts", transport: "server", pocket_voice, finalized_chunking:
"sentence"}`. `pocket_voice` is the voice the browser resolved: `{kind:
"builtin", id}` for a voice the server keeps by name (`^[a-z0-9][a-z0-9_]{0,63}$`),
or `{kind: "clone"}` for the Anima's equipped Pocket clone. The dispatch
contract refuses `transport: "server"` without a voice, and a voice without it.
`PocketServerFinalizedProvider` in `product_http/chat/tts.py` speaks it on the
finalized path above:

- **Model.** The Pocket model the owner chose in App Settings, or the server's
  only one (`LocalAudiocppSpeech.pocket_model`). Otherwise the reply fails with
  `audiocpp_no_pocket_model`, `audiocpp_pocket_model_missing` or
  `audiocpp_pocket_model_not_chosen`.
- **Voice.** A built-in voice goes by name; audio.cpp reads it from the Pocket
  package's `embeddings/<id>.safetensors`. A clone sends its `engine_reference`
  WAV inline (`read_pocket_clone_reference`). No tone or language is sent.
- **Text.** Each sentence is prepared as the browser engine would speak it,
  tags left out and the rest spelled out as English
  (`domain/pocket_speech_text.py`, a port of the browser's `pocketSpeechText`
  checked by `tests/fixtures/pocket-speech-text-cases.json`), so `part_text` is
  exactly the spoken text.
- **Failures.** Every `tts.error` names the `part_index` of the sentence whose
  audio failed (none before the first), so the browser can speak the rest
  itself. A voice the server lacks, or a clone saved without a reference, is
  `pocket_voice_not_on_server`; other failures keep their `audiocpp_*` code or
  are `pocket_server_stream_setup_failed` / `pocket_server_stream_failed`.

A legacy per-Anima voice catalog holds browser embeddings, so it is never sent
to the server.

## Client-side speech recognition

The frontend and desktop use client-side offline STT (Parakeet for English,
SenseVoice-Small for Japanese, Korean and Chinese), MicVAD, and smart-turn
turn detection; see [voice](../../frontend/runtime/voice.md). Check frontend
speech ownership before adding backend audio processing; the local API has no
STT or LiveKit session routes.

## Voice Session State

Normal chat resolves any request-local TTS session state inside the
`chat:sse` request. Durable voice configuration belongs in anima settings,
voice catalog metadata, or provider-side resources.

## Voice Catalog Storage

Named Pocket clones are caller-owned Local `voice` content shared across that
owner's Animas. `GET`/`PUT /v1/voice-content` use the existing typed content
library and revision-checked Save contract. Each `pocket-tts-catalog-v1`
descriptor retains one `pocket_voice_catalog` (`.bin`) containing a neutral
embedding and may retain one `source_sample` (the unchanged WAV, MP3 or Ogg
recording). Locally authored clones retain the recording; clones imported with
a complete Anima contain only the encoded catalog.
Each file is limited to 25 MiB. Save, scan and package admission reject malformed
audio, non-finite embeddings, invalid dimensions and mismatched file membership.
Format and encoder provenance may be retained in the descriptor's `provenance`.
A Pocket clone may also retain an `engine_reference`: a mono 16-bit WAV of at
most 15 s and 5 MiB, which an audio.cpp server clones from. New clones save one
when Web Audio can decode the recording, and rename keeps it.

An audio.cpp clone (`audiocpp-reference-v1`) holds that `engine_reference`, an
optional typed `reference_transcript` (UTF-8 `.txt`, at most 8 KiB; models
such as Qwen3-TTS and BreezeTTS 2 refuse a clone without one) and an optional
`source_sample`, with one `neutral` voice; `app/services/content_voice.py`
validates both codecs. Recordings and engine references never leave the
installation: package export strips them, and an Anima package leaves out an
audio.cpp clone entirely.

The existing Anima `voice:plan`/`voice:commit` commands equip a clone by catalog
identity. A runtime mount projects only its encoded catalog into `voice.files`, and says
with `has_engine_reference` whether the clone keeps a server reference;
an original recording, when present, remains available through the owner-authorized
registered file endpoint. Anima ZIP export excludes that recording and carries
only the active PocketTTS clone, as described in the
[package boundary](../features/typed-content-and-marketplace.md#local-package-boundary). Rename updates the same catalog item under its expected revision.
Deletion uses the normal content Delete endpoint and refuses voices still bound
to any Anima. Selecting a built-in voice removes the clone binding.

Legacy Animas may reference a Pocket voice catalog uploaded through the dedicated
`/v1/animas/voice-catalogs/uploads` lifecycle (shared routes over
`VoiceCatalogUploadService`). The authenticated PUT is bounded and spooled under
the composition's staging directory (`data/staging/uploads` locally) into its
private storage; finalization validates the catalog and publishes
a normal standalone file plus metadata sidecar under
`content/local/voices`. This voice-specific upload path is separate from
private chat attachments; see
[custom Animas and typed content](../features/custom-animas-and-content.md).

## Adding Voice Features

When adding or changing voice behavior:

1. confirm whether the frontend already performs the function client-side
2. keep provider secrets server-side
3. prefer short-lived credentials or proxied backend calls for browser access
4. document the supported transport and its compatibility constraints
5. add tests around auth, provider error mapping, and binary/audio responses


## Shared bounded speech ports

`app/ports/voice.py` retains the local STT/TTS provider protocols and adds
composition-owned `SpeechCall`, `SpeechLimits` and `SpeechCallBoundary`.
`app/services/bounded_speech.py` admits one server-proxied call, caps text and
PCM16 input before forwarding it, caps output bytes, enforces a deadline and
closes streams on disconnect. Disposal and receipt persistence have separate
finite cleanup deadlines. It returns no browser provider token. The
composition must select a provider that does not retry internally; every paid
retry needs a fresh admission.

Each provider pull uses the same absolute deadline. Consumer work between
yielded chunks runs outside its cancellation scope; the next pull fails if
the deadline expired while the consumer was busy. Closing still disposes the
provider and input streams and records one cancellation outcome.

`SpeechCallOutcome` separates observed transport units from optional measured
provider units. Legacy speech providers expose no billing receipt, so the shared
adapter leaves `provider_usage` unknown, including on successful completion.
This does not settle an uncertain call as zero. Paid compositions must reconcile
provider usage in their boundary rather than infer charges from delivered bytes.

`OwnerVoiceCatalog` makes list, clone and delete ownership explicit. Clone
samples are bytes with names/content types, never local paths. Implementations
validate and bound sample count, bytes and duration before provider dispatch,
authorize the selected voice, and meter clone operations. Browser-local voice
engines may keep clones as owned content. Existing local ElevenLabs routes and
browser-local model execution continue using their current adapters; these ports
do not themselves activate hosted speech or change those local workflows.
