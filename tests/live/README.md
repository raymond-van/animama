# Live Integration Test Helpers

`tests/live` contains helper fixtures for integration-style tests that need a
real FastAPI server and database, plus opt-in provider smoke tests. Normal chat
coverage exercises the direct model-client runtime.

## Server Fixture

`tests/live/conftest.py` provides `anima_server_base_url`. The fixture:

1. receives the testcontainer PostgreSQL URL from the shared `db_ready` fixture
2. points `ANIMAMA_DATABASE_URL` at that database before importing the app
3. starts the FastAPI app in-process with Uvicorn on a random localhost port
4. waits for `/health`
5. yields the base URL to the test
6. shuts the server down after the test

The fixture shares the disposable database with the test process. It does not
configure `ANIMAMA_PUBLIC_ORIGIN` for its chosen port or install the production
`LocalH11Protocol` transport, so it is not acceptance evidence for local HTTP
admission or streaming. Use `tests/test_local_http_transport.py` and its
isolated composition for those checks. A product request through this helper
requires compatible origin/bootstrap configuration; fixture availability alone
does not establish a working product journey.

Example:

```python
@pytest.mark.asyncio
async def test_my_feature(anima_server_base_url: str, async_session) -> None:
    async with httpx.AsyncClient(base_url=anima_server_base_url) as client:
        response = await client.get("/health")
    assert response.status_code == 200
```

## Current Chat Runtime Smoke Checks

For local checks that should avoid provider calls, run the backend with
`ANIMAMA_LLM_SKIP=1`. Startup then registers `MockModelClient` for all direct
provider families.

Useful focused automated checks from the repo root:

```bash
uv run pytest -q tests/test_direct_chat_turn_executor.py tests/test_direct_chat_model_clients.py tests/test_model_client_registry.py
uv run pytest -q tests/test_anima_chat_sse.py tests/test_anima_sse_events.py
```

`test_openai_responses_apply_patch.py` is an opt-in provider smoke for the
official OpenAI Responses `gpt-6-luna` row. It verifies that the model emits a
native `apply_patch_call`, accepts the matching `apply_patch_call_output` through
`previous_response_id`, and then satisfies a strict structured response. Run it
only with a real key:

```bash
ANIMAMA_RUN_LIVE_TESTS=1 uv run pytest -q tests/live/test_openai_responses_apply_patch.py
```

The test uses `ANIMAMA_LIVE_OPENAI_API_KEY` when set, otherwise
`OPENAI_API_KEY`. It skips when live tests are disabled or the test-suite
placeholder key is active.

`test_anthropic_messages_contract.py` records the Anthropic Messages behaviour
the Anthropic adapter and Memory Manager runtime rely on: strict tools and
structured output, thinking resend, mid-conversation system messages, native web
search, threshold compaction, the memory tool, prompt caching and error shapes.
`test_prompt_cache_layout.py` measures the share of input each provider path
serves from its prompt cache over a scripted six-turn chat. Every run tags its
synthetic identity with a fresh nonce, so reruns do not read an earlier run's
cache while the shared text before the identity stays under the provider minimum. Set
`ANIMAMA_TEST_LOCAL_CHAT_BASE_URL` and `ANIMAMA_TEST_LOCAL_CHAT_MODEL` to include a local
Chat Completions server.

Both make paid requests. They need `ANTHROPIC_API_KEY`, and the harness also
needs `OPENAI_API_KEY`. A full run of both costs well under US$0.50. It includes
six web searches, one compaction request of about 57,000 tokens, and 16
six-turn harness passes across the production layout, the candidates and the owner
layout. Run a single harness test with `::test_name` to spend less. Use `-s` to
see the recorded measurements, which contain no request or response content.
With the owner-only secrets file:

```bash
ANIMAMA_RUN_LIVE_TESTS=1 uv run --env-file "$HOME/.config/animama/dev-secrets.env" pytest -q -s tests/live/test_anthropic_messages_contract.py tests/live/test_prompt_cache_layout.py
```

`test_anthropic_direct_turn.py` runs `DirectChatTurnExecutor` with the real
Anthropic adapter against Claude Haiku 5.5:

- one structured turn;
- one memory-tool round, and a next turn rebuilt from the stored rows;
- a turn that searches the web with Anthropic's server tool;
- a turn that compacts on the server at the 50,000-token minimum trigger, and
  a next turn replayed from the stored compaction block.

Memory tools and chat storage are the offline fakes. It needs only
`ANTHROPIC_API_KEY`. A full run costs under US$0.05: one or two web searches,
billed per search, and one compaction request of about 60,000 tokens.

`test_anthropic_memory_manager.py` runs `MemoryManagerService` with the real
Anthropic Memory Manager runtime on Claude Haiku 5.5 over a small seeded memory
workspace in the test database. Asked to record a preference, the run must
propose an approval through the memory tool; approving it from a freshly built
service, as after a restart, must commit the change and resume to completion,
the older contradicting line in `PROFILE.md` must be corrected, and no progress
or scratch file may be proposed. It needs `ANTHROPIC_API_KEY`
and Docker for the test database, and costs under US$0.01 (about 10,000 input
tokens).

`test_gemini_tts_contract.py` records what the Gemini voice relies on, through
the pinned SDK client:

- on both 3.8 TTS models, one- and three-sentence inputs with and without a
  speaking style: time to first audio, chunk sizes, format, sample rate, byte
  order and whether the style is accepted;
- one two-sentence reply through `server/gemini_tts_service.py`, which must
  stream re-framed PCM and end with `done`.

It needs only `GEMINI_API_KEY` and costs under US$0.01. Run it with `-s` to
see the measurements; no key or audio is printed or saved:

```bash
ANIMAMA_RUN_LIVE_TESTS=1 uv run --env-file "$HOME/.config/animama/dev-secrets.env" pytest -q -s tests/live/test_gemini_tts_contract.py
```

`test_audiocpp_contract.py` pins the audio.cpp server behaviour the audio.cpp
voice and Pocket's server mode rely on: model discovery, SSE speech, errors
before and during a stream, WAV sample rates, inline references, cancellation
and, for a server built with `bearer_auth`, the token. It runs only against a
server you start on this computer, with a Pocket model in both `streaming` and
`offline` mode (see the test's docstring for the config), and needs no key:

```bash
ANIMAMA_TEST_AUDIOCPP_SERVER_URL=http://127.0.0.1:<port> uv run pytest -q tests/live/test_audiocpp_contract.py
```

`ANIMAMA_TEST_AUDIOCPP_POCKET_VOICE` names an installed Pocket voice (default
`alba`), `ANIMAMA_TEST_AUDIOCPP_REFERENCE_WAV` a short 16-bit WAV for the
reference check, and `ANIMAMA_TEST_AUDIOCPP_TOKEN` the token of a `bearer_auth`
server; the token case skips without it.

## Manual OpenAI Stream Metadata Smoke

Use this checklist only when validating a real OpenAI-backed local or staging
stack with `OPENAI_API_KEY` configured and a non-incognito chat turn.

1. Select a provider through the anima chat profile default or request
   `model_provider_id`. Use `OpenAIHTTPAgent:*` for Chat Completions and
   `OpenAIResponsesHTTPAgent:*` for Responses.
2. Send a `chat:sse` turn and confirm the browser-facing stream contains the
   supported Animama events such as `user.response`, `emotion.update`,
   `avatar.gesture.requested`, optional TTS/title events, `error`, and exactly
   one route-owned `run.completed` on completed/error paths.
3. Confirm raw upstream provider events are not forwarded as SSE frames. OpenAI
   chunks, Responses lifecycle events, assistant `phase`, function-call
   fragments, native hosted tool events, and unknown provider events should be
   visible only through sanitized logs and compact persisted metadata.
4. Inspect the visible assistant `chat_messages` row. It should contain
   `message_data.structured` and `message_data.model_client.raw_provider_metadata`.
   When provider stream observations occurred, that metadata should include a
   compact `stream_event_summary` with event counts and warnings rather than raw
   provider payloads.
5. For Chat Completions, confirm `stream_event_summary.finish_reasons` is present
   when the provider sends a finish reason. If usage is missing, expect a
   `missing_usage` warning rather than raw usage payloads.
6. For Responses, confirm `message_data.openai.response_id` is present and the
   parent `chats.openai_previous_response_id` advances to that ID. The stream
   summary should include terminal completion information when
   `response.completed` or compatible `response.done` was received.
7. For phased Responses output, confirm `final_answer` text is the public chat
   output and `commentary` is only internally observed. If a stale cursor forces
   manual history replay, persisted assistant phase metadata should be serialized
   back onto assistant input items.
8. For Responses-native web search or other hosted tools, enable only catalog
   rows that advertise the capability and confirm native hosted tool lifecycle
   observations appear as compact summaries such as `native_tool_events` or
   `native_tool_summaries`.
9. Send an incognito Responses turn and confirm local `chat_messages` rows and
   `chats.openai_previous_response_id` do not advance. The upstream Responses
   request should use `store=false`.
10. Fetch `/v1/chats/{chat_id}/messages` and confirm public history responses do
    not expose raw provider response bodies or full raw stream events.

## Troubleshooting

If the in-process server fixture fails:

- ensure Docker is running for testcontainers
- check Docker permissions for the current user
- run with `--log-cli-level=DEBUG` for startup details
- confirm imports from `animama.server.app` work in the current environment

If provider-backed manual checks fail:

- verify the selected `model_providers` row is active
- verify the anima chat profile has a valid default provider when the request
  does not pass `model_provider_id`
- check normalized OpenAI error codes such as `openai_authentication_error`,
  `openai_rate_limit`, `openai_previous_response_unresolvable`, or
  `openai_stream_incomplete`
- inspect sanitized `model_client_stream_event` and
  `model_client_stream_event_summary` logs instead of raw provider payloads
