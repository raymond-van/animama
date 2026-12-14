# Generate content in the app: Gestures and Reactions first

Source agreement: [#942](https://github.com/raymond-van/animama/issues/942),
published from the agreed [spec](in-app-generation-spec.md) and last captured
at 2026-11-27T16:19:34Z, after the owner added R2.5 (R3.7 was added on 2026-11-26). The owner accepted the spec on 2026-11-24, including P1
and P3 to P12. It was revised on 2026-11-26 where delivered work changed a
fact (the ChatGPT plan connection, #919, and chat image input, #904), and the
owner added R3.7 the same day.
Authorized scope: Phases 0 to 7. The owner approved this plan on 2026-11-26
(G0), including D1 to D17, and authorized Phases 0 to 3 the same day and
Phases 4 to 7 on 2026-11-27, with the merge of the first pull request. D18 to
D20 were added after G0 to meet R3.7. Gates G1 to G9 still apply where the
phases name them. On 2026-12-13 the owner authorized Phase 8's spike and
candidate design, then approved the design as proposed (G6) and with it
Phase 8's build, which was done and reviewed by 2026-12-14. Its live trials
in the owner's own Claude clients and the full pre-push suite (G3) are
open. Phase 9 is not authorized.
Planning baseline: `origin/main` at `4ba6db1c5`, which the line numbers below
refer to. Implementation base: `origin/main` at `be048d5b3`, merged as
`c2f9fa3b5`; the two commits between them change only lifecycle and licensing
documents.
Workspace: worktree `in-app-generation`, branch `feat/in-app-generation` for
the first pull request and `feat/in-app-generation-phases-4-7` for the second; the
third, for Phases 8 and 9, is branch `feat/in-app-generation-phase-8` in
worktree `in-app-generation-phase-8-5cddb1`, cut from the second at
`8155045fa`. The
spec snapshot was first committed as `4e53de1aa` and refreshed in `8d8cfde6d`. Task stack `animama-generate` at
`http://animama-generate.localhost:9300` (development mode), started with
`./reset.sh --name generate --base-port 9300` when a phase needs it and
stopped afterwards; it holds only test data.

## Purpose and context

After this plan, a person running Animama locally opens a **Generate** page,
asks for a Gesture or Reaction in words, and watches drafts play on an Avatar.
An AI assistant with no persona writes each draft as an `animaPoseClip/2.0`
clip, with its face keyed from the named blendshapes the chosen Avatar
offers. The app validates it, runs the motion checks the `animama-animation`
skill uses, has the assistant repair what fails, and lists what is left as
warnings. The person revises by chat, then saves the draft as Local content
through the creator's own save path. The same assistant opens from a floating
control in the Gesture and Reaction creators. It works on a ChatGPT plan model
first, then on any Model connection whose model calls tools. Later phases add
batches, effects on the timeline, references and presets, and a connector for
a person's own Claude client. Nothing here exists in the hosted composition.

The spec's first usable phase (one new Gesture end to end on a ChatGPT plan
model) is Phases 0 to 3 of this plan. Phases 4 to 8 follow the order the
owner accepted as P12.

Orientation, from read-only surveys on 2026-11-26. Backend paths are under
`src/backend/animama` and web paths under `src/frontend/web/src` unless they
start with `src/`, `tests`, `docs`, `scripts`, `contracts` or `.agents`.

- **The skill's loop.** `.agents/skills/animama-animation/` holds `SKILL.md`
  and eight reference files (72 KB). Its steps are: a short interview, plan
  the beats, write the clip, `animation validate`, `animation check`, look at
  the live preview and `animation:render` sheets, then `animation:save`
  through the Gesture creator in a headless browser. A batch is at most ten.
  It names no repair limit.
- **Motion checks.** `lib/avatar/motion-authoring/checks.ts` `checkMotion(clip,
  avatars, options)` (L222) returns `MotionCheckReport` (L83) with findings in
  ten categories (L44-54): pose, range, smoothness, oscillation, intersection,
  fingers, contact, feet, loop seam and parity. It needs the clip and loaded
  three-vrm `VRM` objects, and no renderer, canvas or DOM. Today it runs in
  Node through Vite (`src/frontend/web/scripts/animation.mjs` L10-32) on VRMs
  loaded by `headlessVrm.ts` `loadHeadlessVrm` (L63), which replaces textures
  with placeholders. The earlier authoring plan measured about 15 ms to load
  each VRM and about 0.5 s to check a short clip on both Included Avatars. The
  app imports nothing from `motion-authoring/` today.
- **The validate step.** `motion-authoring/cli.ts` `compactClipFile` (L151)
  joins `validateAnimaPoseClipV2` (`poses/animaPoseClip/schemaV2.ts` L247),
  the anatomical hard limits (`anatomicalLimitIssues`, L181) and the 2 MiB
  size cap. `cli.ts` imports Node modules, so the app cannot import it. The
  creator and the backend apply no hard-limit check.
- **Backend clip validation.** `app/services/idle_clip_validation.py`
  `validate_clip_v2_timeline` (L439) mirrors the frontend's structural
  validator. Shared fixtures keep the two aligned
  (`tests/test_pose_clip_v2.py`). `content_save_service.py` caps a clip at
  2 MiB (L70).
- **Review frames.** `src/frontend/web/scripts/animation-render/render.ts`
  draws the skill's contact sheets: front, three-quarter, side and face views
  (L61-79) per Avatar and time, on its own `WebGLRenderer`. It is a script
  page outside the app's TypeScript project, built from app modules. The
  earlier authoring plan measured about 6 s a sheet on the software renderer
  that script uses.
- **Creators.** Gestures and Reactions share `ui/action-editor/
  ActionEditorPage.tsx` (L139). The document is an `ActionDocument`
  (`actionDocument.ts` L14-27) in React state; the live timeline is the
  Zustand `usePoseCreatorStore`; undo is `useCreatorHistory`, which snapshots
  the sequence and dependencies. An Included item is customised into a new
  Local item at its first Save (L346-426), and a non-portable item is refused
  (L356).
- **Reactions carry no body motion.** `sanitizeReactionSequence`
  (`actionDocument.ts` L165-176) removes joints, hands, contacts and
  `plantFeet`. A Reaction is face expressions and effect events, placed by
  `suggestedEmotion` and `suggestedIntensity` (1 to 4).
- **Faces.** A clip's `expressions` tracks take any expression name
  (`poses/animaPoseClip/schemaV2.ts` L592-607). At load every morph-target
  name becomes an expression of the same name, and ARKit shapes are also
  registered under their canonical names
  (`docs/frontend/runtime/avatar-animation.md`, "ARKit face shapes"). VRM
  mood presets and VRoid's `Fcl_*` parts play on every Avatar: each brow, eye
  and mouth region uses the Avatar's own VRoid part, else its standard MMD
  morph, else an ARKit mix, else the preset
  (`docs/frontend/runtime/avatar-emotion.md`, "Faces on non-VRoid Avatars").
  `Avatar.getAvailableExpressions()` lists what an Avatar offers
  (`lib/avatar/expressionUtils.ts` L22), and `pnpm -s vrm:inspect` reports it
  for a file. Included Gestures key whole-face presets (`happy` in 111 of
  152), and Included Reactions key the per-region parts, which keep the mouth
  mostly closed under lip-sync. The skill's face guidance names VRM presets
  only.
- **Project file.** `animamaActionProject/1.0` (`actionProject.ts` L25-39)
  carries the intent, name, AI description, Selector ID, emotion and
  intensity, the sequence and typed dependencies. The creator's Import accepts
  it (`parseActionImport`, L158).
- **Save path.** `saveAction` (`ActionEditorPage.tsx` L636-740) validates the
  document and calls `useActionEditorActions` (`query/mutations/
  useActionEditorActions.ts` L157), which sends `PUT /v1/gestures/{entry_name}`
  or the Reaction equivalent (`product_http/routes/typed_content.py` L416) to
  `ContentSaveService.save_descriptor_streams` (L464-591). A Gesture needs a
  name, an AI description and a Selector ID. A new item whose folder exists
  fails with `content_path_exists`.
- **Preview.** Creators play the store's clip through
  `PoseCreatorPreviewProvider` (L79-196) and `ActionEditorScene` (L18-149),
  with transport actions in the store (L1501-1556). The Avatar comes from
  `useContentCreatorModelPreview`: the last active Anima's model, plus the
  Included Avatars when `includedAvatars` is set, which only the Avatar Effect
  creator does. `ContentPreviewExclusiveCanvasGate`
  (`ui/content-preview/ContentPreviewDockProvider.tsx` L167-197) keeps one
  Avatar canvas mounted. Effects on a timeline preview through sandbox entries
  built from the document's dependencies.
- **Entry points.** The Create page lists creators in `ACTION_CREATORS`
  (`ui/create/CreateHubPage.tsx` L73-82) and the sidebar in
  `PRIMARY_CREATE_LINKS` (`ui/sidebar/SidebarCreateMenu.tsx` L52-68);
  `ui/create/CreatorEntryPoints.test.ts` pins both. Capability gates are
  `ui/app/RuntimeFeatureGate.tsx` (L8) and `app/runtime/route-admission.ts`
  (L70).
- **Creator layout.** The Gesture and Reaction creator draws panels over a
  full-bleed scene, with the timeline anchored at the bottom
  (`ActionEditorWorkspace.tsx` L707-714). Nothing floats above its panels
  today. `ui/content-creator/CreatorFloatingPanel.tsx` exists for the effect
  creators.
- **Chat components.** `ChatConversation`, the `ChatInput` primitives and the
  Markdown `Response` (with the image and HTML policy) are in
  `src/frontend/packages/product-ui` and take plain props.
  `ChatGPTPlanUsageNote` (`ui/components/chatgpt-plan-usage-note.tsx` L15)
  also takes plain props. The chat's model picker,
  `ChatInputModelSelector` (`ui/components/chat-input.tsx` L418), needs an
  Anima and writes its chat profile.
- **Model clients.** `ModelClient.stream(ModelClientRequest)`
  (`app/model_clients/types.py` L331) is provider neutral: a `DirectChatPrompt`
  with function tools goes in, and the final carries `tool_calls`, `usage` and
  a `continuation`. `server/model_clients.py` (L46-114) registers the Chat
  Completions, Responses, Anthropic and ChatGPT plan clients, or one mock for
  all under `ANIMAMA_LLM_SKIP`. Tool results return to the model as messages
  shaped per provider family; the helpers that build them are private to the
  chat turn (`app/chat/direct_turn/model_stream.py` L989 and L1120,
  `provider_state.py` L361). That turn's loop is bound to Anima chat: four
  rounds, memory tools and a chat. The plan client always asks for an
  `interactive` token (`adapters/model_clients/openai_responses/
  chatgpt_plan_client.py` L192). The Memory Manager's Agents SDK client on the
  plan route (`adapters/memory_manager/chatgpt_plan_agents.py`) serves only
  unstreamed calls.
- **Images.** A request carries `ModelClientImage` bytes keyed by id
  (`types.py` L320), named from the prompt by `model_client_image` parts
  (`app/model_clients/image_parts.py`), at most 20 a request. Every adapter
  reads images only in user messages, and a tool result is text. A chat image
  is a user file with `metadata.kind` `image`: the server keeps one canonical
  copy (long edge at most 2,000 px), and the Library lists it.
- **Catalog flags.** A model row has `supports_tools` and `accepts`
  (`domain/model_provider.py` L16-35), both in the public
  `PyModelProviderCatalogItem`. Two built-in rows carry prices, and
  `estimate_model_token_cost` (`app/util/model_pricing.py` L162) has no
  production caller. Plan rows have no price. No screen shows token use today.
- **Preferences.** Model roles are keys in `user_settings.preferences`, a
  free-form JSON object; the settings route validates only the role keys
  (`product_http/routes/settings.py` L28-39).
- **Streaming and stop.** Chat frames come from `format_sse`
  (`product_http/chat/sse_events.py` L105). A chat stops when the page closes
  the request; there is no stop route. Only chat streams a run.
  `GET /v1/events:sse` sends heartbeats only, so pages learn of changes by
  polling.
- **Routes and capabilities.** `product_http/inventory.py` lists every route
  as `_shared`, `_local` or `_excluded(capability)`. `chatgpt_plan` is the
  precedent for a local-only capability: `app/contracts/
  runtime_capabilities.py` L84, `server/runtime_capabilities.py` L93,
  `contracts/runtime-capabilities/hosted.json`, `contracts/hosted-web.md`,
  `app/hosted-runtime/hosted-composition.ts` L537 and their tests.
- **Contracts.** `contracts/versions.json` has `local-http` `25.0.0`.
  `runtime-contracts` is `0.25.0` and `product-ui` `0.22.0`. Any structural
  OpenAPI change needs a new major, and changed declarations need a package
  bump (`scripts/package-sets` `compare`).
- **Persistence.** The Alembic head is `reasoning_effort_20261112`
  (`0002_reasoning_effort.py`). No revision creates a table yet. Newer
  per-owner tables name their owner column `owner_user_id` and use `JSONB`.
- **Chats are a different store.** `chats.anima_id` is required, and the chat
  list, chat search, Reflections and episode notes all read `chats` and
  `chat_messages` by owner.
- **Admission.** `local/http/admission.py` admits browser requests by Host,
  Origin, fetch metadata and a CSRF header. On desktop it also needs the
  renderer's per-launch cookie, so no outside process is admitted. A
  self-hosted stack admits any local caller that sends the right headers.
  Nothing pairs an outside client today.
- **Journeys.** Stacks under test run `ANIMAMA_LLM_SKIP=1`. The mock model
  client replies with fixed text, and the Memory Manager swaps in a
  deterministic runtime (`adapters/memory_manager/fake_runtime.py`).
- **Language.** The page sends its locale as `ui_locale`;
  `app/chat/conversation_language.py` (L55-66) turns it into a reply-language
  instruction.
- **Records.** Every tracked file needs an entry in
  `licenses/source-review.json`. The next free ADR number is 0041.

### How a run works

This is the design the phases build (D1 to D8). Names are proposals.

1. The page posts the person's message to
   `POST /v1/generation/conversations/{id}/runs:sse` with the chosen model,
   the selected draft, the UI locale and the names of the chosen Avatar's
   expressions (D19). The backend owns the instructions, the tools and the
   stored conversation; the page supplies none of them.
2. **Write pass.** The backend sends one model request: the shared authoring
   guidance, the recent conversation text, the selected draft (for a revision)
   and the message. The model may ask questions once, then writes the clip
   through function tools. Each write is checked on the server for size and
   structure, and the tool result lists any problems by JSON path, so the
   model fixes structure inside the pass.
3. The backend stores the draft version and tells the page. The page runs the
   full validation (with the anatomical limits) and, when the clip loads,
   plays it in the preview and runs the motion checks on both Included
   Avatars. It sends the report back with `PUT …/check-report`.
4. **Repair passes.** While the report has failed checks, the backend sends a
   fresh request with the guidance, the current clip and the findings, and the
   model edits the clip. At most three repair passes run for a draft version.
5. **Frame review.** With a model that accepts images, the page renders one
   contact sheet per Included Avatar and uploads them. The backend sends one
   request with the sheets in a user message. The model accepts the draft or
   makes one edit, which the page checks once more.
6. The draft ends `ready`, or `warnings` with what remains in plain words, or
   `failed` with a reason when no version loads. The run's last frame carries
   its token use. Save and Open in creator are the person's actions on the
   page.

Each pass is a new request built from stored state, not one growing tool
transcript. A run therefore makes at most five model passes for a draft
version: one write, three repairs and one frame review.

## Threat model

Assets: the person's plan allowance and provider keys, their Local content and
reference images, their own Avatar's appearance, and the integrity of what the
app loads and saves. Boundaries: the model and the backend (untrusted output),
the page and the backend (`/v1/generation`), the backend and the model
provider, and, in Phase 8, an outside client and the backend.

| # | Threat | Mitigation | Tests |
| --- | --- | --- | --- |
| T1 | Model output makes the app load or save something harmful. | A clip is parsed as JSON, capped at 2 MiB and validated on the server at every write, and validated again by the page before it reaches the player. Save goes through the typed save path with its own checks. Text renders under the existing Markdown policy. | An unloadable output reaches neither the preview nor Save; oversized and malformed tool arguments are refused; raw HTML and outside images in assistant text do not render. |
| T2 | The assistant becomes a way to run commands or read files. | Tools are a fixed authoring set with typed arguments: no shell, path, URL or command. A name the model invents is refused. Since Phase 6 the set also plans a batch and lists and reads portable Library effects. | The tool list is pinned; an unknown tool and a path-like argument are refused. |
| T3 | The feature becomes a relay that spends the plan for other tools. | The backend builds every request from fixed instructions and tools; a caller supplies only the person's message, the page's reports, a creator's open document (validated and bounded as model output is) and ids: Library Gestures, its own uploaded images with a kind label, and a style preset. The backend reads each id itself and owns the preset's sentence. No route takes instructions, a tool list or model output from its caller. The connector never starts a model request. | No generation route accepts instructions or tools; a connector call makes no model request. |
| T4 | Content leaves the machine that should not: non-portable content, or the person's own Avatar. | Reference, example and effect lookups refuse non-portable items in the service before any byte is opened, not only in the picker. Reference images are the person's own stored copies without metadata, sent without file names and only to a model that accepts images. Review frames are rendered only on the Included Avatars, by a renderer that takes no other Avatar. Of the person's own Avatar, only the names of its expressions and blendshapes are sent (R3.7). Requests go only to the provider of the chosen model. | A non-portable item cannot be read by a tool or chosen as a reference; the frame renderer accepts only Included Avatar ids; a run request carries names and no other Avatar data. |
| T5 | Assistant conversations leak into chat features. | Conversations and drafts have their own tables, with no Anima and no row in `chats` or `chat_messages`. | After a run, the chat list, chat search, Reflection input and memory files do not contain it. |
| T6 | The page's check report or frames are forged or oversized. | The report is schema-checked and bounded. Frames are decoded by the bounded image opener chat images use, capped in count and size, and kept only for the request. A report changes only the warnings a draft shows; loading and Save never depend on it. | Oversized reports and frames are refused; a frame is in no table or file after the run. |
| T7 | A run spends without limit. | Passes per draft version, tool rounds per pass, drafts per request (ten), concurrent streams of a batch (two), a batch's model responses (408) and time (60 minutes), examples (three, 64 KiB together), images per request (four) and frames per review are fixed limits in the service. One run at a time per conversation. On a route without a stored-response cursor, examples and images are sent again on each tool round of an authoring pass: at worst 88 requests of a batch carry them. | Each limit ends the run with the draft kept; a second run on a conversation is refused. |
| T8 | The hosted composition exposes the feature. | A `content_generation` capability is false in the hosted contract, the routes are withheld by it, and the hosted page refuses a runtime that reports it. | Inventory, capability and hosted-composition tests. |
| T9 | An outside process drives the authoring tools without the person's consent (Phase 8). | The connector's admission rule (D22): a paired token, on the connector's path only, never from a page. Pairing is the person's action, and on the desktop app only the app's own window can pair. The token is shown once, stored hashed and revocable. | Phase 8's negative tests: unpaired and revoked clients are refused; the token opens no other route. |
| T10 | Text the person did not write steers the model: blendshape names from an Avatar file, names, descriptions and labels of Library effects and Gestures, and words inside a reference image. | Names are capped in number and length, lose control characters and reach the model as a list of data. Library text reaches the model only as tagged, escaped data. Words inside an image cannot be escaped and are declared not to be instructions. The tools can only author a draft, so the worst result is a poor draft. | An over-long name and one with control characters are dropped; the cap holds; a name worded as an instruction changes no tool behavior. |
| T11 | A paired client reaches beyond authoring (Phase 8). | A fixed tool list; the token opens no other route; a connection reads and changes only its own drafts; no tool saves, deletes, or takes a path, a URL or a command; no connector call starts a model request (T3). | The tool list is pinned; another connection's draft and an in-app draft read as missing; no model client is built. |
| T12 | Something leaves the machine through the connector that should not (Phase 8). | D27 and D28: the frame renderer takes only the Included Avatars, a report and a draft's status leave out the comparison with the person's Avatar, and no tool reads the Library beyond the named examples. One fact of the Library is told: whether a Selector ID the client proposes is taken (D24's validation). | Tool results hold no Library text and no Avatar name; a draft the chosen Avatar lacks a name for reads as one it does not; the renderer's existing test. |
| T13 | Text the connector returns steers the person's agent, which may be able to run commands (Phase 8). | The connector returns only Animama's shipped text, the connection's own drafts and reports that Animama's code builds. Connector conversations take no in-app run, so Library text cannot enter them. The backend takes a report from the page as it takes any: on a self-hosted stack a local program that sends a page's headers can store one, which ADR 0002 already accepts; in the desktop app only the app's own window can. | An in-app run on a connector conversation is refused. |
| T14 | The connector's token leaks: from the client's configuration, where it is readable, or to a program that takes the port while Animama is closed and receives the client's next call (Phase 8). | Accepted and stated in the instructions. The harm is the authoring tools on the connection's own drafts, and **Revoke** ends it. The extension keeps its code in the operating system's secure storage. | The token is in no log, listing or later answer. |
| T15 | A client fills the disk or keeps the page busy (Phase 8). | The limits of D30. | Each limit refuses, and the drafts stay. |

## Progress

- [x] Spec published as #942, read back, and committed as a snapshot
  (`4e53de1aa`, 2026-11-26).
- [x] Plan drafted on `feat/in-app-generation` from `origin/main`
  `4ba6db1c5` (2026-11-26).
- [x] G0: the owner approved this plan, including D1 to D17 (2026-11-26).
- [x] R3.7 added by the owner (2026-11-26): #942 updated and read back, the
  snapshot refreshed, D18 to D20 added.
- [x] Workspace setup (2026-11-26): `origin/main` merged, Phases 0 to 3
  recorded, the branch pushed, the plan linked in #942 at `efbb04497`, the
  issue moved to `triage:ready-for-agent`, dependencies installed with
  Python 3.12.13. No stack started.
- [x] Phase 0: feasibility trial (2026-11-26). The page trial answers C2.
  The authoring trial ran on a live plan model (G1, 13 of 15 requests) and
  confirms D4, D8, D18 and D19. Code Review #2 passed.
- [x] Phase 1: checks, validation, frames and guidance in app source
  (2026-11-26). Code Review #2 passed. The faces guidance waits for the
  owner (G7).
- [x] Phase 2: the assistant's backend (2026-11-26). Code Review #3 passed
  after two repair rounds. The package-set comparison runs on the pull
  request's candidate.
- [x] Phase 3: the Generate page (2026-11-26). Code Review #2 passed after
  one repair round. The live check on a plan model used three runs. Ends
  the spec's first usable phase.
- [x] `origin/main` (`9b275f6e4`) merged after Phase 3 (2026-11-26). Main
  dropped a Gesture's separate description, so a draft's project and the
  moved save carry only the AI description, and the packaged Gesture
  guidance gained main's rule for writing one. Targeted checks on the
  merged tree `20128b5b…`: 887 backend tests, the web unit suite (7,011),
  lint, types, i18n, the client and the licence record.
- [x] Integration review of Phases 0 to 3 (2026-11-26): no code defect
  across the phases; the fast journey suite (41 passed) and the package-set
  comparison passed on the candidate.
- [x] Full pre-push suite on the candidate `3d692bcb9` (G3, 2026-11-27): the
  backend and frontend suites passed; one browser test failed on an existing
  timing flake that also fails on `main`.
- [x] `origin/main` (`9e90a610b`, sidebar pins and Library delete) merged again
  on 2026-11-27. Main had taken `local-http` 26.0.0, `runtime-contracts`
  0.26.0 and revision file `0003`, so this change takes the next, as Phase
  2 planned: `local-http` 27.0.0, `runtime-contracts` 0.27.0, and
  `0004_content_generation.py`, which now follows `sidebar_pins_20261126`.
  The revision's id is unchanged. Earlier records in this plan keep the
  numbers they were written with. A development database that already ran
  the revision under its old place must downgrade it before upgrading.
  Targeted checks on the merged tree `554e9c05…`: 888 backend tests, the
  web unit suite (7,095), lint, types, i18n, the regenerated client, the CI
  policy tests and the licence record.
- [x] First pull request (Phases 0 to 3):
  [#956](https://github.com/raymond-van/animama/pull/956), merged on
  2026-11-27 as `12e333c4a` at the owner's request, after hosted Validation
  passed its full profile on the head `c6575e7bd`. The owner merged with
  the model list as built (INT-F2). His checks G4, G7 and G8 and the
  acceptance of ADR 0041 stay open and are listed in the next pull request.
- [x] Phase 4: other Model connections, reasoning effort, usage and cost
  (2026-11-27). Raised to the high-risk tier in review; Code Review #2
  passed. The manual check on a key-based model (G2) waits for the owner's
  spend approval.
- [x] The first pull request's re-merged head (`c6575e7bd`, with main's
  sidebar pins) merged into this branch on 2026-11-27. Phase 4's contract
  change takes `local-http` 28.0.0 and `runtime-contracts` 0.28.0 in turn.
  Targeted checks on the merged tree `961fff0f…`: 962 backend tests, the web
  unit suite (7,135), lint, types, i18n, the client and the licence record.
- [x] Phase 5: the creator control, revising and Reactions (2026-11-27).
  Reviewed at the high-risk tier; Code Review #3 passed after two repair
  rounds. The Reaction guidance waits for the owner (G7), and the live check
  from a creator and on a Reaction (G1) is not run yet.
- [x] Phase 6: batches and effects on the timeline (2026-11-27). Reviewed
  at the high-risk tier; Code Review #2 passed after one repair round. The
  live batch check (G1) is not run yet.
- [x] Phase 7: references and presets (2026-11-27). Reviewed at the
  high-risk tier; Code Review #2 passed after one repair round. The video
  trial (C3, G1) and the owner's decision on it (G5) are open, and no
  curated inspiration is shipped (G7).
- [x] `origin/main` (`85c9b7838`, README and desktop release files only)
  merged on 2026-11-27 as `9b4c89c83`.
- [x] Integration review of Phases 4 to 7 (2026-11-27): no code defect
  across the phases; passed at round 2 after one repair round. Four scope
  limits wait for the owner (G9).
- [x] `origin/main` (`51dd342f1`) merged on 2026-12-13 at the owner's
  request. Main had taken `local-http` 28.0.0, `runtime-contracts` 0.28.0 and
  revision file `0005` for the audio.cpp server, so this change takes the
  next: `local-http` 29.0.0, `runtime-contracts` 0.29.0, and
  `0006_generation_reference_images.py`, which now follows
  `audiocpp_server_20261128`. The revision's id is unchanged. `product-ui`
  is main's 0.24.0; this branch does not change that package. Earlier
  records in this plan keep the numbers they were written with. Conflicts
  resolved: the hosted contract page, the licence record, the generated
  client (regenerated) and the journey list in `playwright.config.ts`, where
  main removed a flaky discard journey and this branch adds the creator
  panel's. A development database already at `reference_images_20261127`
  from the old order reads as current but lacks main's audio.cpp table:
  downgrade it to `content_generation_20261126` on the source before this
  merge and then upgrade, or apply the statements of
  `0005_audiocpp_server.py` by hand. Targeted checks on the merged tree `0f775489…`: 1,420 backend
  tests (the assistant, migrations, contracts and the audio.cpp server),
  ruff, mypy, the import boundary, the licence record, the CI policy tests,
  the regenerated client, types, i18n, lint, Prettier, the journeys' type
  check and the web unit suite (7,626). The package-set comparison passed
  on the merge commit `8e253d6ee` against `51dd342f1`. Not run: journeys
  and the full pre-push suite (G3).
- [x] Phase 8, spike and design (2026-12-13): recorded as `19ffde786` on
  branch `feat/in-app-generation-phase-8`, cut from `8155045fa`.
- [x] G6: the owner approved the connector's design as proposed, D21 to
  D32, and authorized the build (2026-12-13). The live trials still need
  the number of requests he sets for each.
- [x] Phase 8, the connector's build (2026-12-13 and 2026-12-14): commits
  `7c4853561` to `78ce829c4` on `feat/in-app-generation-phase-8`. Admission
  by paired token on `/connector/mcp`, connections, the MCP endpoint with
  eight tools, the page's poll and Connections dialog, the desktop
  extension, the journey, ADR 0044 and the documentation. The phase's
  affected checks passed (the check record is in Phase 8). The page was
  shown to check and draw with its window hidden or minimised, in a headed
  browser and in the desktop app, once it has been on screen. The
  high-risk review found one blocking finding, a draft's status that told a
  client of the chosen Avatar's expression names; it was repaired, and the
  recheck and the checks half found no other. Two repair rounds.
- [ ] Phase 8, still open: the live trials in the owner's own Claude
  clients (an image result read by the model in a Code tab session and in a
  Claude conversation through the extension, then the check in each
  client), each within a number of requests he sets; the full pre-push
  suite (G3); and his decisions on the connection code's form, the Selector
  ID check and a page that has never been on screen.
- [ ] Phase 9: acceptance and closing records.

## Surprises & Discoveries

All from planning, 2026-11-26.

- The motion checks need no browser. They run in Node today, on skeletons
  with placeholder textures, so the page can run them without a second Avatar
  canvas. Only the review frames need WebGL.
- The validate step and the sheet renderer are script-only files. Both must
  move into app source before the app can share them with the skill.
- Anatomical hard limits are enforced only by the skill's `validate` command.
  Neither the creator nor the backend applies them, so a draft that passes the
  backend's structural validation can still fail the page's validation.
- A Reaction has no body motion: it is face expressions and effect events.
  Most motion checks therefore have nothing to measure on a Reaction, and a
  Reaction made before Phase 6 has expressions only.
- The skill is for Gestures. No shared guidance for authoring Reactions
  exists, so Phase 5 has to write it.
- Included Gesture clips have a median size of 24 KB and a ninetieth
  percentile of 45 KB (152 clips). Rewriting a whole clip at every repair
  would cost several thousand output tokens each time, which is why D4
  proposes an edit tool.
- Every model adapter reads images only in user messages, and tool results
  are text. Review frames therefore go in a user message of their own
  request, which D2's separate passes do anyway.
- A survey read the Anthropic adapter as treating the last plain user message
  as the turn, so a user message added after tool rounds could detach signed
  thinking blocks from their round. It was inferred from the code and not
  run. Separate passes avoid the case.
- The chat turn's tool loop is bound to Anima chat. Its provider-neutral
  helpers are private to that module, so Phase 2 moves them to a shared
  module instead of copying them.
- The Memory Manager's Agents SDK client on the plan route does not stream,
  and the Memory Manager has a second, hand-written loop for Anthropic. A
  loop on the model-client contract covers every provider with one
  implementation and streams.
- No screen shows token use, and prices exist for two built-in rows only.
  R6.3's estimate therefore appears for those models and for no other until a
  row carries a price.
- The backend cannot push to a page. Pages poll, and `GET /v1/events:sse` is
  a heartbeat. Phase 8's "drafts appear as they are made" will poll.
- On desktop no outside process can be admitted; a self-hosted stack admits
  any local caller with the right headers. A connector needs a new admission
  rule in both, and a way for an outside client to reach a desktop backend.
- The Gesture and Reaction creator's preview offers no Included Avatar today,
  and the chat's model picker needs an Anima. The Generate page needs both
  without one.
- `/gestures/new` never restores a stored draft, so Open in creator needs its
  own way in.
- The skill's reference files mix guidance any author needs (the clip format,
  movement, hands, what a check means) with command-line procedure. Only the
  first kind can be shared with the app.
- Included Gestures and Reactions key faces differently: Gestures use the
  whole-face presets and Reactions the brow, eye and mouth parts. The skill's
  guidance covers presets only, so R3.7's one guidance for both kinds is new
  text.
- A name only the chosen Avatar has (an ARKit shape, an MMD morph, an
  author's own blendshape) plays on no Avatar without it. VRM presets and
  VRoid parts play everywhere through the runtime's fallbacks. The review
  frames, drawn on the Included Avatars, cannot show a face keyed with names
  those Avatars lack.
- A survey inferred that the headless check path does not measure the face,
  which the renderer does, so size-aware contacts could differ on a
  big-headed Avatar. It was not tested. D7 keeps checks on the Included
  Avatars, where the skill's results already hold.

### Page trial, 2026-11-26

`pnpm -s generation:trial` ran in headless Chromium on the software renderer
(SwiftShader) and on the machine's GPU (an Apple M5 through Metal), with five
Included Gestures from 2 KB to 56 KB and 1 s to 9.5 s long.

| Subject | Observed |
| --- | --- |
| Loading an Avatar for checks | 9 to 25 ms each in the page (5 MB files, placeholder textures); 30 ms for both in a worker. |
| Checking a clip on both Avatars | 28 ms for a 1 s clip, 82 to 164 ms for clips of 4 to 9.5 s, and 314 to 346 ms for the slowest (8.25 s). The same on both renderers, because checks draw nothing. |
| The main thread | A check on the main thread blocks it for its whole length. In a worker the check took the same time and the page's timer never slipped more than 6 ms. |
| Findings | Identical between the command line, the page and the worker for all five clips, compared as formatted reports. |
| Loading an Avatar for frames | 142 to 234 ms each, with its materials. |
| A sheet pair on a second renderer | 0.9 s (GPU) and 2.6 s (software) the first time, about 25 ms afterwards. |
| A sheet pair through a render target on a renderer the page already has | 1.1 s (GPU) and 2.5 s (software) the first time, then 0.18 s (GPU) and 1.0 s (software). |
| Render-target pixels | Linear as read back: a mean difference of 14.6 in 255 from the second renderer's sheet. Encoded to sRGB after reading, the difference is 0.4. |
| Sheet size | 944 × 2008 px for six rows of four 220 × 330 tiles: about 0.8 MB as PNG and 0.17 to 0.19 MB as JPEG at quality 0.85. |

What this settles for C2:

- The motion checks and the frame rendering both run in the app. A Gesture
  of ordinary length checks on both Included Avatars in well under half a
  second, and a review's frames take about a second the first time.
- Checks run in a worker. On the main thread a check would freeze the page
  for up to a third of a second per draft version.
- Frames are drawn through a render target on the preview's own renderer and
  encoded to sRGB after reading, so no second WebGL context is needed. The
  shared sheet code takes the tile-drawing step as a parameter, which lets
  `animation:render` keep its own renderer and its present output.
- Frames are uploaded as JPEG, about a fifth of the PNG's size.

Left for later phases:

- The pose catalog that the checks import bundles every Included Gesture and
  Reaction clip (`poses/catalog.ts`, an eager glob). A worker gets its own
  copy of what it imports, so Phase 1 measures the built worker's size and
  passes the base pose in if the catalog makes it large.
- A hidden or covered window was not tried: a headless page always counts as
  visible. Neither path waits for an animation frame, so neither should
  depend on visibility; Phase 3's manual check confirms it.
- GPU memory with the Included Avatars loaded beside the previewed Avatar
  was not measured. Phase 1 releases them after each review unless that
  proves too slow.
- Providers scale large images down before a model sees them. Whether a
  sheet of 220 × 330 tiles stays readable is a question for the authoring
  trial, which also tries a squarer sheet.
- One Included Gesture, `meme-dab`, reports two FAIL findings on today's
  checks. A draft that ends with warnings is therefore not unusual.

### Authoring trial, 2026-11-26

`scripts/generation_probe.py` ran in the signed-in task stack's server
container on `gpt-6-luna` through the plan connection, 13 requests in all. Each pass is one fresh
request with the skill's five reference files and the joint list as
instructions (about 16,000 tokens) and the pass's tools. No effort was named
unless the row says so. Clips were checked with `pnpm -s animation check`.
Nothing below identifies the account.

| Pass | Result |
| --- | --- |
| Write "a shy little wave with a small smile" | One request, 20 s, 16,284 input and 1,036 output tokens. A valid clip (3 KB saved) with six beats, a hand shape, a face and muted layers. Every motion check passed on both Avatars. |
| Write "thinking with a hand on the chin, held while the Anima thinks" | One request, 22 s, 16,290 input and 1,162 output tokens. Valid, with a solved head contact. Checks: 3 FAIL (the hand through the head and neck on its way up, the forearm in the torso) and 6 WARN. |
| Write "a hearty laugh" | Two requests: it read an example first (2 s), then submitted (33 s, 18,840 input and 1,801 output tokens). Valid, and every check passed. |
| Repair the thinking clip by rewriting it | One request, 22 s, 17,744 input and 1,152 output tokens. Valid; 4 FAIL and 8 WARN remained. |
| Repair it through `edit_draft` | One request, 8 s, 17,795 input and 356 output tokens: 13 `set` operations by JSON Pointer, all applied. Valid; 4 FAIL and 7 WARN remained. |
| Repair it through `edit_draft`, naming medium and then high effort | One request each, 7 s, 290 and 321 output tokens and no reasoning tokens reported. 3 and 4 FAIL remained: naming an effort changed neither the time nor the result. |
| Three `edit_draft` repair passes in a row, each on the last one's findings | 3 FAIL, then 2, then 2. The hand stopped passing through the head. The forearm still overlapped the torso by about 3 cm against a limit of 1.5 cm. |
| Review frames of the wave with two faults seeded (an angry face, an arm that stays low); two 944 × 2008 sheets | One request, 4 s, 21,827 input and 119 output tokens. It replaced the angry face with a smile and judged the low arm an acceptable small wave. |
| The same review with 330 × 495 tiles (two 1384 × 2008 sheets) | One request, 4 s, 23,943 input tokens. The same edit and the same judgement. |
| Write "a cheeky wink with the tongue poking out, then a small grin" with 111 expression names of an Avatar with ARKit and MMD shapes | One request, 17 s, 17,007 input and 854 output tokens. It keyed `happy`, `relaxed`, `blinkRight` and three `Fcl_*_Fun` parts, then `tongueOut`, `mouthSmileLeft` and `mouthSmileRight` from the list, and no MMD name. |

The expression names came from the runtime's own ARKit and MMD tables with a
few invented author shapes, not from `vrm:inspect` on a private Avatar file.

What it shows:

- The plan route accepts function tools whose arguments are free-form
  objects, inside the namespace, and a whole clip arrives in one tool call.
- A write is usually one request of about 20 seconds. Two of three requests
  passed every check at once.
- `edit_draft` works: the model addressed keys by JSON Pointer correctly, at
  a third of the output and under half the time of a rewrite.
- Repair is partial on a hard pose. One pass did not clear a hand-to-chin
  contact with either tool, and three passes in a row reduced three failures
  to two. Such drafts end with warnings, as R4.3 allows.
- Naming a reasoning effort made no measurable difference on this route: the
  usage reported no reasoning tokens with or without one. The assistant
  therefore names none and leaves the model at its default.
- A pass sends 16,000 to 24,000 tokens. With room for a large clip and its
  findings, a model needs a context of about 64,000 tokens (Phase 4's
  eligibility rule).
- The frame review reads a face on the default sheet. Larger tiles changed
  nothing, so the sheet stays six rows of 220 × 330 tiles.
- Given an Avatar's names, the model follows D18: a portable mood first,
  then the Avatar's own shapes on top. It also stacked a preset with parts of
  the same mood, which the faces guidance must warn against.
- No request reported cached input, although each repeated the same 16,000
  tokens under one cache key. Chat on this route did report cached tokens
  (the ChatGPT plan's record). Phase 2 looks at what differs.

### Connector spike, 2026-12-13

The full record is in Phase 8. What was not expected:

- A conversation in the Claude desktop app cannot reach an HTTP address on
  the same computer. Only a desktop extension's own process can, so that
  client needs a small bridge, and Claude Code needs none.
- On a self-hosted stack a request with no `Origin` to a path outside `/v1`
  passes the browser rule today. A connector's path has to be taken out of
  that rule, not added beside it.
- The MCP specification's current revision (2026-07-28) removed the
  handshake and sessions, while clients in use still open with the
  handshake. The endpoint answers both.
- The shared guidance (about 62 KB) is larger than Claude Code shows of one
  text result, so a tool hands it out in parts.
- The page has never been verified with its window hidden, which is the
  normal case when a person works in another client.
- Current Claude models take a whole review sheet unscaled, which answers
  PT-F7 for them.
- Found in the build: Node's own `fetch` sends `Sec-Fetch-Mode: cors` on
  every request, so "no `Sec-Fetch-*` header" cannot be the test for "not a
  page". `Origin`, `Sec-Fetch-Site` and `Sec-Fetch-Dest` can.

### Connector build, 2026-12-13 and 2026-12-14

The full record is in Phase 8. What was not expected:

- A Generate page that has never been on screen cannot draw review
  frames. The preview's canvas is set up only when the page is first shown,
  and the sheet renderer borrows that canvas's renderer. Once shown, the
  page checks and draws while minimised, hidden or behind other windows, in
  a browser and in the desktop app.
- The guard against bearer credentials in browser code refuses a page that
  composes an `Authorization` header even as text to show. The backend
  builds a new connection's setup lines.
- A draft's status is a way out for what its report holds back. A status
  told as stored said whether the chosen Avatar lacks a keyed expression
  name, which the report itself already left out for a client.
- A draft stored before its project can be deleted by an ordinary read of
  its conversation, because that read tidies drafts a stopped run left and
  a connector conversation never has a run.
- Frontend commands that run at once in one worktree fail each other:
  each rebuilds `packages/*/dist`. A gate runs them one at a time.

## Decision Log

- 2026-11-24, owner: the spec is accepted as written, including P1 and P3 to
  P12. Users are people running Animama locally; the hosted composition is
  out of scope.
- 2026-11-03, owner (standing instruction, recorded during #823): phases run
  the checks their changes affect, not the full pre-push suite. The full
  suite runs on a final candidate after the owner agrees to the run (G3).
- 2026-11-26, owner (task instruction): continue from the agreed spec; revise
  it only for delivered facts; extend the existing creator interface and
  components without redesigning them; make no Animama Cloud change; effect
  art stays a later slice on an image model reached with an API key; stop for
  review of this plan before implementing.
- 2026-11-26, agent: the spec was revised for delivered facts only. C1 is
  resolved; R4.4, R8.2 and R8.3 name the delivered image input; R2.4 and R6.3
  name the delivered plan failures and plan notice. No agreed decision
  changed.
- 2026-11-26, owner: this plan is approved at G0, including D1 to D17.
  Phases 0 to 3 are authorized.
- 2026-11-26, owner: Gesture and Reaction generation share one facial
  expression guidance, which keys named blendshapes (VRoid presets, MMD
  morphs with their Japanese labels, ARKit shapes and custom-authored
  blendshapes) according to what is available. Recorded in #942 as R3.7 with
  an acceptance line. The spec's privacy constraint now says that only the
  names of the chosen Avatar's expressions and blendshapes are sent.
- 2026-11-26, agent proposals, approved by the owner at G0. D7 and D15
  answer questions the spec left to the plan. D14 departs from the default of
  one pull request per plan. The rest are implementation choices inside the
  agreed behavior.
  - **D1. The backend owns the conversation, the instructions and the tools;
    the page runs the checks and renders the frames.** The check code and
    WebGL are in the page, and the credentials and the plan session are in
    the backend. A page-driven loop would need a route that takes a prompt
    from its caller (T3).
  - **D2. A run is a few bounded passes, each a fresh request built from
    stored state.** One write pass, at most three repair passes and one frame
    review for a draft version. The alternative, one long tool transcript,
    resends every earlier clip version on every round and ties a
    conversation to one provider's message format.
  - **D3. One tool loop on the model-client contract, for every provider.**
    It streams, carries images and already has the ChatGPT plan, Responses,
    Chat Completions and Anthropic clients. The Agents SDK client that the
    Memory Manager uses on the plan route does not stream and would need a
    second loop for Anthropic.
  - **D4. The model writes through a small fixed tool set**: `write_clip`,
    `edit_clip` (set or remove values by JSON path), `set_details` (name, AI
    description, Selector ID, and for a Reaction its emotion and intensity),
    `ask_questions` and `read_example` (one of the Included Gestures the
    guidance names). Edits keep repairs small. Phase 0 tries the edit tool
    on a live model before Phase 2 builds on it.
  - **D5. A draft is stored as an `animamaActionProject/1.0` project.** Save
    and Open in creator then reuse the creator's own import and save code,
    and a draft carries its dependencies when Phase 6 adds effects.
  - **D6. Three tables**: `generation_conversations`, `generation_messages`
    and `generation_drafts`, owned by `owner_user_id`. A draft keeps its
    current project and the one before its last revision, which is what P5
    restores.
  - **D7. Motion checks run on the two Included Avatars only.** The
    person's own Avatar is for the preview. This answers C2's last question.
    The checks' thresholds are calibrated on those two rigs, and an unusual
    rig would add findings the assistant cannot fix by changing the clip.
    The owner may choose otherwise.
  - **D8. Review frames are temporary.** One sheet per Included Avatar, rows
    at the clip's beats (at most six), four views a row. They are held in
    memory for the review request and never stored as user files, so they do
    not appear in the Library.
  - **D9. The assistant's model is a preference key, not a model role.**
    `generation.model_provider_id` in the owner's preferences, sent with each
    run and checked there. A fifth role would enter the shared roles
    contract, which the hosted composition also serves. With no usable
    choice the assistant shows setup; it never falls back to another model.
  - **D10. A run stops when the page closes its request, as chat does.** No
    stop route. One run at a time per conversation, guarded in the server
    process. A run does not continue after the app closes, and nothing
    restarts one, so every plan request is the person's own.
  - **D11. Shared authoring guidance lives in the backend package**
    (`resources/authoring/`), and the skill reads it from there. The skill
    keeps its command-line procedure. The joint table the skill prints with
    `animation joints` becomes a generated file with a drift check. Skills
    are optional tools, so product source cannot depend on a skill folder.
  - **D12. Names.** Capability `content_generation`; routes under
    `/v1/generation`; the page at `/generate`; interface text in a `generate`
    catalog.
  - **D13. A deterministic author under `ANIMAMA_LLM_SKIP`.** It returns a
    packaged example clip and makes a fixed change on a revision, so journeys
    run without a provider.
  - **D14. Four pull requests from this plan**, each with its own
    integration review and full pre-push run: Phases 0 to 3, Phases 4 and 5,
    Phases 6 and 7, then Phases 8 and 9. Each is usable alone. The first
    three use `Refs #942` and the last closes it. The default is one pull
    request for the whole plan; four keep reviews readable and limit
    contract-version collisions with other work.
  - **D15. Acceptance requests and model.** Three requests: "a shy little
    wave with a small smile"; "thinking with a hand on the chin, held while
    the Anima thinks"; "a hearty laugh". They cover a one-shot arm action, a
    held loop with a solved head contact, and whole-body pulses. The model is
    `gpt-6-luna` on the ChatGPT plan connection at its default reasoning
    level, or another listed model the owner names.
  - **D16. Between runs the model sees text turns and the selected draft.**
    Earlier clip versions and tool exchanges are not replayed. This lets the
    person change model in the middle of a conversation.
  - **D17. Failed checks are repaired; warnings are shown.** A repair pass
    runs only for validation problems and FAIL findings, as the skill fixes
    every FAIL. WARN findings are given to the model in that pass and listed
    on the draft.

- 2026-11-26, agent, from the page trial (Phase 0 step 3). Each applies a
  rule the approved plan already set, and none changes agreed behavior.
  - **Checks run in a Web Worker**, which keeps the page responsive (the
    spec's responsiveness constraint).
  - **Frames use a render target on the preview's renderer**, encoded to sRGB
    after reading, and go to the backend as JPEG. This keeps one WebGL
    context, as the preview's one-canvas rule intends.
  - **D7 stands.** Nothing measured argues for checking the person's own
    Avatar: cost is not the obstacle, and the reasons in D7 are unchanged.
- 2026-11-26, agent, from the authoring trial (Phase 0 step 3). Each refines
  an approved decision inside its intent.
  - **D4's tool set, as tried.** `submit_draft` (the whole clip with its
    name, AI description and Selector ID, so a write is one request),
    `edit_draft` (set and remove by JSON Pointer), `accept_draft` in the
    review pass, `read_example`, and `ask_questions`. A valid submission or
    edit ends its pass.
  - **D8's sheet stays** six rows of four 220 × 330 tiles for each Included
    Avatar.
  - **No reasoning effort is named.** The run uses the model's default.
  - **Phase 1 starts on the page trial's answers.** The authoring trial's
    results bear on Phase 2 and on the faces guidance only.
- 2026-11-26, agent: Phase 2's capability, tables and storage service are
  built in a helper worktree (`in-app-generation-p2a`, a local branch cut
  from `8d8cfde6d`) while Phase 1 is reviewed, and are brought onto the task
  branch after Phase 1's commit. They need nothing Phase 1 changes.
- 2026-11-26, agent, to meet R3.7. Implementation choices; the guidance text
  itself is reviewed at G7.
  - **D18. One faces guidance for both kinds.** A shared file describes the
    name families (VRM presets, VRoid parts, MMD morphs, ARKit shapes and an
    author's own blendshapes), how the runtime plays each across Avatars,
    faces by brow, eye and mouth, and blinks and mouth shapes under lip-sync.
    Its rule for choosing: build the mood from presets and VRoid parts, which
    the runtime plays through the Avatar's own VRoid, MMD or ARKit shapes,
    then add the Avatar's other named shapes for what those cannot express.
    The Gesture and Reaction guidance both include it; Reactions add their
    own rules (emotion and intensity, a mostly closed mouth). The alternative,
    keying an Avatar's own names for the whole face, would leave the item
    blank on every other Avatar.
  - **D19. The page sends the chosen Avatar's expression names with each
    run**, grouped by family, names only, capped at 400 names of at most 64
    characters. The backend puts them in the request as data (T10).
  - **D20. A draft warns about names that will not show.** The page compares
    a draft's keyed names with the chosen Avatar and lists the missing ones
    as warnings, which the repair pass also receives. A name the Avatar has
    but most Avatars lack is noted as playing on such Avatars only. The frame
    review is told which keyed names the Included Avatars cannot show.

- 2026-11-26, agent, while building Phase 2. Each is within the approved
  outcome, and the owner may reverse any of them:
  - **Any eligible model may run.** The backend accepts an active chat
    model with tool support on any connection, and Phase 3's model control
    lists them with plan models first. A journey's stack has no plan
    session, so a plan-only list could not be exercised there. Phase 4 keeps
    usage and cost. **The owner has not yet decided this** (INT-F2 under
    Integration reviews): it brings key-based connections into the first
    pull request ahead of Phase 4's own work for them.
  - **A draft changes only when a pass leaves a valid project.** A new
    draft's row is created then, and a revision keeps its restore point and
    stores the new project in one step.
  - **Nothing stays in a run's step.** A run settles its draft however it
    ends; a report sent with no run in flight settles its draft; reading a
    conversation settles what a killed run left.
  - **Avatar-only expression names are a note** (D20's wording): a draft
    whose only remark is such names ends `ready`.
  - **Questions stay outstanding** across a run that failed or was stopped
    before it stored a draft, so a retry sends the same answers.
  - **The package-set `compare` runs once on each pull request's
    candidate**, through a heavy slot, not per phase: it builds both package
    sets from commits, and the pre-push suite does not include it.

- 2026-11-27, owner: **the assistant's reasoning effort can be chosen**
  (R2.5, the spec's decision 13), in Phase 4. This replaces the earlier
  entry that the assistant names no level.
- 2026-11-27, owner: **three pull requests, not four** (changes D14). Phases
  0 to 3 are the first (#956); Phases 4 to 7 are one pull request; Phases 8
  and 9 are the last, which closes #942. The connector's spike and re-plan
  (G6) then hold up nothing else.
- 2026-11-27, agent: **scope limits of Phases 5 to 7 are the agent's
  choices, not the owner's decisions**, and wait for him at G9. Effects are
  placed on Gesture drafts on the Generate page only: not on Reaction
  drafts (their guidance has no rules for effects) and not from a creator's
  panel (which keeps the item's own events off the request). References,
  style presets, starters and inspirations are on the Generate page only.
  The Generate control is absent from the narrow layout and from VRMA
  items. A starting point is for a new Gesture only.
- 2026-12-13, owner (task instruction): Phase 8 starts in a session and a
  branch of its own, on top of the Phases 4 to 7 candidate. Authorized: the
  spike (C4) and the candidate design, then a stop for G6. No connector
  code, admission rule, pairing interface or ADR change before he approves
  the design. Phase 9 is not authorized.
- 2026-12-13, agent: **D21 to D32 are proposals that wait for G6**, and
  none is decided. They are written out in Phase 8 under "Candidate
  design": the endpoint (D21), its admission (D22), pairing (D23), the
  tools (D24), a client's conversations (D25), the page's part (D26),
  frames (D27), what goes to the client (D28), the two set-ups (D29), the
  limits (D30), loopback installations only (D31) and the ADR (D32). The
  spike confirmed the outline's own points and replaced none.
- 2026-12-13, owner: **G6 passed. The connector's design is approved as
  proposed**, D21 to D32 and all ten items put to him, and Phase 8's build
  is authorized. Where an item offered a choice the proposal stands: the
  endpoint is written by hand in the backend (D21), and this phase delivers
  both set-ups, the address with a header and the desktop extension (D29).
  The live trials of item 8 are agreed, each within a number of requests he
  sets before it runs.
- 2026-12-13, agent, during the build: **D22's third item is narrowed.**
  As approved it refused a
  request with any `Sec-Fetch-*` header. A probe in the build showed that
  Node's own `fetch` (Node 24) adds `Sec-Fetch-Mode: cors` to a plain
  `POST`, with no `Origin`, `Sec-Fetch-Site` or `Sec-Fetch-Dest`. The rule
  as worded would have refused every client built on Node's `fetch`, which
  defeats what it was approved for. It now refuses `Origin`,
  `Sec-Fetch-Site` and `Sec-Fetch-Dest`: the headers a browser attaches to
  a page's request and a page cannot remove, and the same three the
  desktop's private controls already refuse. A page is kept out as before,
  since it always sends `Origin` with a `POST`.
- 2026-12-13, owner: **the narrowed third item of D22 is confirmed**:
  refuse `Origin`, `Sec-Fetch-Site` and `Sec-Fetch-Dest`, and allow
  `Sec-Fetch-Mode`.
- 2026-12-13, owner: **go-ahead for the hidden-window check in the desktop
  app**, which drives a real window of the app on his computer.
- 2026-12-13 and 2026-12-14, agent, during the build: the choices listed in
  Phase 8's build record, each for the owner to overturn. Two came from the
  review: **a client is told a draft's status without the comparison with
  the chosen Avatar**, which applies D28 to the status as well as to the
  report, and **a new draft is stored with its first version in one
  transaction** that holds the connection's row.
- 2026-12-14, open for the owner, with nothing changed for any of them:
  the connection code's form (a string that is not a URL, or as built);
  what a refused Selector ID tells a client; and whether a Generate page
  that has never been on screen should draw frames.

## Phased implementation

Each phase starts from the previous phase's commit and writes its tests
first. Phase 1 needs Phase 0's answers. Phase 2 needs Phases 0 and 1. Phase 3
needs Phase 2. Phases 4 to 8 each need Phase 3, and run in the order given.
A finding that would change agreed behavior goes to the owner before the
phase it affects.

Module and route names are proposals; the implementing agent may adjust them
within the repository's layering. Each phase updates the documentation its
change makes incomplete, adds `licenses/source-review.json` entries for its
new files and runs `python3 scripts/public-release/check_source.py`. No phase
runs the full pre-push suite (Decision Log, 2026-11-03).

### Workspace setup

After G0, in worktree `in-app-generation`:

1. Merge `origin/main` if it moved. Prepare dependencies as the
   [workspace guide](../../backend/operations/development.md#preparing-a-task-workspace)
   describes; run `git lfs pull` before backend content tests.
2. Record G0 in this plan, link the plan at its reviewed revision in #942's
   ExecPlan section, and move the issue to `triage:ready-for-agent`.
3. Commit this plan, then push the branch.

### Phase 0: Feasibility trial

Review tier: standard. It adds developer tooling that sends model requests,
and no product code.

Requirements: check C2; evidence for C5; settles D4, D7 and D8.

Gate: G1 before any plan request.

Steps:

1. Page trial, no provider. Add a browser test beside the existing
   `src/frontend/web/scripts/*.browser.test.mjs` files that imports
   `checkMotion` and `loadHeadlessVrm` into a page and measures, for four
   Included clips of different sizes on both Included Avatars: the time to
   load each VRM, the time to check on the main thread and in a worker, and
   the longest main-thread block. It then renders one contact sheet two ways,
   through a second renderer and through a render target on an existing
   renderer, and records the time, pixel size and bytes of each. Run it on
   the machine's GPU and on the software renderer.
2. Authoring trial, live model. Add `scripts/generation_probe.py`, which runs
   in a signed-in task stack's server container and builds its model client
   from the app's own composition, so it holds no token code. It sends
   authoring requests built
   from the skill's guidance and the D4 tools for the three D15 requests,
   then a repair request with real check findings, once as a whole rewrite
   and once through `edit_clip`, and one frame-review request on a clip with
   a seeded visible fault. One request carries the expression names of an
   Avatar with ARKit and standard MMD shapes, taken with `vrm:inspect`, to
   see how the model uses them (D18, D19). It prints token use, time, and
   whether each clip validates. Check the clips with
   `pnpm -s animation check`.
3. Record the findings under Surprises & Discoveries, without account
   details. Decide: worker or main thread for checks; which frame renderer;
   the sheet layout the model can read; whether `edit_clip` stays; the
   context a model needs (for Phase 4's eligibility rule).

Checks: the browser test; `uv run ruff check scripts/generation_probe.py`;
the source check.

Completion: C2 is answered with numbers, and D4, D7 and D8 are confirmed or
revised. If the evidence argues against D7, the owner decides before Phase 1.

Bound: at most 15 plan requests (G1).

Recovery: the probe writes clips to a scratch directory and no database row.
It is a second process over the stack's session file: if it renews the token,
the running server's copy goes stale, so restart the server after a probe
session or sign in again.

As built (2026-11-26, from `c2f9fa3b5`):

- Page trial: `src/frontend/web/scripts/generation-trial.mjs`
  (`pnpm -s generation:trial`), its page and worker under
  `scripts/generation-trial/`, and `generation-trial.browser.test.mjs`. The
  test asserts that the command line, a page and a worker report the same
  findings for a clean clip and for one with a seeded fault, and that
  render-target sheets match a second renderer's once encoded to sRGB.
- Probe: `scripts/generation_probe.py` with `tests/test_generation_probe.py`.
  It composes the delivered session and plan client and holds no token code.
  A pass offers a tool set narrower than D4 named: `submit_draft` carries the
  whole clip with its name, AI description and Selector ID, so a write is one
  request; `edit_draft` takes `set` and `remove` operations by JSON Pointer;
  `accept_draft` exists only in the review pass; `read_example` returns one
  of three Included Gestures. `ask_questions` was not tried: it needs no
  model capability the others lack. Phase 2 builds on this set.
- The request bound counts HTTP requests to the plan's route, at most 15
  across invocations in one shared count file.
- The probe and its tests stay as developer tooling, for trying the guidance
  on another model. Phase 1 turns the page trial's test into the lasting
  parity test.

Check record, from the worktree root unless noted, on working tree
`a5c2706e55deb183b0472b3fa770e0c48b7f4426`:

| Check | Result |
| --- | --- |
| `uv run --no-sync pytest -q tests/test_generation_probe.py -p no:cacheprovider` | 64 passed |
| `uv run --no-sync ruff check` and `ruff format --check` on the probe and its tests | Clean |
| `uv run --no-sync mypy scripts/generation_probe.py tests/test_generation_probe.py` | No issues in 2 files |
| `python3 scripts/public-release/check_source.py` | Every tracked file covered once |
| `node --test --test-concurrency=1 scripts/generation-trial.browser.test.mjs` (from `src/frontend/web`) | 3 passed |
| `pnpm exec eslint` on the trial scripts and `pnpm exec tsc -p tsconfig.scripts.json --noEmit` (from `src/frontend/web`) | Clean |
| `pnpm -s generation:trial --gl swiftshader` and `--gl gpu` | Exit 0; results under "Page trial" |
| The probe's `list` inside the task stack's server container | Exit 0 |

Not run: the full pre-push suite and the wider backend and frontend suites.

Live trial (G1): the account holder signed in on the task stack on
2026-11-26. The probe's passes are under "Authoring trial". The first nine
were sent before repair round 1, when a call's retries were not counted; all
nine succeeded on their first answer, so no retry is expected to have gone
out.

#### Code Review #1 Findings

Independent review, standard tier, of working tree
`62eb3ee84dcaad0807a8ddd4af0fc59841fd5faa` against baseline `c2f9fa3b5`. The
reviewer reused the recorded checks and reran the trial's browser test (2
passed). Result: blocked by F1.

| ID | Kind | Finding |
| --- | --- | --- |
| P0-R1-F1 | Required | The request bound counted calls to the model client, but one call could send up to four requests: the client resends once after a refused token and twice on a temporary failure. Measured with a mock transport. |
| P0-R1-F2 | Optional | With Git present the out-directory guard accepted an untracked, un-ignored folder inside the repository, which `git add -A` would stage. |
| P0-R1-F3 | Optional | The trial named sheet files after a clip's `id` unsanitised, so an `id` with path separators wrote outside `--out`. |
| P0-R1-F4 | Optional | Odd tool arguments (a list as `op`, a 4,300-digit index) raised uncaught errors after the request was counted, losing the pass's record. |
| P0-R1-F5 | Optional | Fifteen was a default, not a ceiling: `--max-requests` took any value and another `--out` started a new count. |
| P0-R1-F6 | Optional | The docstring said tool arguments reach only `--out`, but printed problems can quote short names the model wrote. |
| P0-R1-F7 | Optional | The plan did not record that the probe's tool set differs from D4, that a token renewal rewrites the session file, or what happens to the tooling afterwards. |

#### Code Review #1 Revisions

Every finding was verified and accepted. Each code fix has a test that fails
without it.

| ID | Fix |
| --- | --- |
| P0-R1-F1 | Every request carries call limits, so the client does not retry, and a session wrapper counts a resend after a refused token before it is sent and stops it when the count is used up. Four tests drive the real plan client over a mock transport. |
| P0-R1-F2 | The guard no longer asks Git: inside the repository only a folder under `.animama-drafts/` is accepted. |
| P0-R1-F3 | Sheet files are named through `sheetFileStem`, which keeps plain characters only. |
| P0-R1-F4 | `op` and `path` must be strings, a long index is a pointer error, and any unexpected failure in a tool becomes a refused call with fixed text. |
| P0-R1-F5 | `--max-requests` is 0 to 15 and the count file is shared by every out directory. |
| P0-R1-F6 | Docstring corrected. |
| P0-R1-F7 | Recorded above ("As built") and under Recovery. |

Also added in this round: an optional `--effort` on the model passes, and a
refused request's sanitised reason saved with the pass's details.

#### Code Review #2 Findings

Targeted recheck of working tree `a5c2706e55deb183b0472b3fa770e0c48b7f4426`.
The reviewer reused the recorded checks and measured the request bound
through the real plan client over a mock transport: requests sent never
exceeded requests counted in 15 named cases and 400 random passes. Result:
pass. F1 to F6 are resolved; F7 is a record edit outside the reviewer's
scope.

| ID | Kind | Finding |
| --- | --- | --- |
| P0-R2-F1 | Optional | Without the Git query, the out-directory rule knows only its own checkout, so a tracked folder in another checkout is accepted. |

#### Code Review #2 Revisions

P0-R2-F1 is not acted on. It needs an unusual path on the host, and inside
the server container, where the probe is meant to run, `/app` is the only
checkout. The repair budget for this phase has one round left unused.

Phase commit: this commit (`test(generate)[p0]`).

### Phase 1: Checks, validation, frames and guidance in app source

Review tier: high risk. Planned as standard, for moving shared authoring
code under `lib/avatar/**` without changing behavior. Packaging the guidance
also changed the image build, the hosted-validation routing table and the
desktop runtime's resource audit, which are high-risk triggers.

Requirements: R3.7, R4.1, R4.2 and R4.4 (the page's part); the constraints
"One source of truth" and "Responsiveness".

Steps, tests first:

1. Move `compactClipFile` and the anatomical-limit check out of `cli.ts` into
   a browser-safe `motion-authoring/validateClip.ts` that returns its issues
   as a list of path and message. `cli.ts` calls it, and `animation validate`
   prints what it printed before.
2. Add `motion-authoring/draftChecks.ts`: it loads the two Included Avatars
   once per session with `loadHeadlessVrm`, runs `checkMotion`, and returns a
   plain report (validation issues, findings with category, severity, Avatar,
   time range and message). It runs where Phase 0 decided.
3. Move the sheet renderer from `scripts/animation-render/render.ts` into
   `motion-authoring/reviewSheet.ts`. The script page imports it, and
   `animation:render` writes the same sheets. The app entry point renders one
   sheet per Included Avatar and accepts no other Avatar (T4).
4. Guidance (D11). Move what any author needs from the skill's references
   into `src/backend/animama/resources/authoring/`: the clip format,
   motion principles, human movement, hands and face, the check categories
   with their fixes, and the interview topics. The skill's files keep their
   commands and link to the moved text. Generate the joint table from the
   frontend's anatomy definitions into a tracked file, copy it into the
   package through `src/backend/packaging/shared_catalogs.py`, and extend
   that script's drift check. Confirm the wheel and the frozen desktop
   runtime contain the new files.
5. Faces (R3.7). Write the shared faces guidance (D18) from the runtime
   guides and the Included Gestures and Reactions, and have the Gesture
   guidance include it in place of the skill's presets-only section. Add
   `motion-authoring/expressionInventory.ts`: it groups an Avatar's available
   expressions by family with the runtime's own tables (`arkit.ts`,
   `mmdFaceExpressions.ts`, `vroidMoodParts.ts`), applies D19's caps, and
   lists a clip's keyed names that an Avatar lacks (D20).
6. Parity. A test runs the same clips, one with a seeded fault, through the
   command-line path and the page path and compares the findings.

Checks: the touched Vitest files; `pnpm check`; `pnpm web:lint`;
`pnpm web:test:browser` for the renderer; `pnpm -s animation validate`,
`check` and `animation:render` on an Included clip, compared with their
output before the move; `uv run --no-sync python
src/backend/packaging/shared_catalogs.py`; `uv run pytest -q
tests/test_pose_clip_v2.py`; the source check.

Completion: the app can validate, check and render a clip with the code the
skill uses, and the parity test passes.

Gates: the owner reads the faces guidance before it ships (G7). A real skill
run follows the guidance move; G4's comparison runs the skill on the D15
requests, which serves as that run.

Recovery: the phase moves code and text. Reverting its commit restores the
script-only versions.

As built (2026-11-26, from `8d8cfde6d`):

- `motion-authoring/validateClip.ts` holds the validate step (structure,
  anatomical limits, saved size) with its issues as a list; `cli.ts` calls
  it. A clip that only exceeds anatomical limits still loads, so its motion
  checks run, as `animation check` does.
- `motion-authoring/draftChecks.ts` runs validation and the motion checks.
  `workers/draft-checks-worker.ts` and `draftChecksClient.ts` run it off the
  main thread on the two Included Avatars, loaded once per client.
- `motion-authoring/reviewSheet.ts` holds the sheet drawing with the
  tile-drawing step as a parameter. The script page keeps its own renderer;
  the app entry draws through a render target on a renderer the caller
  passes, encodes to sRGB and returns one JPEG for each Included Avatar. It
  has no Avatar parameter.
- `motion-authoring/expressionInventory.ts` groups an Avatar's expression
  names by family under D19's caps and lists the names a clip keys that an
  Avatar would not show.
- The page trial became the parity test: the command line, the page and the
  worker agree on a clean clip, a clip with a seeded fault and a clip that
  does not load.
- Guidance: nine files under `src/backend/animama/resources/authoring/`
  (`gesture`, `interview`, `motion-principles`, `clip-format`,
  `human-movement`, `hands`, `faces`, `checks` and the generated `joints`),
  read through `resources/authoring_guidance.py`. The skill keeps its
  command-line procedure and links to them. `faces.md` is new text for the
  owner (G7). The joint table is generated by `pnpm -s authoring:joints`,
  checked by a Vitest test, and copied into the package by
  `shared_catalogs.py`. The probe reads the packaged guidance.

Measured:

- `animation validate`, `check`, `joints`, `base` and `help` print the same
  text as before on ten captured commands, and `animation:render` writes
  byte-identical sheets for three captured cases.
- The built worker chunk is 2.63 MB (0.43 MB compressed). About 1.9 MB of it
  is the Included clips the pose catalog bundles. Splitting the static poses
  out of `poses/catalog.ts` would bring it near 0.7 MB.
- A review (both Avatars, six rows) takes about 1.0 s on the GPU and 5.5 s on
  the software renderer each time, because the Avatars are loaded and
  released for each review. A check takes 31 to 486 ms in the worker.

Left as is, by the coordinator:

- The worker's size. The chunk loads only when the page first checks a
  draft, from the same machine, and the split would restructure the pose
  catalog, a module every creator and preview imports. It can be done later
  without changing this phase's interfaces.
- Loading the Included Avatars for each review. One second on a GPU is small
  beside a model pass, and it keeps their textures out of GPU memory between
  reviews.

For later phases:

- A check's time grows with a clip's length and the format allows an hour.
  Phase 2 limits a draft's clip to 60 seconds.
- D20's note that a name plays only on Avatars that have it needs one more
  small function, which Phase 3 adds where it shows the note.
- The page must dispose of the checks client when it unmounts and when the
  session is replaced.
- The skill's rule on finger joints names a thumb metacarpal and finger
  twist, which the joint list does not offer for authoring. The text moved
  unchanged; the owner may want it corrected at G7.

Not verified: the app's own preview renderer and a hidden window (Phase 3),
GPU memory with the Included Avatars loaded, a Docker image build with the
new `COPY`, and a frozen desktop build (G8).

Check record, on working tree `c48d5716131a1e6444364c33e5b0628c50fc9d95`
(the backend and policy checks ran on `44f4f997…`; the files they cover did
not change afterwards except the three Python files rerun below):

| Check | Result |
| --- | --- |
| `pnpm web:test` (from `src/frontend`; the whole web unit suite) | 684 files and 6,582 tests passed |
| `pnpm exec tsc -b`; `pnpm exec eslint` and `prettier --check` on the touched files (from `src/frontend/web`) | Clean |
| `node --test --test-concurrency=1 scripts/generation-trial.browser.test.mjs scripts/animation-render.browser.test.mjs` | 5 passed |
| `node scripts/authoring-joints.mjs` | Current |
| `animation:render wave-hello --times 0,0.5,1`, this tree against the base | Byte-identical (865,400 bytes) |
| `uv run --no-sync pytest -q -p no:cacheprovider tests/test_authoring_guidance.py tests/test_generation_probe.py tests/test_desktop_runtime_packaging.py tests/test_shared_backend_boundary.py` | 94 passed; the first two rerun after repairs, 72 passed |
| `uv run --no-sync pytest -q -p no:cacheprovider tests/test_accountless_repository_boundaries.py` | 8 passed |
| `ruff check`, `ruff format --check` and `mypy` on the changed Python | Clean |
| `python src/backend/packaging/shared_catalogs.py`; `python scripts/repository-boundary/check-python-imports.py` | Exit 0; no forbidden edge |
| `python -m unittest test_validation_policy` (from `scripts/ci`) | 34 OK |
| `python3 scripts/public-release/check_source.py` | Every tracked file covered once |

The checks reviewer also ran: a wheel build that holds the nine guidance
files and the loader; 39 `animation` command lines and five
`animation:render` cases, identical between this tree and the base;
`pnpm web:lint`, `poses:check` and `i18n:check`; `tests/test_pose_clip_v2.py`
(398 passed); and the packed-artifact backend consumer against a fresh wheel.

Not run: the full pre-push suite, `pnpm web:test:browser` beyond the two
files above, a Docker image build and a frozen desktop build.

Also in this commit: `tests/test_accountless_repository_boundaries.py` lists
the probe's test file among those that assert an outbound token. Phase 0's
commit failed that test, which its targeted checks did not run.

#### Code Review #1 Findings

Independent review at the high-risk tier of working tree
`44f4f997272b8d2167fd148b35e6017b1df936da` against `8d8cfde6d`: one analysis
reviewer and one checks reviewer, who reran every check. Fifteen of sixteen
checks matched the record; the sixteenth, a wider Vitest run, failed on F1.
Result: blocked by F1 to F4.

| ID | Kind | Finding |
| --- | --- | --- |
| P1-R1-F1 | Required | A source-text guard in `poses/anatomy/restNormalization.test.ts` still looked for the Avatar load step in `animation-render/render.ts`, which moved to `reviewSheet.ts`. The web unit suite failed. |
| P1-R1-F2 | Required | The sheet released each Avatar with `VRMUtils.deepDispose` only, leaving about 213 MB of decoded textures per review to garbage collection. The app's `releaseModelScene` exists to close them. |
| P1-R1-F3 | Required | The inventory grouped every `Fcl_*` name as a VRoid part, but only the 20 mood parts play on every Avatar. The Included Avatars carry 37 other `Fcl_*` shapes that would have been presented as portable. |
| P1-R1-F4 | Required | The name filter let Unicode line and paragraph separators through. |
| P1-R1-F5 | Optional | "Cannot draw another Avatar" holds by the entry's shape only: it draws whatever file the caller returns for an Included id. |
| P1-R1-F6 | Optional | `clip-format.md` still named a repository path for effect definitions. |
| P1-R1-F7 | Optional | The finger-joint rule names joints the list does not offer (already noted for G7). |
| P1-R1-F8 | Optional | No test asserts resource release, renderer state after a failed tile, or the worker's message-error path. |
| P1-R1-F9 | Optional | For a Reaction a whole-face preset adds to the resting face, so the Reaction guidance must say to prefer parts. |

#### Code Review #1 Revisions

Each finding was verified against the code.

| ID | Disposition |
| --- | --- |
| P1-R1-F1 | Fixed: the guard reads `reviewSheet.ts` and asserts that the script draws through `drawReviewSheet`. |
| P1-R1-F2 | Fixed: the sheet releases each Avatar with `releaseModelScene`, also when preparing a parsed file fails. |
| P1-R1-F3 | Fixed: only mood parts (`isVroidMoodPart`) are VRoid parts; a model's other `Fcl_*` shapes are its own. Test updated. |
| P1-R1-F4 | Fixed in the page's filter and the probe's, with tests. Phase 2's filter takes the same rule. |
| P1-R1-F5 | Docstring corrected. Phase 3 wires the caller and tests that it passes the Included Avatars' bytes. |
| P1-R1-F6 | Fixed, and the guidance test now refuses `content/included` and `content/local`. |
| P1-R1-F7 | Not acted on: the owner's text, moved unchanged, for G7. |
| P1-R1-F8 | Not acted on here: Phase 3 exercises the entry on the app's renderer. |
| P1-R1-F9 | Recorded for Phase 5. |

#### Code Review #2 Findings

Targeted recheck of working tree `c48d5716131a1e6444364c33e5b0628c50fc9d95`
at the high-risk tier. The reviewer reran the three touched Vitest files (30
passed), the two Python test files (72 passed) and both browser tests (5
passed), and probed both name filters. Result: pass. F1 to F6 are resolved,
with no regression and no new finding.

#### Code Review #2 Revisions

None needed. One repair round of the two allowed was used.

Phase commit: this commit (`feat(generate)[p1]`).

### Phase 2: The assistant's backend

Review tier: high risk (schema, the API contract, a new capability, and the
privacy boundary in T4, T5 and T10).

Requirements: R1.5, R2.1, R2.2, R2.4, R3.1 to R3.4, R3.7, R4.1, R4.3, R4.4,
R6.1, R6.2, R6.4 and R6.5 (the backend's part); the constraints on local
compositions, untrusted output, privacy, cost bounds, schema and API, and
language. Threats T1 to T8 and T10.

Steps, tests first in `tests/test_generation_*.py`:

1. Capability. Add `content_generation` to the capability contract (true in
   the local composition, false in `contracts/runtime-capabilities/
   hosted.json`), a row in `contracts/hosted-web.md`, the name in the
   inventory test's permission list, and the hosted page's refusal with its
   test.
2. Schema. Add revision `0003_content_generation.py` with the ORM models
   (D6). A conversation has an owner, a title, a scope (the page, or a
   creator item), a style preset and timestamps. A message has a role, text
   and a `data` object (questions, answers, token use). A draft has its
   conversation, intent, position, status, version, project, previous
   project, check report, repair count, failure reason and saved item id.
   Check the revision's CHECK constraints by hand against the ORM.
3. Layers. Domain types, a repository port and its SQLAlchemy adapter, and an
   application package `app/generation/` holding the service (conversations,
   drafts, restore, discard), the prompt builder (the packaged guidance with
   the shared faces guidance for both intents, the joint table, the chosen
   Avatar's expression names from the run request under D19's caps, and the
   reply-language rule), the tools and the run pipeline.
4. Tool rounds. Move the provider-neutral helpers that build a tool exchange
   and advance the continuation out of `app/chat/direct_turn/model_stream.py`
   into a shared module under `app/model_clients/`, with the chat turn using
   them from there. Existing chat tests cover the move.
5. Tools (D4). Each takes typed arguments and returns text. `write_clip` and
   `edit_clip` parse the result as JSON, cap it at 2 MiB, require
   `animaPoseClip/2.0` and run `validate_clip_v2_timeline`; a refusal lists
   each problem by path. `set_details` checks the Selector ID's pattern and
   that no existing Gesture uses it. `ask_questions` takes up to four
   questions with options, ends the pass and may be called once for a
   request (P4). `read_example` returns a named portable Included
   Gesture. At most eight tool rounds a pass.
6. Pipeline (D2, D17). Write pass, then wait for the page's check report for
   that version (at most 120 s; without one the draft ends with a "checks did
   not run" warning). Repair passes while FAIL findings remain, at most
   three. Frame review once when the model accepts images and the page sent
   sheets. Statuses: writing, checking, repairing, reviewing, ready, warnings
   and failed. A stopped run keeps finished drafts and the last version of an
   unfinished draft that validated.
7. Routes, in a router only the local composition mounts, each
   `_excluded("content_generation", …)` in the inventory:

   ```text
   GET    /v1/generation/conversations
   POST   /v1/generation/conversations
   GET    /v1/generation/conversations/{conversation_id}
   DELETE /v1/generation/conversations/{conversation_id}
   POST   /v1/generation/conversations/{conversation_id}/runs:sse
   PUT    /v1/generation/drafts/{draft_id}/check-report
   PUT    /v1/generation/drafts/{draft_id}/review-frames
   POST   /v1/generation/drafts/{draft_id}:restore
   POST   /v1/generation/drafts/{draft_id}:mark-saved
   DELETE /v1/generation/drafts/{draft_id}
   ```

   The run stream sends `run.started`, `message.delta`, `frames.requested`,
   `progress` (thinking,
   writing, checking, repairing, reviewing frames), `questions`,
   `draft.updated`, `run.failed` and `run.completed` with token use. Logs
   carry ids, counts and sizes, never message or clip text.
8. Model choice and failures. A run names its model (D9). The row must be a
   chat model with `supports_tools`, usable on its connection. A model error
   ends the run with the code, category and connection details chat sends, so
   the plan's limit, sign-in and eligibility states read the same (R2.4). The
   conversation and drafts stay.
9. One run per conversation (D10): a second gets 409
   `generation_run_in_progress`.
10. The deterministic author (D13), registered when `ANIMAMA_LLM_SKIP` is set.
11. Contract. Regenerate the client with `pnpm openapi-ts`; `local-http`
    becomes `26.0.0` and `runtime-contracts` `0.26.0`, with the version
    sentence in `contracts/hosted-web.md`. If another change takes those
    numbers first, this one takes the next.

Tests: the request built for each pass on a plan row and on a key row (tools
in the plan's namespace, no stored cursor, images only in the frame review's
user message); the Avatar's expression names reach the request within their
caps, and a Gesture and a Reaction request carry the same faces guidance
(R3.7, T10); a seeded motion fault is repaired, or the draft ends with a
warning after three passes; an unloadable output never becomes a draft
version; each limit in T7; stop keeps finished drafts; restore and discard;
the chat list, chat search and Reflection input do not contain a conversation
(T5); the inventory, capability and hosted tests (T8); an upgrade of a
database at the previous head.

Checks: the new test files; `tests/test_product_http_inventory.py`,
`tests/test_runtime_capabilities.py`, `tests/test_alembic_fresh_install.py`
and `tests/test_accountless_repository_boundaries.py`; the chat turn tests
the helper move touches; `uv run ruff check`; `uv run --no-sync python
scripts/repository-boundary/check-python-imports.py`; from `src/frontend`
`pnpm openapi-ts:check`, the hosted-composition test and the package-set
`compare`. Not run: the full pre-push suite.

Completion: with the mock author, a scripted client drives a conversation
from a message to a `ready` draft through the routes, and every test above
passes.

Recovery: the revision only adds tables. Reverting the phase leaves them
unused; a later revision may drop them. No existing row changes.

Records. As built:

- **Storage.** Revision `0003_content_generation.py` (down revision
  `reasoning_effort_20261112`) adds `generation_conversations`,
  `generation_messages` and `generation_drafts`, with the domain types, port,
  mapper, repository and `GenerationService`. A draft starts at version 1
  with no project; storing a project adds one to the version. A revision
  keeps the project from before it for one restore. A conversation takes its
  title from the person's first message.
- **Tools.** `submit_draft`, `edit_draft` (JSON Pointer `set` and `remove`,
  with optional detail fields), `accept_draft`, `read_example` and
  `ask_questions`, as the authoring trial settled, in place of the
  `write_clip`, `edit_clip` and `set_details` this section first named. One
  call that validates ends a pass. A draft's clip is at most 2 MiB and 60
  seconds, and may not carry timeline events until Phase 6; examples are
  returned without theirs.
- **Passes.** Each pass is a fresh request: the fixed instructions, one user
  message and the pass's tools, with at most eight responses. The
  instructions are byte-identical across a run's passes. Requests use chat's
  default provider options and name no reasoning effort.
- **The run.** A write or revise pass, then the page's check report (120 s),
  repair passes while it holds a FAIL finding (three at most), one frame
  review when the model accepts images and the page uploads sheets (60 s),
  and one more check after a review's edit. The run holds no database
  session while it waits on the model or the page. A new draft's row is
  created when its write pass ends with a valid project, and a revision
  touches its draft only then, so a failed or stopped pass changes nothing.
  `run.completed` is always the last event, after `run.failed`.
- **Settling.** A run that ends, fails or is stopped leaves its draft
  described by its current version's report, or `checking` for the page to
  check. With no run in flight, a report the page sends settles the draft,
  and reading a conversation settles a draft that a killed run left in one
  of its steps.
- **Routes.** The ten routes of step 7, all `_excluded("content_generation", …)`.
  Review frames take the draft's `version` as a query parameter, so a stale
  or unrequested upload is refused before its body is read, and are parsed
  and held in memory only. Refusal codes are listed in
  `docs/backend/architecture/http-api.md`.
- **The check report** the page sends:
  `{version, loadable, issues: [{path, message}], findings: [{category,
  severity, avatar, subject, from, to, value, limit, unit, detail}],
  expression_names: {missing, avatar_only}}`, bounded in size and count. The
  stored report leaves `version` out; the draft's `checked_version` holds it.
- **Model choice.** Any active chat model with tool support on an active
  connection may run a pass; chat's own validator decides what its
  connection supports. A refused model gets `422 generation_model_unusable`
  with a reason. Reactions are refused with
  `generation_intent_unavailable` until Phase 5, although the prompt builder
  already serves both intents with the same faces guidance.
- **Without models.** Under `ANIMAMA_LLM_SKIP` the deterministic author
  stands in for every pass, from a packaged example Gesture
  (`resources/generation-example-gesture.json`).
- **Shared tool rounds.** `tool_exchange_prompt_items` and
  `model_request_with_appended_messages` moved to
  `app/model_clients/tool_rounds.py`; chat imports them from there.
- **Contract.** `local-http` 26.0.0 and `runtime-contracts` 0.26.0, with the
  regenerated client. `product-ui` is unchanged.
- **The probe** imports clip validation, pointer edits and the tool
  definitions from `app/generation/`.

Left as is, by the coordinator:

- A report that reaches the server between a run's last read and its
  unchecked marker at the 120 s limit loses to the marker. The window is
  within one database session.
- SSE event payloads are documented in `http-api.md` and are not in OpenAPI,
  as with chat's stream.
- A stored project reaches a model with its keys in JSONB order, not the
  order written. Edits by JSON Pointer are unaffected.
- On an OpenAI API key row a request is stored by the provider (`store`
  default), as chat's requests are; the tool round's continuation needs it.

For later phases:

- Phase 3's model control lists every eligible model, plan models first. A
  journey's stack has no plan session, so a plan-only list could not be
  exercised there. Phase 4 keeps the usage and cost work.
- The plan's open question on cached input stays open: tool sets differ by
  pass kind, which may limit cache hits across kinds. The manual check on a
  plan model (G1) reads the reported cached tokens.

Not verified: a live provider request through the product pipeline (Phase
3's manual check), a real page against the routes (Phase 3), a process kill
during a run (simulated by storing the statuses it would leave), a Docker
image build and a frozen desktop build (G8).

Check record, on working tree `bde2b654c896378085cfd9478885444e8f78cf12`:

| Check | Result |
| --- | --- |
| `uv run --no-sync pytest -q -p no:cacheprovider` on the six `tests/test_generation_*.py` files and `test_model_client_tool_rounds.py`, `test_product_http_inventory.py`, `test_runtime_capabilities.py`, `test_alembic_fresh_install.py`, `test_accountless_repository_boundaries.py`, `test_desktop_runtime_packaging.py`, `test_shared_backend_boundary.py`, `test_authoring_guidance.py` | 619 passed |
| `tests/test_direct_chat_turn_executor.py tests/test_anima_chat_sse.py` | 257 passed |
| `tests/test_anthropic_direct_chat.py`, `test_anthropic_search_and_compaction.py`, `test_direct_chat_model_clients.py`, `test_product_http_chat_turns.py`, `test_episodic_memory_arm.py` (the other chat tool loops) | 96 passed |
| `uv run --no-sync ruff check`; `ruff format --check src/backend/animama tests scripts` | Clean |
| `uv run --no-sync mypy src/backend/animama tests` | No issues in 970 files |
| `uv run --no-sync python scripts/repository-boundary/check-python-imports.py` | No forbidden edge |
| `python3 scripts/public-release/check_source.py` | Every tracked file covered once |
| `pnpm openapi-ts:check`; `pnpm packages:build`; `pnpm --filter animama-web exec tsc -b` (from `src/frontend`) | Current; exit 0; exit 0 |
| `pnpm --filter animama-web exec vitest run src/app/hosted-runtime/hosted-composition.test.ts` | 101 passed |

The checks reviewer also ran, on the first reviewed tree: the generation
tests twice with two workers (488 passed each); `tests/test_pose_clip_v2.py`
(398 passed); 19 further chat-turn files (370 passed) and 15 local HTTP,
OpenAPI export and contract files (399 passed); the repository-boundary unit
tests and the typed-content audit; a wheel built from an export of the tree,
which carries the example Gesture and the nine guidance files, with the
packed-artifact backend consumer against it; and mutation checks, in which
removing the owner filter at each of the repository's eight sites failed a
test every time. `tests/test_alembic_fresh_install.py` upgrades a database
at the previous head, checks the three tables' defaults, foreign keys and
CHECK constraints, and downgrades again.

Not run: the full pre-push suite, the package-set `compare` (FC1 below), a
Docker image build and a frozen desktop build.

#### Code Review #1 Findings

Independent review at the high-risk tier of working tree
`dbb617b4120abf80e76b569fe2d1f21de7367406` against `fc1d9df67`: an analysis
reviewer, a security and privacy reviewer, and a checks reviewer who reran
every check and matched the record. Result: blocked by FA1, FS1, FS2, FS3
and FC1.

| ID | Kind | Finding |
| --- | --- | --- |
| P2-R1-FA1 | Required | After a run that carried the person's answers failed or was stopped, a retry was planned as a new request: the assistant could ask again and the answers never reached the model. |
| P2-R1-FS1 | Required | A creator scope's `catalog_item_id` had no bounds: an empty value answered 500, a NUL reached the insert, and any size was stored and listed. |
| P2-R1-FS2 | Required | A clip nested about 260 levels deep under an unknown key passed validation and was stored. Building the `draft.updated` frame then failed, which broke the stream and made every read of the conversation answer 500. |
| P2-R1-FS3 | Required | A refused run request freed its conversation twice (also FA2). A second request that claimed it between the two releases lost its claim, so a third run could start beside it. |
| P2-R1-FC1 | Required | The package-set `compare` this phase lists had not been run, and the pre-push suite does not run it. |
| P2-R1-FA3 | Optional | A revision stopped between keeping the restore point and storing the new project left the restore point equal to the project. |
| P2-R1-FA4 | Optional | The data model page and the port said a draft's position is never reused; the next draft takes the highest position plus one. |
| P2-R1-FA5 | Optional | The service still held a second wait loop for check reports, used only by its tests, and a docstring described a session held through a run. |
| P2-R1-FA6 | Optional | The backend's package listings did not name `app/generation/` or the shared tool-round helpers. |
| P2-R1-FA7 | Optional | An unexpected failure was logged with its exception type only, with no location. |
| P2-R1-FS4 | Optional | The inventory labelled the conversation read `read`, although it can commit when it settles a draft. |
| P2-R1-FS5 | Optional | A failed write in a route puts SQLAlchemy's statement parameters in the error log, as everywhere in the app; the engine does not hide them. |
| P2-R1-FS6 | Optional | `passes.py` said a run never depends on a provider's stored state; within a pass on an OpenAI key row, later rounds continue from the provider's cursor and the request is stored there, as chat's are. |
| P2-R1-FC2 | Optional | No test isolated the streamed-body bound on review frames (a chunked upload without a length). |

The reviewers also noted, without findings: the page must clamp its report
to the route's bounds, or the refused report costs a 120 s wait (passed to
Phase 3); a draft keyed only with the chosen Avatar's own shapes ended
`warnings` (changed below); and a pass does not retry without the cursor
when an OpenAI organisation stores no responses, as chat does (Phase 4).

#### Code Review #1 Revisions

Each finding was verified against the code or the reviewer's probe.

| ID | Disposition |
| --- | --- |
| P2-R1-FA1 | Fixed: outstanding questions are found past answering attempts that ended `failed` or `stopped`. Tests cover a retry after each. |
| P2-R1-FS1 | Fixed: the field takes the bounded id type; empty, NUL and oversized values are 422. |
| P2-R1-FS2 | Fixed: a clip nested deeper than 24 levels is a refused call, checked before any recursive work, for submissions and edits. A frame that cannot be built ends the stream with `run.failed`. |
| P2-R1-FS3 | Fixed: the claim is released once. A test drives the interleaving. |
| P2-R1-FC1 | Deferred to the first pull request's candidate, where `build` and `compare` run once through a heavy slot for Phases 0 to 3 together. Evidence for this phase by the tool's rules: `local-http` takes a new major (26.0.0); `runtime-contracts` changed four generated declaration files and takes 0.26.0; the 66 declaration files of `product-ui` and the two of `discover-client` are byte-identical to the baseline's builds; the wheel stays 0.3.0. |
| P2-R1-FA3 | Fixed: the restore point and the new project are stored in one transaction. |
| P2-R1-FA4 | Fixed: the wording and the test's name. |
| P2-R1-FA5 | Fixed: the service reads a report once; the run owns the wait. |
| P2-R1-FA6 | Fixed in `docs/backend/architecture/overview.md` and `src/backend/AGENTS.md`. |
| P2-R1-FA7 | Fixed: those logs add the innermost frame as `module:line`, without the exception's message. |
| P2-R1-FS4 | Fixed: the route is labelled `write`. |
| P2-R1-FS5 | Not acted on: app-wide behaviour that chat shares. Its only input-driven trigger here was FS1. |
| P2-R1-FS6 | Docstring corrected. Phase 3's feature page says what a key connection's provider stores. |
| P2-R1-FC2 | Fixed: the reviewer's chunked-upload test is in `tests/test_generation_api.py`. |

Also changed in this round, by the coordinator: Avatar-only expression names
are a note, as D20 words it, so a draft whose only remark is such names ends
`ready`; and the probe imports the tool-round helpers from their new module.

#### Code Review #2 Findings

Targeted recheck of working tree `8073796869238ce225b8bec20d912c07d1f2ef58`
at the high-risk tier. The reviewer reran the six generation test files in
process and with two workers (500 passed each), the inventory and OpenAPI
export tests, and the round-1 probes. Every round-1 finding is resolved in
its own scenario. Result: blocked by F1.

| ID | Kind | Finding |
| --- | --- | --- |
| P2-R2-F1 | Required | The FA1 repair looked past every failed or stopped assistant turn. A run that used the answers, stored its draft and then stopped or failed made the person's next request read as "skipped your questions", with no chance to be asked. |
| P2-R2-F2 | Optional | A stream closed at the `questions` frame stores a `stopped` turn that carries the questions. The walk-back skipped it, so the answering run was asked again. |
| Notes | Optional | The depth walk visited every scalar of a wide flat list before the size check refused it; a frame that cannot be built ended the stream without `run.completed`; a failure's logged site was often a library frame. |

#### Code Review #2 Revisions

| ID | Disposition |
| --- | --- |
| P2-R2-F1 | Fixed: only a failed or stopped turn that stored no draft is passed over. |
| P2-R2-F2 | Fixed by the same rule: a turn that carries questions leaves them outstanding, whatever its outcome. |
| Notes | Fixed: the walk visits containers only; the guarded stream paths send `run.completed` after `run.failed`; the site is the innermost frame of the app's own package. |

#### Code Review #3 Findings

Final targeted recheck of working tree
`bde2b654c896378085cfd9478885444e8f78cf12` at the high-risk tier. The
reviewer reran the six generation test files in process and with two workers
(510 passed each) and every earlier probe, compared the depth walk with a
reference measure on 12,000 random trees, and drove the guarded stream paths
with a real run. Result: pass. Both round-2 findings and the notes are
resolved, with no regression.

| ID | Kind | Finding |
| --- | --- | --- |
| P2-R3-F1 | Optional | A draft made from the person's answers and discarded while its run still checks it leaves a turn that names no draft, so the next request reads as "skipped your questions". The rule dates from the round-1 repair, and it corrects itself after one request. |
| Notes | Optional | A restore that races a cancelled revision can leave a turn naming a draft the run did not store; the stream guard does not remember that `run.completed` was already sent, which the run cannot make happen today. |

#### Code Review #3 Revisions

| ID | Disposition |
| --- | --- |
| P2-R3-F1 | Deferred to Phase 3, with the reviewer's fix (keep the draft's name on the turn once the run has shown the draft) and a test of a discard during the check wait. Both repair rounds of this phase were used. |
| Notes | Not acted on: each needs two requests to interleave inside one database round trip, or a path the run cannot reach. |

Phase commit: this commit (`feat(generate)[p2]`).

### Phase 3: The Generate page

Review tier: standard. Interface work on the contract Phase 2 fixed.

Requirements: R1.1, R1.3, R1.4, R2.1 (plan models), R3.2 to R3.7, R4 (the
page's part), R5.1, R6.1 to R6.4 and the plan notice in R6.3; the constraints
on responsiveness, language and accessibility, and records.

Steps, tests first:

1. Route and entry points. A `/generate` file route, gated by the capability
   in `RuntimeFeatureGate.tsx` and `route-admission.ts`; an entry in
   `ACTION_CREATORS` and in `PRIMARY_CREATE_LINKS`, with
   `CreatorEntryPoints.test.ts` updated (R1.3).
2. The page, from existing parts: the conversation with `ChatConversation`
   and the `ChatInput` primitives; the preview with
   `PoseCreatorPreviewProvider` and the creator's scene and transport, under
   its own `ContentPreviewExclusiveCanvasGate` claim; a draft list; a menu of
   earlier conversations. The Avatar picker passes `includedAvatars` and adds
   the person's own Avatars; it defaults to the last active Anima's Avatar
   (R5.1).
3. Query hooks and the run stream, in `web` (the feature is local-only): a
   fetch with an `AbortController`, as chat's stream does. Stop aborts it.
4. The page's worker. It sends the chosen Avatar's expression names with
   each run (D19). On a new draft version it validates, loads the clip
   into the preview only when valid, runs the checks, adds the keyed names
   the chosen Avatar lacks (D20) and sends the report.
   When a review is due it renders the sheets and uploads them. It also picks
   up a draft whose checks never ran, so a reload resumes them.
5. Setup (R1.4). With no usable model the page shows setup: Continue with
   ChatGPT through the delivered sign-in, where the plan connection offers
   it; a model list; and the note that a Claude API key works through Model
   connections. The model control lists eligible models and ends with
   `ChatGPTPlanUsageNote` while a plan model is chosen (R6.3). This phase
   offers plan models; Phase 4 widens the list.
6. Drafts. Status and plain-word warnings from the report's categories;
   restore the previous version; discard; Save through the creator's save
   code, moved from `ActionEditorPage` into a hook both call, then
   `:mark-saved`; a saved draft links to its item in the creator. Open in
   creator loads the draft's project through the creator's import path as an
   unsaved document, by a `draft` search parameter on the new-item route.
7. Questions as option cards with Skip (R3.2). Progress in words (R6.1).
   Failures worded from their codes, reusing chat's wording for model and
   plan codes and a new `generation` area in `userVisibleCodes.json`.
8. Text in a `generate` catalog in five locales, with "assistant" and "draft"
   added to `src/frontend/i18n/terms.json` first.
9. Records and documentation: ADR 0041 for the assistant (D1 to D3 and D10),
   glossary entries for the assistant and a draft, a feature page under
   `docs/frontend/features/`, and the route, capability and table additions
   in the backend architecture pages.
10. Journey `accountless-generate-gesture.spec.ts`: a request, the draft
    playing on the chosen Avatar and on each Included Avatar, a revision by
    chat, Save, and the item open in the Gesture creator with editable beats
    after a reload; then stop, restart and discard.

Checks: the touched Vitest files; `pnpm check`; `pnpm web:lint`;
`pnpm i18n:check`; the new journey alone against a disposable built stack,
through the heavy slot. Not run: the full pre-push suite and the other
journeys.

Manual check (G1): one real request on a plan model on the task stack,
revised once and saved, at most ten runs.

Completion: the spec's first usable phase. The first pull request follows
(D14).

Recovery: the page adds no stored state beyond Phase 2's. Local content it
saved is ordinary content and stays.

Records. As built:

- **Page.** `/generate` (`ui/generate/`) in the creators' workspace shell: a
  header with New conversation, the earlier-conversations menu and the model
  control; the conversation on the left; the creator's stage; the drafts on
  the right; and the canvas bar with the Avatar picker, Loop and transport.
  Below the large breakpoint the shell's tabs apply. Entries on the Create
  page and in the sidebar's Create menu are hidden without the capability.
- **One selection.** The selected draft is what the preview plays and what
  the next message revises. A line above the request field says so and
  offers a new draft instead.
- **Run stream.** `useGenerationRun` reads `runs:sse` with `fetch` and an
  `AbortController`. Stop, leaving the page and switching conversation abort
  it. A run that ends without `run.completed` makes the page read the
  conversation again.
- **Draft worker.** `useDraftWorker` validates each new version, hands a
  loadable clip to the preview, runs the checks in the worker, adds the
  missing and Avatar-only expression names for the chosen Avatar, and sends a
  report clamped to the route's bounds. It draws review sheets on the
  preview's renderer through a bridge mounted in the canvas, and picks up a
  draft left unchecked after a reload.
- **Included Avatar bytes** for checks and sheets come only from Included
  catalog items named `Andrew.vrm` and `Annie.vrm`, fetched by digest and
  verified (T4).
- **Model choice.** Any eligible chat model, ChatGPT plan models first,
  stored under `generation.model_provider_id`. Setup shows the plan card,
  the list and the way to Model connections. The control ends with the plan
  usage note on a plan model and says when a model cannot look at frames.
- **Save** goes through `useSaveActionDocument`, the creator's save moved
  out of `ActionEditorPage`, then `:mark-saved`. Saving again replaces the
  draft's own Library item. **Open in creator** is
  `/gestures/new?draft=<id>&conversation=<id>`, loaded through the creator's
  import as an unsaved document.
- **Questions** show as option cards with Skip. They return after a reload
  and after an answering run that failed or was stopped before it stored a
  draft, by the same rule the backend plans with.
- **Query keys** for the feature are in `product-ui`'s `queryKeys`, where
  the plan feature keeps its own, so `product-ui` is 0.23.0 (one changed
  declaration file).
- **Text.** A `generate` catalog in five locales (147 English keys), with
  "assistant", "draft" and "Generate" added to the term list first.
- **Records.** ADR 0041 (proposed), glossary entries for the content
  assistant and a draft, the feature page
  `docs/frontend/features/content-generation.md`, and the routing, model
  settings and data model pages.
- **Backend changes in this phase.** The assistant's instructions always end
  with a Language section, which names English for an English or unknown
  locale (see the live check below). A draft the page was shown and the
  person then discarded keeps its name on the run's turn (P2-R3-F1).

Built in a helper worktree (`in-app-generation-p3`, a local branch on the
tree Phase 2's review froze) while Phase 2 was reviewed, and brought onto the
task branch after Phase 2's commit.

Live check on a plan model (G1), 2026-11-26, task stack, `gpt-6-luna`, three
runs of the ten allowed:

| Run | Result | Requests | Input tokens | Output tokens | Cached input |
| --- | --- | --- | --- | --- | --- |
| "A shy little wave with the right hand, with a small smile" | Two questions with options | 1 | 17,847 | 105 | 0 |
| The same request with both questions answered | Draft "Shy Little Wave", 2.3 s, five beats; no finding; frame review accepted; `ready` in 53 s | 5 | 99,955 | 2,260 | 0 |
| "Make the wave a bit bigger: raise the forearm so the hand is beside the shoulder" | Version 3, no finding, frame review accepted, `ready` | 3 | 61,838 | 1,458 | 0 |

- The draft played on Annie and on Andrew, Restore appeared after the
  revision, Save stored a Local Gesture, the saved item opened in the
  Gesture creator with its five beats editable, and Open in creator loaded
  the draft as an unsaved document. Review sheets were drawn and uploaded
  (two sheets, 300 KB) with the browser pane in the background.
- **The first run's questions came back in Spanish** for an English request
  under an English locale. The instructions said only "in the language they
  write in". They now name the language outright; the two later runs were in
  English.
- **The write pass took four responses**: one example read, two submissions
  the server refused (two problems, then one) and a valid third. Phase 0's
  trial wrote in one. What the refusals were is not logged, by the no-text
  rule.
- **No cached input was reported** on any of the nine requests, each of
  which carries about 18,000 tokens of instructions. The plan's open question
  on caching stays open, and a draft costs roughly 60,000 to 100,000 input
  tokens of plan usage. Phase 4 shows token use; lowering it is a separate
  question for the owner.

For later phases:

- A late check report that lands while another run holds the conversation
  is stored without settling the draft's status (P3-R2-F1), and Try again
  can be hidden for a request that failed before it reached the backend when
  the run before it failed after storing a draft (P3-R2-F2). Both go to
  Phase 4, which next touches the run's failure states.
- The typed request is lost when Model setup is opened. The own-Avatar list
  in the preview picker is the catalog's first page.
- Why a write pass's first submissions are refused is not visible without
  logging text. Acceptance (G4) should look at it with the owner.

Not verified: a hidden or minimized window (the live check ran with the
app's browser pane not displayed, but the page reported itself visible), the
packaged desktop build (G8), the three interface fixes made after the live
check in a browser (the journey exercises the held Discard), and
translations by a reader of each language.

Check record, on working tree `c7db67cc3d5583dced082d56041bf5ccbc61b9b5`:

| Check (from `src/frontend` unless noted) | Result |
| --- | --- |
| `python3 ../../scripts/heavy-slot.py -- pnpm web:test` (the whole web unit suite) | 716 files passed, 1 skipped; 6,957 tests passed, 2 skipped |
| `pnpm check` (types and i18n); `pnpm web:lint`; `pnpm prettier:check`; `pnpm e2e:check:source` | Clean; every translated catalog complete |
| `pnpm openapi-ts:check` | Generated SDK is current (on `c3a74896…`; no schema changed afterwards) |
| `pnpm packages:build`, `packages:check`, `packages:test` | Exit 0; 10, 1 and 50 tests (on the plumbing's tree; packages unchanged afterwards) |
| Journey `pnpm e2e:test -- --project chromium --grep "generate-gesture"` through the heavy slot, on a disposable built stack started with `ANIMAMA_LLM_SKIP=1 ANIMAMA_WEB_BUILD_MODE=production ./reset.sh` | 2 passed (installation setup and the journey, 15 s) |
| From the root: `uv run --no-sync pytest -q -p no:cacheprovider` on the six `tests/test_generation_*.py` files, `test_accountless_repository_boundaries.py` and `test_shared_backend_boundary.py` | 524 passed (on `c3a74896…`; only a docstring in `run.py` changed afterwards) |
| `uv run --no-sync ruff check`; `ruff format --check src/backend/animama tests scripts`; `mypy src/backend/animama tests`; `scripts/repository-boundary/check-python-imports.py` | Clean; 970 files; no forbidden edge (on `c3a74896…`; `ruff check` on `run.py` rerun) |
| `python3 scripts/public-release/check_source.py` | Every tracked file covered once |
| Relative Markdown links in the new and changed documents (a throwaway script) | 210 links, none broken (before later sentence edits that added no link) |

Not run: the full pre-push suite (the backend's full `pytest`, `pnpm build`,
`pnpm web:test:browser`), the other journeys and the package-set `compare`.
They run once on the pull request's candidate (G3).

#### Code Review #1 Findings

Independent review at the standard tier of working tree
`c3a748964d1fb4c6c57af00fb33827e1006e53f7` against `5783f08d1`: one reviewer
for the feature and one for the shared code it touches, both reusing the
check record. Result: blocked by FA1, FA2 and FB1.

| ID | Kind | Finding |
| --- | --- | --- |
| P3-R1-FA1 | Required | A failed draft with no project became the revision target, so the next message, its retry and the same after a reload were refused with `generation_draft_empty`. |
| P3-R1-FA2 | Required | ADR 0041 and the feature page said the page later checks a version a run left "not checked". No code did, and Check again did nothing in that state. |
| P3-R1-FB1 | Required | The Gesture creator is keyed by the draft it opened and prompts only when the path changes. Create → Gesture from the sidebar kept the path, so edits to a draft opened in the creator were dropped without a prompt. |
| P3-R1-FA3 | Optional | Try again repeated the whole request after a run that had already stored its draft: a second revision overwrote the restore point, or a second draft was written. |
| P3-R1-FA4 | Optional | The delayed re-reads after a stopped run were not cancelled and could put older draft state back under a new run. |
| P3-R1-FA5 | Optional | A connection lost after the stream began was worded as a request that never arrived, and could replace a failure the run had reported. |
| P3-R1-FA6 | Optional | The hidden-window check that Phase 0 left to this phase is not in the check record. |
| P3-R1-FA7 | Optional | Opening Model setup unmounted the workspace, so going back opened the most recent conversation, not the one the person had open. |
| P3-R1-FB2 | Optional | A docstring in `run.py` did not name the third case in which a turn names a draft. |
| P3-R1-FB3 | Optional | The preview Avatar chosen on Generate carries into the Gesture creator, which lists it only as a fallback entry. |

The shared-code reviewer also noted that `/gestures/new?draft=…` on a
runtime without the capability waited for ever, and confirmed line by line
that the moved save behaves as before.

#### Code Review #1 Revisions

Each finding was verified against the code.

| ID | Disposition |
| --- | --- |
| P3-R1-FA1 | Fixed: a draft with no project is never selected as the revision target and no `draft_id` is sent for it. |
| P3-R1-FA2 | Fixed in the code, so the documents hold: with no run in flight, the page checks a draft whose current version is stored as not checked, on opening the conversation and through Check again. |
| P3-R1-FB1 | Fixed: a dirty document opened from a draft is not dropped without the prompt. |
| P3-R1-FA3 | Fixed: a failure after the run stored its draft offers Dismiss only. |
| P3-R1-FA4 | Fixed: the timers are cleared when a run begins and on unmount. |
| P3-R1-FA5 | Fixed: a transport error after the first event reads as an interrupted stream, and never replaces a reported failure. |
| P3-R1-FA6 | Recorded as not performed. The live check ran with the app's browser pane not displayed, and checks and sheets completed, but the page itself reported visible. A hidden or minimized window stays with the packaged check (G8). |
| P3-R1-FA7 | Fixed: the open conversation is kept across setup. |
| P3-R1-FB2 | Fixed. |
| P3-R1-FB3 | Not acted on: the creator shows the carried Avatar and previews with it. |

The creator route without the capability now reports the draft as not
loadable instead of waiting.

#### Code Review #2 Findings

Targeted recheck of working tree `c7db67cc3d5583dced082d56041bf5ccbc61b9b5`
at the standard tier, covering both reviewers' findings. Result: pass. Every
accepted finding is resolved with no regression.

| ID | Kind | Finding |
| --- | --- | --- |
| P3-R2-F1 | Optional | A late report for a version left unchecked that lands while another run holds the conversation is stored, but the draft's status is not settled from it. |
| P3-R2-F2 | Optional | The rule that hides Try again reads the conversation's last stored turn, which belongs to the run before when the failed request never reached the backend. |

#### Code Review #2 Revisions

Both are carried to Phase 4 (see "For later phases"). One repair round of
the two allowed was used.

Phase commit: this commit (`feat(generate)[p3]`).

### Phase 4: Other Model connections, usage and cost

Review tier: standard.

Requirements: R2.1 to R2.5, R6.3; check C5.

Steps:

1. Eligibility. The model list offers every usable chat model with
   `supports_tools` and enough context for the guidance and a clip (the
   figure comes from Phase 0), on any connection. A model that cannot be
   chosen is listed with the reason (R2.2).
2. Images. With a model whose `accepts` lacks `image`, the pipeline skips
   frame review and the page says why; validation and checks still run
   (R2.3).
3. Usage. Store token use per run and per conversation and show both. Show
   an estimate from `estimate_model_token_cost` beside them when the row has
   a price. A plan model shows the plan notice instead (R6.3).
4. Failures on key-based connections: the same wording chat uses, with retry
   and "choose another model" (R2.4). A pass continues its tool rounds from
   the provider's stored response on an OpenAI API key's Responses models;
   where the organisation stores no responses the second round fails. Give
   a pass chat's fallback, which replays the exchange without the cursor.
5. C5. From Phase 0 and this phase's manual check, record which models
   produced loadable drafts and how many repairs they needed. Add a short
   note in setup and beside the model control on what to expect from smaller
   models. The owner decides whether any model is hidden.
6. Reasoning effort (R2.5). The model control offers the chosen row's
   `supported_reasoning_efforts`, as chat's picker does, and shows nothing
   for a row that has none. The choice is stored with the model choice and
   sent with each run. The backend checks it against the row and puts it in
   the request's options; with none chosen the model's default applies, as
   now. Phase 0 saw no reasoning tokens on the plan route with or without a
   named level, so the manual checks record what a chosen level changes.
7. Update the model settings page in `docs/frontend/features/`.

Tests: the request built for each provider family (Responses, Chat
Completions, Anthropic) with the existing fakes; a model without tools cannot
start a run; a text-only model skips frame review; token totals and the
estimate.

Manual check (G2): one request on one key-based model, within the spend the
owner approves.

Records. As built:

- **Reasoning effort (R2.5).** A run takes an optional `reasoning_effort`.
  Chat's own validator checks it against the model row, and a level the row
  cannot run a pass at is refused with
  `generation_reasoning_effort_unsupported`. It is applied to every pass and
  round. The page keeps one level per model in preferences and sends it with
  each run; its first stop is the model's default, which sends nothing. The
  slider moved out of chat's composer into a component both use.
- **Eligibility with reasons (R2.2).** A model needs a recorded context
  window of at least 64,000 tokens. The backend refuses others with a reason
  (`context_too_small`, `context_window_missing`, `streaming_unsupported`
  beside the earlier ones), and the page lists such models disabled with the
  reason in words. A fixture read by a backend test and a page test keeps
  the two sides' figure the same.
- **Token use and cost (R6.3).** A run's assistant turn stores the model and,
  when every response reported its usage and could be priced, a cost
  estimate from the prices the row had when the run started. The
  conversation snapshot carries totals and the last run. The model control
  shows them. A ChatGPT plan run never stores an amount, and the page shows
  none while a plan model is chosen.
- **Unstored responses (R2.4).** A pass whose provider has lost the stored
  response replays the exchange once without the cursor, and the rest of
  the run sends none, so a run spends at most one refused request. Chat's
  helpers for this moved to `app/model_clients/tool_rounds.py`. The failure
  notice offers "Choose another model" beside Try again.
- **Carried findings.** A draft whose status disagrees with a report that
  arrived while another run held the conversation is settled on the next
  read (P3-R2-F1). The rule that hides Try again compares run ids
  (P3-R2-F2). A review sheet may be 2,048 pixels on its long edge; chat
  images keep their cap (INT-F3).
- **What to expect.** One neutral sentence in setup and the model control
  says that larger models write better motion and smaller ones need more
  repairs. No model is ranked by name.
- **Contract.** `local-http` and `runtime-contracts` take the next versions
  after the first pull request's.

Review tier: raised to high risk during review, because the phase changes
the API contract and the generated client (P4-R1-F1).

Known limits, for the owner:

- **A Claude API key usually shows no cost estimate.** The Anthropic client
  caches the instructions, a run's first response reports cache-write
  tokens, and the price table has no rate for cache writes, so the run gets
  no estimate. Token use still shows. Giving cache writes a rate is a
  pricing decision outside this plan.
- **Some effort levels are offered and then refused** on OpenAI Chat
  Completions rows of recent models, where a request with tools accepts
  only the default. The refusal is worded and the model's default works.
- **C5 is not settled.** No model has been compared beyond the plan
  model's live checks; the manual check on a key-based model (G2) waits for
  the owner's spend approval.
- `scripts/generation_probe.py` no longer mirrors a product run and is
  kept only until C5 is settled.

Not verified: any of this in a browser, a live key-based provider (including
an organisation that stores no responses), and the translations by a reader
of each language.

Check record, on working tree `d15130e3d58d65221b15716c64f126dbb5178b92`,
each rerun by the checks reviewer with the same result:

| Check | Result |
| --- | --- |
| `uv run --no-sync pytest -q -p no:cacheprovider` on the six `tests/test_generation_*.py` files, `test_model_client_tool_rounds.py`, `test_product_http_inventory.py`, `test_openapi_export.py`, `test_direct_chat_turn_executor.py`, `test_anima_chat_sse.py` | 880 passed |
| Fourteen further test files over the moved shared code (images, uploads, the model clients, chat turns, pricing, boundaries) | 363 passed |
| The generation test files with two workers | 583 passed |
| `ruff check`; `ruff format --check src/backend/animama tests scripts`; `mypy src/backend/animama tests`; the import boundary; `python -m unittest discover -s scripts/ci -p 'test_*.py'`; `check_source.py` | Clean; 971 files; no forbidden edge; 143 OK; every file covered (the format check by the coordinator only) |
| From `src/frontend`: `pnpm openapi-ts:check`; `packages:build`, `packages:check`, `packages:test`; `pnpm web:test` through the heavy slot; `pnpm check`; `pnpm web:lint`; `pnpm prettier:check`; `pnpm e2e:check:source` | Current; exit 0; 725 files and 7,051 tests passed; clean (the Prettier check by the coordinator only) |
| Journey `generate-gesture` on a disposable built stack (on the tree before the repair, which changed no page code) | 2 passed |

The checks reviewer also confirmed that chat's own slider tests drive the
moved component (18 passed), that changing the context figure on either side
alone fails a test, and that letting a plan run store or show an amount
fails a test on each side.

Not run: the full pre-push suite and the package-set `compare`, which run
on the pull request's candidate.

#### Code Review #1 Findings

Independent review of working tree
`fe1ab6f53943926649e22718022c010da179cd02` against `8c0ef1560`, begun at the
standard tier. Result: blocked by F1; no code defect was Required.

| ID | Kind | Finding |
| --- | --- | --- |
| P4-R1-F1 | Required | The phase changes the API contract and the generated client, which the tier table makes high risk. |
| P4-R1-F2 | Optional | A Claude API key model almost never shows a cost estimate, because its first response writes the prompt cache and cache writes have no price. |
| P4-R1-F3 | Optional | A response that reported no usage was priced as zero, so a run could show an understated estimate. |
| P4-R1-F4 | Optional | `data-model.md` said prices are read when the run ended; the code reads them when it starts. |
| P4-R1-F5 | Optional | The page offers effort levels that some OpenAI Chat Completions rows always refuse. |

The reviewer also observed that the state after a lost stored response
lasted one pass, so each later pass spent one more refused request.

#### Code Review #1 Revisions

| ID | Disposition |
| --- | --- |
| P4-R1-F1 | Accepted: the phase is high risk. A checks reviewer reran the affected checks independently, and the repair was rechecked. The full pre-push suite stays with the pull request's candidate, by the owner's standing instruction. |
| P4-R1-F2 | Documented in the feature page and the API page as the usual case on a Claude API key; pricing is unchanged and the owner is told. |
| P4-R1-F3 | Fixed: one unreported response leaves the run without an estimate. |
| P4-R1-F4 | Fixed. |
| P4-R1-F5 | Not acted on: the refusal is worded and the model's default works. |

The lost-response state now lasts the run.

#### Code Review #2 Findings

Targeted recheck of working tree `d15130e3d58d65221b15716c64f126dbb5178b92`
at the high-risk tier, with the independent checks rerun above. Result:
pass, with no finding. One repair round of the two allowed was used.

Phase commit: this commit (`feat(generate)[p4]`).

### Phase 5: The creator control, revising and Reactions

Review tier: standard. It changes the Gesture and Reaction creator.

Requirements: R1.2, R5.2, R7.1, R7.2; the accessibility constraint.

Steps:

1. A Generate control at the bottom right of `ActionEditorWorkspace`, above
   the timeline. It opens the Phase 3 conversation in a panel that floats
   over the other panels and takes no part in their sizing. It is reachable
   and dismissible by keyboard and does not trap focus.
2. Scope. The conversation belongs to the open item. Each run starts from
   the creator's current document, so hand edits are included. The
   assistant's result is applied as one undoable change, grouped with its
   repairs, and plays in the creator's own preview (R5.2). The creator's Save
   keeps the item's identity; an Included item becomes a new Local item as
   today (R7.1).
3. Reactions on both surfaces (R7.2). A Reaction draft carries its emotion
   and intensity suggestion and is refused body tracks on the server, as the
   creator strips them. Write the Reaction guidance (new text; see
   Surprises) from the runtime guide and the Included Reactions: Phase 1's
   shared faces guidance plus the rules only Reactions have (R3.7, D18).
   Frame review for a Reaction sends face views.
4. Journey additions: revise a Local Gesture from the creator and save it
   with its identity; the same for a Reaction.
5. Describe the control in the creator guide
   (`docs/frontend/runtime/avatar-animation.md`).

Gate: the owner reads the Reaction guidance before it ships (G7).

Manual check (G1): one revision in each creator, at most ten runs.

Records. As built:

- **Reactions (R7.2).** The assistant authors Reactions on both surfaces. A
  Reaction draft is a face-only clip with an emotion and an intensity, and is
  refused any body field on every tool path and in a creator's document. New
  packaged guidance `resources/authoring/reaction.md` builds on the shared
  faces guidance; each of its rules was taken from the runtime guide or the
  168 Included Reactions (G7: the owner reads it). The frame review of a
  Reaction gets a face-only sheet (front and three-quarters). The Gesture
  sheet is unchanged.
- **Generate page.** A Gesture or Reaction choice for a new draft; the draft
  card shows the kind and a Reaction's emotion and intensity; Open in
  creator reaches the Reaction creator.
- **The creator's Generate control (R1.2).** A control at the bottom right of
  the Gesture and Reaction creators opens the assistant in a floating panel
  that sizes nothing. It is a labelled section, closes with Escape and
  returns focus. It is not shown in the narrow layout or for VRMA items.
- **Scope and the document (R7.1).** A conversation belongs to the open item
  and kind. Each run sends the creator's current timeline as a document,
  which the backend treats as untrusted input: only the clip fields the
  format defines, bounded strings, the same validation a model's clip
  passes, and only for a creator-scope conversation. A run started in Pose
  mode first commits the pending pose edit and switches to Clip mode. The
  page keeps the item's effects, sounds and dependencies off the request and
  puts them back on the result.
- **Applying (R5.2, R7.1).** A run's result is one undoable entry in the
  creator's history; a repair's or review's later version replaces that
  entry only while the document is what the run last applied. A result is
  refused when the timeline changed during the run, and nothing is applied
  after Stop. The assistant does not change details an item already has,
  which are held to the catalog's rules, not a draft's. Nothing is saved:
  the creator's Save keeps the item's identity.
- **Every draft a model reads is data.** The draft sections of the revise,
  repair and review messages are in a tagged, escaped block.
- **Conversations do not outlive their item.** The panel can discard its
  conversation. Listing conversations removes a creator conversation whose
  item is gone and an unsaved one not written to for seven days, when no
  run is in flight and the Library can be read.

Review tier: high risk, for the same reason as Phase 4 (a request field in
the API contract) and because a document from the page reaches a model.

Threat model change: T3's mitigation said a caller supplies only the
person's message and the page's reports. A creator-scope run now also takes
the open item's timeline. It is validated and bounded as model output is,
kept to the format's own fields, and reaches a model only as tagged data.
Instructions and tools are still the backend's alone.

For later phases and the owner:

- The panel has no place in the narrow layout yet.
- An unsaved item's conversation lasts while its creator stays mounted.
- A result that ends before one of the item's effects starts cannot be
  applied, and the panel says so. Phase 6 placed effects on Generate-page
  Gesture drafts only, so this limit stands (G9).

Check record, on working tree `d32d374781f52bbcc08f5b1c112f7c80fe6b844a`
(the checks reviewer reran every suite on the tree before the last repair,
`866434d9…`, with the same results there; the last repair's four test files
were rerun by the final reviewer):

| Check | Result |
| --- | --- |
| `uv run --no-sync pytest -q -p no:cacheprovider` on the six `tests/test_generation_*.py` files, `test_authoring_guidance.py`, `test_desktop_runtime_packaging.py`, `test_shared_backend_boundary.py`, `test_product_http_inventory.py`, `test_openapi_export.py`, `test_pose_clip_v2.py` | 1,085 passed |
| `ruff check`; `ruff format --check src/backend/animama tests scripts`; `mypy src/backend/animama tests`; the import boundary; the CI policy tests; `check_source.py` | Clean; 976 files; no forbidden edge; 143 OK; every file covered |
| From `src/frontend`: `pnpm openapi-ts:check`; `packages:build`; `pnpm web:test` through the heavy slot; `pnpm check`; `pnpm web:lint`; `pnpm prettier:check`; `pnpm e2e:check:source` | Current; exit 0; 742 files and 7,188 tests passed; clean |
| `node --test --test-concurrency=1 scripts/animation-render.browser.test.mjs` (on `866434d9…`) | 2 passed |
| `pnpm e2e:test:fast` on a disposable built stack, three runs | 43 of 43 on `866434d9…`; 42 of 43 on the tree before it and on this tree, the same journey failing each time (below) |

The checks reviewer also built a wheel from an export of the tree, which
carries `reaction.md` and the example Reaction, and ran the packed-artifact
backend consumer against it; rendered a Gesture's body and hands sheets on
this tree and on the baseline and found them byte-identical; and confirmed
by mutation that keeping an undefined clip field, or skipping a Reaction
document's body-field check, each fails two tests.

The one failing journey is "accountless Library keeps Included files between
visits", which expects the second visit to read every file from the browser
cache. Run alone four times it failed twice on this tree, three times on
`main` at `647973306`, and once on `main` at `9e90a610b`, before any of this
plan's work merged. It is an existing intermittent failure, not from this
phase.

The first fast run on this phase failed 20 journeys: the new creator-panel
journeys recorded their re-saved item wrongly in the test ledger, and the
leftover items failed every later journey's cleanup. The journey was fixed
(it also had not been deleting its conversations).

Not run: the full pre-push suite, the `@complete-anima` journeys, a browser
look at the panel, a live model on a Reaction or from a creator (G1), and
the package-set `compare`.

#### Code Review #1 Findings

Independent review at the high-risk tier of working tree
`001784e46790d24bf575e2bed291092d3edcc391` against `8803bedab`. Result:
blocked by F1, F2 and F3.

| ID | Kind | Finding |
| --- | --- | --- |
| P5-R1-F1 | Required | In Pose mode, a pending pose edit was neither sent to the assistant nor kept when its result was applied, and the result did not play. |
| P5-R1-F2 | Required | The creator's document reached the model outside any data block, and could carry arbitrary text in unknown fields and long names. |
| P5-R1-F3 | Required | A creator's conversation could not be discarded and outlived its item. |
| P5-R1-F4 | Optional | An existing item's details were held to a draft's stricter rules, so 21 of 152 Included-shaped Gestures could not be revised. |
| P5-R1-F5 | Optional | Hand edits made during a run were merged into the run's history entry. |
| P5-R1-F6 | Optional | A result could still be applied after Stop. |
| P5-R1-F7 | Optional | Two unsaved creators of one kind deleted each other's conversation. |
| P5-R1-F8 | Optional | A stale notice and an unused prop. |
| P5-R1-F9 | Optional | `reaction.md` stated as general three things true of single Included Reactions. |

#### Code Review #1 Revisions

All nine were accepted and fixed, each verified against the code or the
reviewer's probe: a run commits a pending keyframe edit and switches to Clip
mode; drafts reach a model in a tagged block and a document keeps only the
format's fields; the panel discards its conversation and stale ones are
removed on listing; an item's own details follow the catalog's rules; no
history group is held open; nothing is applied after Stop; a creator deletes
only its own tab's unsaved conversations; the three sentences of
`reaction.md` say what the Included Reactions do.

#### Code Review #2 Findings

Targeted recheck of `866434d95e4adb669dfbc0ed41cd2f2f5aa1911e`, with the
independent checks rerun. Seven fixes confirmed. Result: blocked by F1 and
F2.

| ID | Kind | Finding |
| --- | --- | --- |
| P5-R2-F1 | Required | The cleanup decided "item is gone" from the list of usable items, so an item that still exists but awaits a rescan or lacks a dependency lost its conversation. |
| P5-R2-F2 | Required | A pose drafted on a new Gesture (the standalone pose editor, with no keyframe) was still not sent and was dropped when a result was applied. |
| P5-R2-F3 to F7 | Optional | A run from Pose mode added a history entry with nothing edited; the cleanup checked for a run once, before a slow read; a docstring overstated the seven-day rule; the whole catalog was read per listing; an unstorable name was reported as a timeline fault. |

#### Code Review #2 Revisions

All fixed: existence comes from the item's catalog row at any status,
through a narrow read; a dirty standalone pose draft blocks a run and a
result, with a worded notice, and survives; an unchanged keyframe edit adds
no entry; the cleanup rechecks before each delete; the wording and the
fault's reason are corrected.

#### Code Review #3 Findings

Final targeted recheck of `d32d374781f52bbcc08f5b1c112f7c80fe6b844a`.
Result: pass. Both repair rounds were used.

| ID | Kind | Finding |
| --- | --- | --- |
| P5-R3-F1 | Optional | A conversation scoped to a withdrawn Included item's id is kept, because the by-id read does not hide Included tombstones. |
| P5-R3-F2 | Optional | The pose-draft notice offers "add it to the timeline", which an unsaved pose cannot do directly. |

#### Code Review #3 Revisions

F1 is left: it errs toward keeping data. F2's wording is corrected with
Phase 6's changes.

Phase commit: this commit (`feat(generate)[p5]`).

### Phase 6: Batches and effects on the timeline

Review tier: high risk. A batch runs several model streams in one request.

Requirements: R5.3, R7.3, R7.4.

Steps:

1. Batches. A planning tool lets the write pass name up to ten items, each
   with a brief. Each item then gets its own write, repair and review passes
   and its own draft and status, two at a time. A failed item does not stop
   the others. Stop ends all of them and keeps finished drafts. The page
   saves the selected drafts or all, one after another, and reports each
   failure by item (R7.4).
2. Effects. Tools to list and read portable Avatar, Particle and Scene
   Effects from the Library. The model adds timeline events with per-use
   overrides, and the draft's project gains the dependencies. Overrides are
   checked with the validator Save uses
   (`content_save_service.py` L593-636). The preview shows them through the
   creator's sandbox entries (R5.3), and Save records the dependencies
   (R7.3). The shared guidance gains the skill's rules for effects in a
   Gesture.
3. Journey additions: a batch with one failing item saves the others; a
   draft with an effect saves with its dependency.

Manual check (G1): one batch of three, at most ten runs.

Records. As built:

- **Batches (R7.4).** On the Generate page a write pass may answer with a
  plan of 2 to 10 items (`plan_batch`), each with a brief. Every item gets
  its own draft, passes, checks and status, two at a time, inside the one
  run its conversation holds. An item that fails does not stop the others;
  a failure every item would meet (an expired sign-in, a usage limit) ends
  the run. Stop keeps what was written and removes planned items never
  written. Token use and cost add up over the batch. The creator panel never
  plans a batch.
- **Bounds (T7).** At most 10 items, 2 provider streams at once, 408 model
  responses (8 for planning and 8 for each of an item's five passes) and 60
  minutes for the items, after which the run ends as a stopped run with
  `generation_batch_time_limit`. Every bound of a single draft still holds.
- **The page.** Each planned item shows as a card with its brief, kind and
  step. The person saves selected drafts or all of them, one after another,
  with failures reported per card and a summary. A batch item can be
  discarded during the run, and is then spent no further model request.
- **Effects on the timeline (R7.3, R5.3).** For a Gesture draft on the
  Generate page the assistant can list and read portable Avatar, Particle
  and Scene Effects (`list_effects`, `read_effect`) and place up to 24
  events that use them, with per-use overrides. An event must name an effect
  the run listed or read, or one the draft already depends on, by the field
  its kind uses and no other; overrides pass the validator Save uses; the
  server derives the draft's dependencies. Sounds are never placed. The
  preview shows the effects through the creator's sandbox entries, Save
  records the dependencies, and a draft whose effect has left the Library
  says so and cannot be saved until revised.
- **What a model provider now also receives.** Names, short descriptions
  and the overridable parts of portable Library effects, as tagged data.
  Non-portable effects are never read.
- **A draft's name is one the Library will save.** Names the assistant
  writes are held to the catalog's entry-name rule on every tool path.
- **Scope choices.** Reactions and the creator panel place no effects in
  this phase: the Reaction guidance has no rules for them, and the panel
  keeps an item's own events off the request and puts them back.
- **Contract.** No version change: the new stream events are outside
  OpenAPI.

Threat model changes: T7 gains the batch bounds above. T4 and T10 now cover
effect names, descriptions and definitions from the owner's Library, which
may be written by other people and reach a model only as tagged, escaped
data. T2's fixed tool list gains `plan_batch`, `list_effects` and
`read_effect`.

For later phases and the owner:

- Effects for Reactions need guidance the owner approves (G7).
- An alias a draft keeps can differ from what a later run's `read_effect`
  describes after the Library gains a second effect of the same name
  (P6-R1-F4); no wrong item is resolved.
- A page run reads three more typed lists from the catalog at its start;
  the cost was not measured.

Check record, on working tree `d1ae3c817159fd0e742a652f0aa746c1bc9a5852`,
each rerun by the checks reviewer with the same result:

| Check | Result |
| --- | --- |
| `uv run --no-sync pytest -q -p no:cacheprovider tests/test_generation_*.py` with the guidance, packaging, boundary, inventory, OpenAPI export, clip and `test_content_save*.py` files | 1,230 passed |
| The generation test files with two workers, three times; `tests/test_generation_batch.py` twenty times in a row | 770 passed each time; 20 of 20 |
| `ruff check`; `ruff format --check src/backend/animama tests scripts`; `mypy src/backend/animama tests`; the import boundary; the CI policy tests; `check_source.py` | Clean; 979 files; no forbidden edge; 143 OK; every file covered (the format check by the coordinator only) |
| From `src/frontend`: `pnpm openapi-ts:check`; `packages:build`, `packages:check`, `packages:test`; `pnpm web:test` through the heavy slot; `pnpm check`; `pnpm web:lint`; `pnpm prettier:check`; `pnpm e2e:check:source` | Current; exit 0; 747 files and 7,302 tests passed; clean (the Prettier check by the coordinator only) |
| `pnpm e2e:test:fast` on a disposable built stack, on this tree and on the tree before the repair | 45 of 45 both times, with the two new journeys (a batch whose second item fails, and a draft saved with an effect) |

The checks reviewer also confirmed by mutation, on an export of the tree,
that raising the concurrency to three, accepting an effect the run never
listed, reading a non-portable effect, dropping the name rule and dropping
the override check each fail a test; that the override validator is the
save path's own function object; and what the page's tests for Save all,
the frame-request queue and per-draft run state assert.

Not run: the full pre-push suite, the `@complete-anima` journeys, a browser
look, a live model on a batch or with effects (G1), and the package-set
`compare`.

#### Code Review #1 Findings

Independent review at the high-risk tier of working tree
`61a867004e8d6949efbdef309008d9b385dddc05` against `b02b2cab4`. Result:
blocked by F1 and F2.

| ID | Kind | Finding |
| --- | --- | --- |
| P6-R1-F1 | Required | A batch item the person discarded while it waited still got its write pass, up to eight model responses each. |
| P6-R1-F2 | Required | An effect event could carry a second alias field the backend ignored and the page read, so the page and the backend disagreed about the draft's effect. |
| P6-R1-F3 | Optional | With the Library unreadable, an event of another kind could be added under an alias the draft kept. |
| P6-R1-F4 | Optional | An alias a draft keeps can differ from what a later run's `read_effect` describes after the Library changes. |
| P6-R1-F5 | Optional | A planned item not yet listed counted as finished in the progress line. |
| P6-R1-F6 | Optional | A failure every item would meet was reported per item, with no run failure and so no sign-in or usage action. |

The implementer also reported that a draft's name was not held to the
Library's save rule, so a draft named with punctuation could not be saved.

#### Code Review #1 Revisions

| ID | Disposition |
| --- | --- |
| P6-R1-F1 | Fixed: an item's draft is looked for before its first request and after each model response. |
| P6-R1-F2 | Fixed: an event may carry only the alias field of its kind. All 448 effect events in the Included content have that shape. |
| P6-R1-F3 | Fixed: the kept dependency's kind is checked. |
| P6-R1-F4 | Not acted on: no wrong item is resolved. |
| P6-R1-F5 | Fixed. |
| P6-R1-F6 | Fixed: such a failure ends the batch as a failed run. |
| Name rule | Fixed by the coordinator's instruction: names the assistant writes pass the save path's own check. Seven Included Gesture names (for example "Chef's Kiss") would not, because Save refuses them for a Local item; that rule is the Library's and is left for the owner. |

#### Code Review #2 Findings

Targeted recheck of working tree `d1ae3c817159fd0e742a652f0aa746c1bc9a5852`,
with the independent checks rerun above. Result: pass. One repair round of
the two allowed was used.

| ID | Kind | Finding |
| --- | --- | --- |
| P6-R2-F1 | Optional | A rate limit ends a whole batch on the first refusal on the Anthropic and ChatGPT plan routes, which do not retry. |
| P6-R2-F2 | Optional | After a failure that ends a batch with no draft kept, the notice offers no Try again. |

#### Code Review #2 Revisions

Both are carried into Phase 7's changes: a rate limit becomes an item's own
failure, and Try again is offered when a failed batch kept no draft.

Phase commit: this commit (`feat(generate)[p6]`).

### Phase 7: References and presets

Review tier: high risk (file deletion and licensing).

Requirements: R8.1 to R8.6; check C3.

Steps:

1. Library Gestures as references (R8.1), with the existing Library picker.
   A chosen Gesture is a starting point (its clip becomes the draft's first
   version) or an example of the feel. Non-portable items are absent from the
   picker and refused by the service (T4).
2. Reference images (R8.2) through chat image input's upload and stored copy,
   with its limits. A table links a conversation to its image files.
   Discarding a conversation deletes the images only it uses, and deleting a
   chat spares an image a conversation still uses. Both rules are repository
   queries; the shared port keeps its signature.
3. C3, then R8.3. Sample frames from a short video in the page and send them
   as one strip through the same path. A bounded live trial (G1) shows
   whether a model reads the motion. The owner then keeps R8.3 or defers it
   by a recorded decision (G5).
4. Prompt starters (R8.4) and named style presets (R8.5): localised lists in
   the page. A preset is stored on the conversation and added to the
   instructions.
5. Inspirations (R8.6): images and short loops rendered from Included
   content, the person's own image files, and curated outside images. Every
   shipped item has a licence entry that permits redistribution, checked by a
   test. Where shipped inspirations live, and which inventory holds their
   entries, is decided here with the owner (G7).

Tests: the deletion rules in both directions; a non-portable reference is
refused; an image reaches the request only for a model that accepts images;
a starter fills the field; a preset stays selected; the inspirations licence
check.

The second pull request (Phases 4 to 7) follows.

Records. As built:

- **Library Gestures as references (R8.1).** On the Generate page a request
  may name one Gesture as its starting point and up to three as examples of
  the feel, chosen with the Library picker. A starting point is for a new
  Gesture only: its clip, without its effects and sounds, is copied as
  "<name> 2" with a fresh Selector ID, the assistant revises the copy, and
  the copy and the revision are stored together as two versions, so Restore
  returns to the Gesture as it was. A run that fails or asks questions
  stores nothing. Examples go to the model as data on write, revise and
  batch-item passes, at most 32 KiB each and 64 KiB together, and never
  become the draft. A non-portable item is absent from the pickers and
  refused by the service before any of its bytes are opened
  (`422 generation_reference_refused`, with a reason).
- **Reference images (R8.2).** Up to four images per request, uploaded and
  stored as chat images are, with chat's limits. Table
  `generation_reference_images` (revision `reference_images_20261127`, file
  `0005_generation_reference_images.py`) links a conversation to its images.
  Discarding a conversation deletes the images no other conversation and no
  chat message uses, and the confirmation says so; deleting a chat or an
  Anima spares an image a conversation still uses. Images reach a model
  only when it accepts images, as image parts on write, revise and
  batch-item passes, without file names or ids. On a text-only model
  nothing is read or sent and the page says the images were not used. A
  turn records whether a request carried its images. When the upload store
  cannot be reached, a run with images is refused with
  `503 uploads_unavailable` and a discard keeps the images in the Library.
- **Video frames (R8.3, C3), behind a switch.** The page samples up to
  eight frames from a local video of at most 20 seconds and uploads them as
  one image strip, marked as frames so the instructions can say what it is.
  The video never leaves the page. The control shows only in a development
  build with `VITE_ENABLE_GENERATE_VIDEO_REFERENCES=true`; a built app never
  offers it. The owner keeps or defers the feature after the trial (G5).
- **Starters and style presets (R8.4, R8.5).** Six prompt starters fill the
  request field. Five named style presets are stored on the conversation by
  id (`PUT /v1/generation/conversations/{id}/style-preset`) and each adds
  one fixed sentence from the backend's list to every pass's instructions.
  The page never sends a preset's text.
- **Inspirations (R8.6).** A dialog with the starters, eight Included
  Gestures drawn on the Included Avatars at run time (choosing one adds it
  as an example) and the person's own images. No image or loop is shipped.
  Curated outside items, when the owner approves any (G7), go in
  `ui/generate/inspirations/curated/` with entries in
  `curatedInspirations.ts` and the licence record; a test fails on a file
  without an entry that permits redistribution.
- **Carried from Phase 6.** A rate limit fails one batch item, not the
  batch. Try again is offered after a failed batch that kept no draft.
- **Also fixed.** A Reaction request that was asked questions is now
  answered as a Reaction without a reload (the fault predates this phase).
- **Scope choices.** References, style, starters and inspirations are on
  the Generate page only. Images ride on the request they were attached to
  and are not resent by later requests.
- **Contract.** No version change: `local-http` 28.0.0 and
  `runtime-contracts` 0.28.0 are this pull request's own, not yet on `main`.

Threat model changes. T3: a caller now also supplies ids of Library
Gestures, ids of its own uploaded images with a kind label, and a style
preset id; the backend reads each itself and the preset sentence is its
own. T4: a non-portable item is refused before any byte is opened and a
non-clip is refused; reference images are the stored copies without
metadata, sent only to the chosen model's provider and only to a model that
accepts images; the video file and the Inspirations stills never leave the
page. T7: three examples (32 KiB each, 64 KiB together); four images on up
to eleven authoring passes of a batch; a starting point writes one draft
and no batch, its clip under the 2 MiB clip cap as a creator's document is
(P7-R1-F10); a preset sentence of at most 240 characters. T10 now covers
Library Gesture names, descriptions and clip labels, which reach a model
only as tagged, escaped data, and words inside a reference image, which
cannot be escaped and are only declared not to be instructions. T1: a
starting clip passes the model-clip validation; an example is never loaded
or saved.

For later phases and the owner:

- **Outside this repository.** The shared chat and Anima delete query now
  reads `generation_reference_images`. The hosted composition is unaffected
  today because it replaces user-file processing; a composition that runs
  this query needs revision `reference_images_20261127` applied
  (P7-R1-F9). No Cloud change is made here.
- The video trial needs the variable in the Vite service's environment
  (`src/frontend/web/.env.development.local`, ignored); the development
  Compose file does not pass it through. The real video decode
  (`videoFrameSource.ts`) has no test (P7-R1-F12).
- A name the Library would not save (seven Included Gesture names) keeps
  only its plain characters in a starting point's copy.
- An image picked from the person's own files and used by nothing else is
  deleted with the conversation, as chat does.

Check record, on working tree `074a497b10d7b8477c46975a6411f8c7cae2c871`,
each rerun by the checks reviewer with the same result:

| Check | Result |
| --- | --- |
| `uv run --no-sync pytest -q -p no:cacheprovider tests/test_generation_*.py` with the guidance, packaging, boundary, inventory, OpenAPI export, fresh-install, chat delete, chat image, user-file and clip files | 1,481 passed |
| The references and batch test files five times in a row, and once with two workers | 113 passed each time |
| `ruff check`; `ruff format --check src/backend/animama tests scripts`; `mypy src/backend/animama tests`; the import boundary; the CI policy tests; `check_source.py` | Clean; 983 files; no forbidden edge; 143 OK; every file covered (the format check by the coordinator only) |
| From `src/frontend`: `pnpm openapi-ts:check`; `pnpm packages:build`; `pnpm web:test` through the heavy slot; `pnpm check`; `pnpm web:lint`; `pnpm prettier:check`; `pnpm e2e:check:source` | Current; exit 0; 756 files and 7,431 tests passed; clean (the Prettier check by the coordinator only) |
| `pnpm e2e:test:fast` on a disposable built stack | 47 of 47 on the tree before the repair (`8c1040e6…`), with the two new journeys (a Library Gesture as the starting point, a reference image). 46 of 47 on the repaired tree `728b03f2…`: every Generate journey passed, and "Library keeps Included files between visits" failed, the flake that also fails on `main`. Not rerun after the one-sentence wording change that followed. |

The checks reviewer also confirmed by mutation, on an export of the tree,
that each of these fails a test: reading a non-portable reference; a chat
delete that ignores a conversation's link; a discard that ignores another
conversation's link or a chat message's attachment; sending an image to a
model that takes none; counting images as sent under the deterministic
author; storing a starting point's two versions in two commits; accepting a
preset id off the list or a caller's sentence; a rate limit ending a whole
batch; and a changed column or cascade in the new revision. One mutation
survived: loosening the request schema's pattern for a preset id changes
no result, because the service's list refuses the id either way.

Not run: the full pre-push suite, the `@complete-anima` journeys, a browser
look at the new interface, a live model with references or a video strip
(G1, C3), and the package-set `compare`.

#### Code Review #1 Findings

Independent review at the high-risk tier of working tree
`8c1040e6e0cc5ca6b7d84cfcd4771206ac3a6e14` against `948640c0c`. Result:
blocked by F1. No authorization, ownership, migration or prompt-injection
defect was found.

| ID | Kind | Finding |
| --- | --- | --- |
| P7-R1-F1 | Required | Discarding a conversation deletes its reference images, including one the person kept in the Library, and the confirmation did not say so. |
| P7-R1-F2 | Optional | A starting point's copy and its revision were two commits, so a Stop between them kept an unrevised copy. |
| P7-R1-F3 | Optional | The cached list of the person's files was not refreshed after a discard that deleted images. |
| P7-R1-F4 | Optional | Putting an unsent request back uploaded each image again and left the first upload in the Library. |
| P7-R1-F5 | Optional | The tests for an absent upload store used a state the app never produces; the real refusal was undocumented and the discard's log line claimed a removal that had not happened. |
| P7-R1-F6 | Optional | A port method and a constant that only tests used. |
| P7-R1-F7 | Optional | A turn recorded its images as sent before any request, and under the deterministic author. |
| P7-R1-F8 | Optional | Questions answered without a reload lost the request's kind, so a Reaction was written as a Gesture (predates this phase). |
| P7-R1-F9 | Optional | The shared chat-delete query now needs the new table wherever it runs. |
| P7-R1-F10 | Optional | A starting point's clip is bounded only by the clip cap. |
| P7-R1-F11 | Optional | The style select was disabled while saving and could lose keyboard focus. |
| P7-R1-F12 | Optional | The real video decode has no test. |
| P7-R1-F13 | Optional | ADR 0041's list of what the page sends was out of date. |

#### Code Review #1 Revisions

| ID | Disposition |
| --- | --- |
| P7-R1-F1 | Fixed: the confirmation in five locales names the images, as chat's does. |
| P7-R1-F2 | Fixed: one service call stores both versions in one transaction. |
| P7-R1-F3 | Fixed. |
| P7-R1-F4 | Fixed: an image is put back by the id it already has. |
| P7-R1-F5 | Fixed: a run answers `503 uploads_unavailable` as the store does, documented and worded on the page; the discard logs what became of its images; both real paths are tested. |
| P7-R1-F6 | Fixed: the method is removed and the sentence bound is enforced where the presets are defined. |
| P7-R1-F7 | Fixed: a turn's images count as sent from the first request that carries them. |
| P7-R1-F8 | Fixed. |
| P7-R1-F9 | Recorded above for the owner; no change in this repository's scope. |
| P7-R1-F10 | Not acted on: the bound is the one a creator's document has; stated under T7 above. |
| P7-R1-F11 | Fixed: the select stays enabled and ignores a second choice while saving. |
| P7-R1-F12 | Not acted on: the control exists only for the trial. |
| P7-R1-F13 | Fixed. |

#### Code Review #2 Findings

Targeted recheck of working tree `728b03f2b857a340e7bf5594a2a87d7936a3adc8`.
Result: pass. One repair round of the two allowed was used.

| ID | Kind | Finding |
| --- | --- | --- |
| P7-R2-F1 | Optional | The note on a turn whose images were not sent said the model could not look at them, which is not the reason for a run that failed before its first request. |
| P7-R2-F2 | Optional | A discard reads its orphaned files a second time only to log a count. |

#### Code Review #2 Revisions

| ID | Disposition |
| --- | --- |
| P7-R2-F1 | Fixed by the coordinator: the note reads "These images were not sent to the model." in five locales. The checks reviewer confirmed on tree `074a497b…` that this is the only change after the recheck, that it is true in every case the note shows, and that the translations agree. |
| P7-R2-F2 | Not acted on. |

Phase commit: this commit (`feat(generate)[p7]`).

### Phase 8: The connector

Review tier: high risk (request admission, and a boundary to an outside
process).

Requirements: R9.1 to R9.3; check C4. Threats T3 and T9.

This phase is planned in outline. Its design is fixed only after a spike and
the owner's review (G6), because it changes ADR 0002's admission.

Status on 2026-12-14: all three steps are done and recorded below. The
owner approved the design as proposed at G6, D21 to D32, on 2026-12-13. The
build followed the build order, was reviewed at the high-risk tier and is
committed on `feat/in-app-generation-phase-8`. Open: the live trials in the
owner's own Claude clients (G6 item 8), the full pre-push suite (G3), and
the decisions under "For later phases and the owner" below.

1. Spike (C4), against the clients' current documentation and a real
   install: how Claude Desktop and Claude Code reach a local connector today;
   whether a tool's image result is shown to the model; how an outside
   client reaches the backend in the desktop app and in a self-hosted stack.
2. Candidate design, to confirm or replace: a connector that offers the
   authoring tools (create and revise a draft, read it, run checks, get
   frames, read an example) over the Model Context Protocol. It is admitted
   only on its own path with a token created by pairing from the Generate
   page and stored hashed, and it is revocable. The open Generate page runs
   the checks and frames for its drafts and lists them by polling. The
   connector never starts a model request.
3. After G6: the admission rule with its negative tests, the pairing
   interface, the tools on Phase 2's service, the instructions shown to the
   person, and an ADR or an amendment to ADR 0002.

#### Spike record (C4), 2026-12-13

Read on 2026-12-13, first-hand unless marked:

- Claude Code's MCP reference, `code.claude.com/docs/en/mcp`.
- Claude's connector pages under `claude.com/docs/connectors`:
  `custom/add-unlisted`, `building/index` and `building/mcpb`.
- The vision limits, `platform.claude.com/docs/en/build-with-claude/vision`.
- Anthropic's page on authentication and other products,
  `code.claude.com/docs/en/legal-and-compliance`.
- Revision 2026-07-28 of the Model Context Protocol (MCP) specification:
  transports, Streamable HTTP, authorization, tools and its changelog.

*Agent* marks a page a research agent read and this spike did not read
again. *Lite* marks what the Animama lite work (#980) saw with real clients
between 2026-12-02 and 2026-12-12; its record is Phase 8 of its own plan, on
branches that are not merged yet.

No signed-in Claude client ran in this spike. A live trial spends a Claude
subscription and drives the owner's apps, so it waits for his go-ahead (G6,
item 8).

**How a client reaches a connector on the same computer**

| Client | Way in | Evidence |
| --- | --- | --- |
| Claude Code: the terminal, the editor extensions and the desktop app's Code tab | An HTTP server by address with a fixed header: `claude mcp add --transport http <name> <url> --header "Authorization: Bearer <token>"`, or a JSON entry with `type`, `url` and `headers`. HTTP is the recommended transport and SSE is deprecated. A configured `Authorization` header is the server's credential, and the client then starts no OAuth sign-in. A stdio command also works. | The reference. It shows no `http://127.0.0.1` address and states no rule against one. Lite's entry of that form, with a bearer header, loaded and was called in real Code tab sessions (*lite*). The header's value is kept as written in the person's `~/.claude.json`, mode 0600 (*lite*, from a scratch configuration). |
| The Claude desktop app's conversations | A local stdio process only. Either a desktop extension (`.mcpb`) that the person installs from a file, whose server runs on their computer on the app's own Node; or a `command` entry in `claude_desktop_config.json`, a developer path that needs a runtime on the computer. No page documents an entry by address in that file. | The connector pages. An extension's process can call `127.0.0.1`: lite's unsigned extension, a small bridge to its loopback HTTP entry point, was installed by the owner and delivered Claude's calls (*lite*). An extension's `sensitive` setting is kept in the operating system's secure storage (*agent*). |
| A connector added by address on the claude.ai side, in any Claude client | It cannot reach a loopback address. Claude connects from Anthropic's infrastructure and needs the server on the public internet at port 443. | The connector pages. A host name that resolves to a loopback or private address is refused before any request (*agent*). The documented way round is a public tunnel, which Animama must not ask for. |
| Other agent clients | Codex CLI, Gemini CLI, Cursor and VS Code each take an HTTP server by address with request headers, in their own configuration file (*agent*). | Lite connected the ChatGPT desktop app's Codex and pi to its loopback HTTP entry point with a bearer token (*lite*). |

Also read, and bearing on the design:

- **Tools are found by search.** Claude Code keeps a connected server's
  tools out of the model's context until it searches for them. It cuts the
  server's instructions and an upfront description at 4,096 characters, and
  a description loaded by search at 16,384. The Claude app's conversations
  defer tools the same way, which kept lite's unprompted tool from being
  called (*lite*). Here the person asks for the tools by name.
- **Limits on a result.** In Claude Code a tool result is at most 25,000
  tokens unless the person raises `MAX_MCP_OUTPUT_TOKENS`, which also binds
  image results; a text result over 50,000 characters is saved to a file
  instead of shown; and an HTTP server has 60 seconds to start answering a
  request. For claude.ai and the desktop app the figures are about 150,000
  characters a result and 240 seconds a call, stated for connectors by
  address.
- **The guidance is larger than one result.** The shared authoring guidance
  is about 62 KB in ten files, so a tool hands it out in parts.
- **The protocol changed.** Revision 2026-07-28 removes the `initialize`
  handshake and sessions, makes `server/discover` mandatory, adds a result
  type to every result and requires version and method headers on each
  `POST`. Claude asks `server/discover` first and falls back to
  `initialize`, and Anthropic's pages say to serve both from one endpoint
  (*agent*). Lite's entry point answers only the handshake and served
  Claude Code 2.1.312, the Claude app through its bridge, Codex and pi in
  December 2026 (*lite*).
- **The specification's rules for a local HTTP server.** It must validate
  `Origin` on every connection, against DNS rebinding from a website; it
  should listen on `127.0.0.1` only, and should authenticate every
  connection. The specification's own authorization (OAuth) is optional. A
  fixed bearer token is outside it and not forbidden.
- **Anthropic's terms, read again.** A third-party developer may not offer
  a Claude sign-in in its own application or send requests through a
  person's plan credentials, and may not collect or pass on those
  credentials. Nothing there stops a person from using their own unmodified
  Claude client with their own plan. The connector fits: Animama neither
  signs in nor sends anything to Anthropic, and the person's client calls a
  local tool server. The same page forbids the Claude Code and Anthropic
  names as part of another product's or feature's name, so this feature is
  not named after them; its instructions may name the clients in plain
  text.

**Is an image a tool returns shown to the model?**

- **Claude Code: yes, as documented.** Of a PNG, JPEG, GIF or WebP image
  that an MCP tool returns, the reference says "Claude sees the image inline
  in the conversation". The copy may be scaled down or compressed to the
  model's limits, and the token limit above applies.
- **The Claude app's conversations: documented for connectors by address
  only.** The page for server authors lists image-based tool results among
  what Claude takes from a server. No page says it of a desktop extension,
  or says whether an image's bytes count toward the 150,000 characters.
- **What a model receives.** Claude 4.7 and later models take an image of
  up to 2,576 pixels on its long edge and 4,784 visual tokens before they
  scale it; earlier models 1,568 pixels and 1,568 tokens. An image costs
  ⌈width / 28⌉ × ⌈height / 28⌉ visual tokens.
- **The review sheet.** A sheet is 944 × 2,008 pixels, 2,448 visual tokens:
  a Claude 4.7 or later model takes it whole, and an earlier model scales it
  to about 737 × 1,568, tiles of 172 × 258. Half a sheet (three rows, 944 ×
  1,018, 1,258 tokens) is scaled by neither. As JPEG a sheet is 0.17 to
  0.19 MB, about 240,000 characters once encoded for a tool result, and
  half a sheet about 120,000.
- **For PT-F7** (a key-based Claude model in the app): the same limits mean
  current Claude models are sent the sheet unscaled.
- **Not exercised.** No image was returned to a real Claude client, here or
  by lite, whose tools return text.

**How an outside client reaches the backend**

- **The desktop app.** FastAPI listens at `http://127.0.0.1:<port>`. The
  port is saved (`gatewayPort`), and an occupied port opens recovery instead
  of moving, so an address given to a client stays valid. Every product
  request needs the launch's renderer cookie, and a change without `Origin`
  is refused, so no outside process is admitted today. The backend runs
  only while the app runs.
- **A built self-hosted stack.** FastAPI is published at
  `127.0.0.1:${WEB_SERVER_PORT:-8000}` and expects the configured `Host`,
  `localhost:8000` by default. A local program that sends the page's
  headers is admitted as the owner, which ADR 0002 accepts. A request with
  no `Origin` to a path outside `/v1` passes the browser rule as it stands,
  so a connector's path has to be taken out of that rule, not added beside
  it.
- **A development stack.** Vite publishes the port and forwards a closed
  list of paths, which the connector's path has to join. A named stack's
  origin is `http://<name>.localhost:<port>`, a name browsers resolve and
  other programs may not. Admission already derives `127.0.0.1:<port>` for
  such an installation, for the return from the ChatGPT sign-in
  (`sign_in_return_authority`).
- **Remote self-hosting.** The origin is the operator's own TLS and
  authentication boundary, not loopback. A client would have to pass that
  boundary; nothing in this phase reaches it.
- **Containers.** The caller's address is the bridge's there, so it cannot
  be the test. The port is published on loopback only.
- **The page.** Checks run in a worker, and review sheets are drawn
  off-screen without waiting for an animation frame; in Phase 3's live check
  they were drawn while the page was not displayed. A hidden or minimised
  window was never verified (it was left to G8), and with a connector the
  app's window is normally behind the client's.
- **Dependencies and records.** The official `mcp` Python SDK (1.30.0) is
  already locked, as a dependency of the Agents SDK. ADR numbers 0042 and
  0043 are taken on `main`; the next is 0044.

What this settles for C4:

- The connector is a local HTTP endpoint that speaks MCP and takes a bearer
  token. Claude Code, with the desktop app's Code tab, connects to it
  directly. A Claude conversation needs a desktop extension as a bridge. A
  connector on the claude.ai side is not an option.
- Claude Code shows a tool's image to its model. For a Claude conversation
  through an extension that is documented only by analogy, so it takes the
  live check.
- Pairing fits ADR 0002 as a third kind of admitted request, beside the
  page's and the desktop's private controls: its own path and its own
  credential, with nothing else opened.

Not verified: an image result in any real Claude client, and whether a
Claude model reads the sheet through one; the install of an extension for
this connector in the current Claude app; the page's checks and sheets
while its window is hidden or minimised; Windows; whether the Claude app's
stdio client opens with `server/discover`.

#### Design (approved at G6 on 2026-12-13)

A person pairs a client from the Generate page and is given an address and
a token. Their client's model then authors with eight tools: it reads
Animama's authoring guidance, writes a draft, asks for the checks and the
review frames, and revises. The backend validates and stores each draft and
starts no model request. The open Generate page checks the drafts and draws
the frames, as it does for the in-app assistant, and lists them for the
person to preview, save or discard.

```text
Claude Code, Code tab, other clients ── HTTP, bearer token ──┐
Claude conversation ── stdio ── extension (a bridge) ── HTTP ─┤
                                                              ▼
              POST http://127.0.0.1:<port>/connector/mcp   (FastAPI)
                admitted by token, on this path only
                tools on app/generation; no model request
                                                              ▲
Generate page ── long poll: drafts to check, frames wanted ───┘
  checks in its worker, frames on its preview renderer, the draft list
```

The owner approved each decision below as proposed. The outline's own
points are confirmed by the spike: a token from pairing that is stored
hashed and can be revoked, a path of its own, the page checking by polling,
and no model request. D21 to D32 add what the outline left open.

- **D21. One endpoint in the backend, speaking MCP over HTTP.**
  `POST /connector/mcp`, in a router only the local composition mounts,
  inventoried as `_excluded("content_generation", …)`. One JSON-RPC message
  comes in and one JSON object goes out: no stream, no session and no
  `GET`. It answers the handshake that clients send today (`initialize`,
  its notification and `ping`) and revision 2026-07-28's form
  (`server/discover`, the headers, the result type), then `tools/list` and
  `tools/call`, and nothing else of the protocol. It lives in the backend,
  not in Electron, because a self-hosted stack has no Electron and the
  service and the tokens are the backend's. It is written by hand on the
  service, as lite's entry point is: one bounded route is easier to hold to
  the admission rule and the route inventory than the SDK's mounted
  application. The alternative is the `mcp` SDK, which would follow
  protocol revisions for us and brings its own sessions and streams.
- **D22. A third kind of admitted request.** The connector's path is
  admitted by a paired token and by nothing else, and the token opens
  nothing else. The rule and its negative tests follow this list.
- **D23. Pairing is the person's action on the Generate page.** A
  **Connections** dialog, reached from Model setup and from the page's
  header, creates a named connection and shows its address and token once.
  The token is 32 random bytes. The backend keeps its SHA-256 hash, the
  name, and when it was made and last used, in a new table
  (`generation_connections`, a revision after `reference_images_20261127`).
  **Revoke** deletes the row, and the next call is refused. The pairing
  routes are ordinary page routes under `/v1/generation`, so on the desktop
  app only the app's own window can pair.
- **D24. Eight authoring tools and nothing else.** They are listed below.
  None saves, deletes, restores, reads a file, or takes a path, a URL or a
  command.
- **D25. A client's drafts live in conversations of their own.** A
  conversation's scope gains a third kind, the connector with its
  connection. `create_draft` starts one unless it is given the id of one,
  and the Generate page lists them with its own, under the connection's
  name. Such a conversation takes no in-app run, so nothing the in-app
  assistant reads from the Library can enter a draft the client reads back
  (T13 below). The person previews, saves, discards, restores and opens a
  draft in its creator as on any conversation.
- **D26. The open Generate page checks and draws, fed by a long poll.**
  While the page is open it holds one request to a new route, which the
  backend answers when a connector draft waits for its checks, when a tool
  wants frames, or when a connector conversation changed. A held request is
  also how the backend knows the page is open. The page checks those drafts
  in its worker whichever conversation is on screen, uploads their reports
  and sheets through the existing routes, and refreshes its lists. A long
  poll needs no timer, which a hidden window slows. The page shows its
  workspace without an in-app model once a connection exists, with the
  request field off.
- **D27. Frames go out as images of the Included Avatars and are never
  stored.** `get_review_frames` asks the page through the store a run uses
  today, waits, and returns the sheets as JPEG images. The renderer takes
  no other Avatar and the tool takes no Avatar argument. Whether a sheet
  goes whole or as two halves is settled by the first live check.
- **D28. Only Animama's shipped text and the connection's own drafts go to
  the client.** The full list follows. A connection reads no draft it did
  not write, no Library item except the Included examples the guidance
  names, and nothing of the person's own Avatar. A check report leaves out
  the comparison with the chosen Avatar's expression names.
- **D29. Two set-ups.** An address with a header, for Claude Code (with the
  desktop app's Code tab) and any client that takes one. And a desktop
  extension for the Claude app's conversations: one small program with no
  secret inside, which the person installs from a file the app serves and
  gives one **connection code** (the address and the token, kept by Claude
  in the operating system's secure storage). The program passes
  conversations' calls to the endpoint and sends its token to a loopback
  address only.
- **D30. Fixed limits.** A request of at most 4 MiB. A clip of at most
  2 MiB and 60 seconds, as today. Ten drafts in a conversation, 50 unsaved
  drafts and 120 calls a minute for a connection, and five connections. A
  20-second wait for checks and for frames, under Claude Code's 60 seconds.
- **D31. Loopback installations only.** The connector exists where the
  installation's origin is loopback `http`: the desktop app and a
  self-hosted stack opened on the same computer. Its address is always
  `http://127.0.0.1:<port>`. Behind an operator's own boundary the path is
  absent and pairing says why.
- **D32. A new ADR 0044, and a note in ADR 0002.** The new record holds the
  decision, its alternatives (OAuth, a bridge alone, an open loopback path)
  and the consequences below. ADR 0002 gains one paragraph that names the
  third kind of request and points to it, and ADR 0041 a pointer.

**The admission rule (D22).** A request to `/connector/mcp` is judged by
this rule alone, and no other request is judged by it:

1. The installation offers it: its origin is loopback `http` (D31) and
   `content_generation` is on.
2. It is an HTTP `POST` to exactly that path, with `Host` exactly
   `127.0.0.1:<port>`.
3. It carries no `Origin`, `Sec-Fetch-Site` or `Sec-Fetch-Dest` header. A
   page always sends `Origin` with a `POST`, and a browser attaches the
   other two and cannot leave them out, so no page is admitted, even one
   that holds a token, and no answer carries a cross-origin header.
   Corrected after G6 and confirmed by the owner: as first approved, this
   item refused every `Sec-Fetch-*` header, but Node's own `fetch` sends
   `Sec-Fetch-Mode: cors` on every request, so that wording would have
   refused clients built on Node (Decision Log, 2026-12-13).
4. It carries one `Authorization: Bearer <token>` whose hash is a
   connection's, compared in constant time before the request reaches a
   route.
5. Its body is JSON of at most 4 MiB.
6. The desktop's renderer cookie is neither needed nor accepted here, and
   the token is neither needed nor accepted anywhere else. Every other path
   keeps today's rules unchanged.

Refusals: 421 for another `Host`; 403 for a page's headers; 401 without a
valid token, with no sign-in details, so that a client starts no sign-in;
405 for another method; 413 over the size; 503 while the runtime starts or
quiesces, as for the page. An admitted request acts as the installation
owner on the connector's route only.

On the desktop app this is the only way in for an outside process. On a
self-hosted stack a local program can already act as the owner by sending
the page's headers (ADR 0002), so the token keeps no such program out
there; it gives an agent client a narrower way in than that.

Negative tests, written before the rule:

- No token, a malformed header, two `Authorization` headers, an unknown
  token and a revoked one are refused. A token in the query or a cookie is
  not read.
- A valid token with any `Origin`, the app's own included, or with
  `Sec-Fetch-Site` or `Sec-Fetch-Dest` is refused. A request with only the
  headers Node's `fetch` adds is admitted.
- A valid token changes nothing on any other path: `/v1/generation/…`,
  another `/v1` route, `/_desktop/…` and an asset path answer as they do
  without it.
- The desktop's cookie without a token is refused on the connector's path.
- `Host` as `localhost:<port>`, a `*.localhost` name or any other name is
  refused.
- `GET`, `PUT`, `DELETE`, `OPTIONS` and a WebSocket upgrade are refused,
  and no answer has a cross-origin header.
- A body over the limit, a body that is not JSON and an unknown method or
  tool are refused.
- With an origin that is not loopback, and in the hosted composition, the
  path and the pairing routes do not exist.
- The token appears in no log line, no listing and no answer after the one
  that created it.
- No connector call builds a model client or makes a model request (T3).

**The tools (D24).**

| Tool | What it does | What it returns |
| --- | --- | --- |
| `get_authoring_guide` | Reads a part of Animama's packaged guidance for a Gesture or a Reaction: the clip format and joints, movement, hands, faces, and what each check means | Text, each part under the clients' limits; the first names the other parts and the examples |
| `read_example` | Reads one of the Included Gestures the guidance names: portable ones only, without timeline events | The clip |
| `create_draft` | Stores a new Gesture or Reaction draft: the clip with its name, AI description and Selector ID, and for a Reaction its emotion and intensity. It is validated as the assistant's `submit_draft` is, and may carry no timeline events | The draft's id, conversation and version; or the problems by path, with nothing stored |
| `revise_draft` | Changes one of the connection's drafts by JSON Pointer edits or a whole clip, as `edit_draft` does. The version before it is kept for **Restore** | The new version, or the problems |
| `read_draft` | Reads one of the connection's drafts | Its clip and details, its version and its status |
| `list_drafts` | Lists the connection's conversations and drafts | Ids, names and statuses |
| `check_draft` | Waits up to 20 seconds for the page's check report on the draft's current version | Failed checks and warnings, in the words a repair pass is given; or that the Generate page is not open |
| `get_review_frames` | Asks the page for the review sheets of the draft's current version | At most four JPEG images of the two Included Avatars; or that the page is not open, or that the draft does not load |

The six reading tools declare themselves read-only, and the two writing
tools declare that they destroy nothing. The server's instructions and each
tool's description say what to read first, inside 4,096 characters.

**What the person does.**

*Claude Code, in a terminal, an editor or the desktop app's Code tab:*

1. In Animama, open **Generate**, then **Connections**, and add a
   connection. Animama shows one command, once, with the address and the
   token filled in.
2. Run it in a terminal:

   ```bash
   claude mcp add --transport http animama \
     http://127.0.0.1:<port>/connector/mcp \
     --header "Authorization: Bearer <token>" --scope user
   ```

3. Start a new session and ask for a Gesture or a Reaction for Animama.
   Claude asks before it first uses a tool, unless the session allows it.
4. Keep Animama's Generate page open, for the checks, the frames and the
   draft list. Save there.

*A conversation in the Claude desktop app:*

1. In **Connections**, add a connection for the Claude app. Animama shows a
   connection code, once, and hands over the extension file.
2. In Claude, open the Extensions page in Settings, install the file, paste
   the code into its one setting and confirm.
3. Ask in a conversation, and allow the tools when Claude asks.

A conversation that Claude runs in its cloud does not see a local
extension, and an organization can block installs from a file; the
instructions say both. *Another client:* the address and the header
`Authorization: Bearer <token>`, wherever that client takes an HTTP MCP
server. To end a connection the person chooses **Revoke** in Animama and
removes the entry or the extension in the client.

**What reaches Anthropic.** Through the person's client, to the provider
that client uses, under the person's own agreement with it. For a Claude
subscription that is Anthropic:

1. The tools' names and descriptions and the server's instructions.
2. Animama's packaged authoring guidance, the text the in-app assistant
   sends to its own provider. Its faces and Reaction files still wait for
   the owner at G7.
3. The Included example Gestures the guidance names.
4. The connection's own drafts as stored, their validation problems and
   their check reports: categories, joints and numbers measured on the two
   Included Avatars.
5. Review frames of those drafts, drawn on the two Included Avatars.
6. Ids, names, versions and statuses of the connection's own drafts and
   conversations.

Never: the person's own Avatar in any form (no image, no expression or
blendshape name, no comparison against it); Library content other than
those examples; the in-app assistant's conversations, drafts and reference
images; chats, memory and the profile; settings, model connections and
keys; files, paths and logs.

From the client Animama receives tool calls and nothing more. It never sees
the person's Claude credentials, their prompts or the client's conversation
(R9.2).

**When the page is closed.**

- **Animama is not running.** The client cannot connect, and its tools fail
  or are absent. Nothing is queued anywhere.
- **Animama runs and the Generate page is not open.** The guide, the
  examples and writing, reading and listing drafts all work. A new or
  revised draft is stored as waiting for its checks. `check_draft` and
  `get_review_frames` answer at once that the Generate page is not open and
  ask the model to tell the person. When the page is next opened it checks
  the waiting drafts, as it already does for a draft a stopped run left
  unchecked, and they appear in its list.
- **The page is open and its window is hidden.** This is meant to work, and
  is the first thing the build proves. If frames cannot be drawn while
  hidden, the frames tool asks for the page to be brought to the front.
- **The page closes during a wait.** The wait ends at its limit with the
  same answer.

Nothing a client does saves an item, and an unsaved draft stays until the
person discards it or its conversation (R3.5, R9.3).

**Threat model changes.** T9 is revised and T11 to T15 are added in the
table at the top of this plan.

T1 covers a client's draft as it covers a model's: validated on the server
at each write, and again by the page before it plays. T6 covers the page's
reports and frames for those drafts. T8 holds: the hosted composition has
none of this.

**Build order** (step 3 of this phase, tests first):

1. Two proofs. The page checks a draft and draws its sheets while its
   window is hidden or minimised: in a headed browser on a disposable built
   stack, then in the desktop app with the owner's go-ahead. And, with his
   go-ahead, a stand-in server returns one real sheet in a Code tab session
   and in a Claude conversation, whole and in halves, and the model says
   what it sees.
2. The admission rule with its negative tests, and the Vite proxy entry.
3. The connections table and the connector scope.
4. The endpoint and the tools on `app/generation/`, with their limits.
5. The pairing routes and the page's long-poll route, the inventory and the
   contract (`local-http` 30.0.0 and `runtime-contracts` 0.30.0, or the
   next free).
6. The page: the Connections dialog, the workspace without an in-app
   model, the loop that feeds the draft worker, and connector conversations
   in the list.
7. The desktop extension, if D29 stands: its program, manifest and build,
   with licence entries.
8. Records: ADR 0044 with the notes in ADR 0002 and ADR 0041, the feature
   page, the local HTTP and API pages, the glossary and the localised
   instructions.
9. A journey in which a scripted client with no model pairs, creates a
   draft that appears in the page's list and is checked, receives its
   frames, and is refused once revoked.
10. The owner's check in each real client, within a number of requests he
    sets.

Completion: the spec's criterion for a paired client holds, and the
negative tests pass. Recovery: **Revoke** for one connection; reverting the
phase leaves an unused table and removes the path.

#### What G6 asked the owner to decide

The owner approved all ten as proposed on 2026-12-13.

1. **The admission change (D22, D31) and its record (D32).** A path
   admitted by token for outside clients, on loopback installations only,
   recorded as ADR 0044 with a note in ADR 0002. With it, the consequences
   in T14, and that on a self-hosted stack the token narrows a client's
   reach without keeping other local programs out.
2. **Where the endpoint lives and how it is written (D21):** in the
   backend, by hand; or on the `mcp` SDK.
3. **The tools and their reach (D24, D28).** The eight tools; a
   connection's own drafts only; no Library Gestures, effects or images as
   references; no expression names of the person's own Avatar, so a client
   keys the faces every Avatar plays and not one Avatar's own shapes
   (R3.7); Reactions included; a batch is several drafts.
4. **What leaves the machine (D27, D28):** the six items above, with the
   packaged guidance and frames of the Included Avatars among them.
5. **Conversations (D25).** A client's drafts sit in their own
   conversations on the Generate page, which take no in-app run. The person
   revises them through the client, or in a creator after **Save** or
   **Open in creator**.
6. **The page's part (D26).** Nothing is checked until the Generate page is
   open, and the tools say so. The page shows its workspace without an
   in-app model once a connection exists.
7. **Clients in this phase (D29):** the address with a header and the
   desktop extension; or the first alone, with the extension to follow. The
   extension is unsigned unless he wants it signed, and its install in the
   real app is his.
8. **Live trials that spend a Claude subscription or drive his apps:** the
   image check and the hidden-window check of build step 1, and the check
   in each client at the end, each within a number of requests he sets.
9. **The limits (D30).**
10. **Authorization of step 3,** the build.

Records: the spike and the candidate design above were committed as a
documentation change on branch `feat/in-app-generation-phase-8`, cut from
`8155045fa`, before any code. The build's record and its review follow.

#### Build record (step 3), 2026-12-13 and 2026-12-14

Built on branch `feat/in-app-generation-phase-8` from `61ca4e8e1` (the
design as approved), in the order the design set. As built:

- **Admission (D22, D31).** `LocalHTTPAdmission` routes every path under
  `/connector` to one rule before the page's Host rule. In order: 404
  unless the composition offers the connector, the path is exactly
  `/connector/mcp` and the scope is HTTP; 421 unless Host is exactly
  `127.0.0.1:<port>`; 403 when the request carries `Origin`,
  `Sec-Fetch-Site` or `Sec-Fetch-Dest`; 405 for a method other than POST;
  401 `connector_unauthorized` unless exactly one `Authorization` header
  holds `Bearer` and 20 to 200 URL-safe characters; 413 above 4 MiB; 503
  while the runtime stops; 401 when no connection has the token. The token
  opens no other path, and no page credential opens this one. The Vite
  development proxy passes `/connector/mcp` and refuses the rest of
  `/connector`. The hosted composition does not install the rule.
- **Connections (D23).** Table `generation_connections` (revision
  `generation_connections_20261213`, file `0007_generation_connections.py`)
  holds a name, the SHA-256 of the token and the times of creation and last
  use. A token is `amc_` and 43 URL-safe characters from
  `secrets.token_urlsafe(32)`, returned once by
  `POST /v1/generation/connections` and compared in constant time. At most
  five connections; a name of at most 60 characters. Revoking deletes the
  row, so the next call with its token is refused; the connection's
  conversations and drafts stay with the person.
- **The endpoint (D21).** `POST /connector/mcp`, written by hand, JSON in
  and JSON out, with no stream, session or GET. It answers the handshake
  revisions 2025-03-26, 2025-06-18 and 2025-11-25 (`initialize`,
  `notifications/initialized`, `ping`, `tools/list`, `tools/call`) and the
  stateless revision 2026-07-28 (`server/discover`, the version in
  `_meta`, the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers,
  errors -32020 and -32022, and 404 with -32601 for an unknown method). It
  is absent from the OpenAPI document.
- **Tools (D24, D28).** The eight tools of the design, on Phase 2's
  service and validation. `create_draft` starts a conversation of scope
  `connector` for its draft unless the client names one of its own; a batch
  is several calls. A new draft is stored with its first version in one
  transaction that holds the connection's row. `check_draft` and
  `get_review_frames` wait up to 20 seconds for the page and say so when it
  is closed or late. A check report and the status a client is told leave
  out the comparison with the person's Avatar. A connection reads and
  revises only its own drafts, and none once it is revoked.
- **Conversations (D25).** A connector conversation is listed on the
  Generate page under the connection's name, with the request field off,
  and refuses an in-app run (`409 generation_connector_conversation`).
- **The page's part (D26, D27).** The open page holds
  `GET /v1/generation/connector/work?revision=N`, answered within ten
  seconds or at once when a connector draft waits for checks, a tool wants
  frames, or a connector conversation changed. An answer lists at most
  three drafts to check, the newest first, and a stored report wakes the
  poll again, so a queue drains without waiting. The page checks those
  drafts in its worker whichever conversation is on screen, uploads reports
  and sheets through the routes a run uses, and refreshes its lists. Sheets
  are drawn on the Included Avatars only, returned whole as JPEG images and
  never stored.
- **Pairing on the page (D29).** A **Connections** button in the Generate
  header and on the setup screen opens a dialog that lists, adds and
  removes connections. A new connection shows once: the command for Claude
  Code, the extension file and its connection code for the Claude desktop
  app, and the address with its header for another client. The backend
  builds these lines; the page shows them and keeps the token in component
  state only, in no cache or storage. The workspace shows without an in-app
  model while a connection or a client's conversation exists.
- **The desktop extension (D29).** `src/frontend/web/connector-extension/`
  holds a dependency-free stdio bridge, its manifest and a generated copy
  of the tool list (`packaging/connector_extension.py --check` fails on
  drift). A Vite plugin packs them into
  `downloads/animama-authoring.mcpb` in a local build and serves it in
  development; a hosted build has none. The bridge reaches only
  `127.0.0.1`, takes the connection code as its one setting, and answers
  for itself when Animama is not running. It is unsigned.
- **Limits (D30).** 4 MiB a request, ten drafts a conversation, 50 unsaved
  drafts a connection, five connections, 120 calls a minute for each
  connection (`429`), and 20-second waits.
- **Records (D32).** ADR 0044, with a note in ADR 0002 and a pointer in
  ADR 0041; the local HTTP, API, data-model, feature, journey and glossary
  pages; the agent guides. `local-http` is 30.0.0 and `runtime-contracts`
  0.30.0.

Choices the agent made within the design, each for the owner to overturn:

- **`Sec-Fetch-Mode` is allowed (D22).** Node's `fetch` sends it on a plain
  POST, so refusing every `Sec-Fetch-*` header would have refused
  Node-based clients. The owner confirmed this on 2026-12-13.
- **A new conversation for a draft unless the client names one.** The
  protocol gives a tool call no conversation to belong to, and one
  conversation for a whole connection would meet the ten-draft limit after
  ten drafts.
- **405 comes before the token check,** so a GET learns nothing about
  tokens. A browser's request is refused earlier still.
- **The poll holds ten seconds and lists three drafts,** newest first.
- **Sheets go whole,** not in halves, until the first live check in a real
  client says otherwise (G6 item 8).
- **The page opens a client's newest conversation by itself** only while
  the conversation on screen is empty and idle. Text typed into that empty
  conversation's request field is lost when this happens.
- **The setup lines are built by the backend.** The repository's guard
  against bearer credentials in browser code refuses a page that composes
  an `Authorization` header, even as text to show.
- **The workspace stays** for a client's conversations after their
  connection is removed and with no in-app model, so their drafts can
  still be saved.

Test-first note: the admission rule's negative tests were written and
seen to fail before the rule. The other tests were written alongside
their code, not before it; the checks reviewer's mutations are the
evidence that they fail when the behaviour is removed.

Hidden-window proofs (build step 1). A scripted client played a paired
client (`create_draft`, `check_draft`, `get_review_frames`) against a
disposable built stack with the deterministic author, while a real window
held the Generate page. Each round read the page's own
`document.visibilityState` and counted its animation frames over two
seconds, so "hidden" below means the page said so and ran none.

| Where | Page state | Check returned | Frames returned |
| --- | --- | --- | --- |
| Headed Chrome for Testing, 2026-12-13 | Visible | 0.2 to 0.3 s | 0.8 to 1.5 s, 2 sheets |
| | Another tab in front | 0.2 s | 2.5 s, 2 sheets |
| | Window minimised | 0.2 s | 2.0 to 3.0 s, 2 sheets |
| | Minimised for 330 s (two rounds) | 0.3 and 0.4 s | 5.0 and 3.6 s, 2 sheets |
| Desktop app, 2026-12-14 (unpackaged shell, Electron 45.3.1, on the stack) | Visible | 0.4 s | 0.7 s, 2 sheets |
| | Window minimised | 0.3 s | 2.4 s, 2 sheets |
| | Minimised for 330 s (two rounds) | 0.3 and 0.2 s | 3.8 s each, 2 sheets |
| | Window hidden | 0.3 s | 2.4 s, 2 sheets |
| | Window shown again without focus, page still reporting hidden | 0.3 s | 2.2 s, 2 sheets |
| Desktop app, page never on screen, 2026-12-13 | Window opened without focus and its page reported hidden; then minimised | 11.9 and 11.0 s | Not drawn within 20 s |
| Chrome for Testing, page never on screen, 2026-12-14 | Window minimised before the page opened | 12.0 s | Not drawn within 20 s |
| | Shown once, then minimised | 0.4 s | 3.1 s, 2 sheets |

The browser runs of 2026-12-13 used a stack built from `45a54fb2e`, and
every other run one built from `105d9bd29`; the page's checking and drawing
code is the same in both.

So D26 holds for a page that has been on screen once since it loaded:
checks and sheets arrive while the window is minimised (also past the five
minutes after which a browser slows a hidden page's timers further) or
hidden. It does not hold for a page that has never been on screen. There
the preview's canvas is never set up: it stays at the default 300 by 150
until the page is first shown, since the canvas library waits for a size
that a never-drawn page does not report. So the sheet renderer, which
borrows that canvas's renderer (Phase 3), does not exist, and the chosen
Avatar's expression names never arrive. A check then waits out the
ten-second allowance for those names, and `get_review_frames` answers
after its 20 seconds that the frames were not drawn and that the person
should bring the Generate page to the front. Showing the page once ends
it. The feature page says so. Whether a never-shown page should be made to
draw (the sheet renderer would need a renderer of its own when the preview
has none) is the owner's to decide, and nothing was changed for it. He gave
the go-ahead for the desktop runs on 2026-12-13.

One desktop run is not counted: its window had entered full screen, which
macOS does not minimise, so its "minimised" rounds were visible ones. The
packaged app, with its own services and port, was not part of these runs.

For later phases and the owner:

- **Decisions the build leaves to the owner.** The connection code's form
  (P8-R1-FA2): a string that is not a URL, such as the port and the token,
  or the address, `#` and the token as built. What a refused Selector ID
  tells a client (the design-level point of the review): keep the
  validation as the assistant's own, or check a client's Selector ID only
  when the person saves. And whether a Generate page that has never been on
  screen should draw frames.
- **The page tries a version's check once** (P8-R1-FA6). When the check of
  a client's draft fails while its conversation is not on screen, the draft
  stays `checking` until the person opens it and uses the card's retry, or
  reloads. Three such drafts hold older ones back in the poll's list.
- **Several open Generate tabs** each hold one request to the origin for
  the poll, of the six a browser allows. The desktop app has one window.
- **Text typed into an empty conversation's request field is lost** when
  the page opens a client's newest conversation by itself.
- **The packaged desktop app** was not built or staged with the extension
  file, so whether the release stage and its audit take
  `downloads/animama-authoring.mcpb` is not known. The desktop runs above
  used the unpackaged shell on a stack. The app keeps its port between
  launches, so a client's address stays valid.
- **Windows** has run none of this.
- **The extension** is unsigned, was never installed in the Claude app,
  and its bridge has met only this plan's tests: whether the app's stdio
  client opens with `server/discover` is not known.
- **ADR 0044 and revision `generation_connections_20261213`** are taken
  here. Another unmerged branch that takes the same ADR number has to
  move.
- One desktop test, `tests/fuses.test.mjs` ("keeps Electron's own defaults
  as recorded"), failed once, in a run that overlapped other commands in
  this worktree, and passed in every run since. This branch changes nothing
  under `src/frontend/desktop`. It is noted, not acted on.

Check record, on working tree `0cca8a3f7a934c9f40b4b146c36866dca3dd65b7`
(HEAD `78ce829c4`) unless a row says otherwise. Nothing under
`src/frontend` changed after `cd4710aa…` (HEAD `3bafb2515`), and the checks
reviewer reran the frontend rows on `56e1848d…` with the same results.

| Check | Result |
| --- | --- |
| `uv run --no-sync pytest -q -p no:cacheprovider` with the generation, local HTTP, inventory, capability, composition, fresh-install, boundary, packaging, guidance, OpenAPI export and contract files (33 files) | 1,484 passed |
| `ruff check`; `ruff format --check src/backend/animama tests scripts`; `mypy src/backend/animama tests`; the import boundary; `check_source.py`; `packaging/connector_extension.py --check` | Clean; 1,125 files; 1,017 source files; no forbidden edge; every file covered; exit 0 |
| The CI policy tests, on `cd4710aa…` and by the checks reviewer on `56e1848d…` | 145 OK |
| From `src/frontend`: `pnpm openapi-ts:check` | Current, 17 files |
| From `src/frontend`, on `cd4710aa…`: `pnpm check`; `pnpm web:lint`; `pnpm web:test` through the heavy slot; `pnpm prettier:check`; `pnpm e2e:check:source`; `pnpm desktop:test` | Exit 0; exit 0; 779 files and 7,755 tests passed; clean; exit 0; 50 files and 866 tests passed |
| The journey `generate-connector-authoring` on a disposable built stack (`animama-gen8`, base port 9400, deterministic author, no credentials) built from `a6cecc3fd`, by the implementer and again by the checks reviewer | 2 passed each time: the setup step and the journey, which pairs in the dialog, plays a paired client through the handshake and all eight tools, sees its draft checked and listed on the page, receives two sheets, and revokes |
| The hidden-window proofs above | As tabled |

A first run of this gate, on `d8687cfb…`, failed two checks that the build
then repaired: the guard against bearer text in browser code (the dialog
composed the header it shows) and a stale generated client. Two more
failures in that run came from running frontend commands at once in one
worktree and did not repeat alone.

Not run: the full pre-push suite (the whole backend suite, `pnpm build`,
`pnpm web:test:browser`), which waits for the owner's go-ahead (G3); the
fast and full journey suites; the package-set comparison; a packaged
desktop build; and anything in a real Claude client. The journey did not
run again after `78ce829c4`, which changes what a malformed message is
answered and nothing the journey sends. The stack was taken down with its
volume on 2026-12-14.

#### Code Review #1 Findings

Independent review at the high-risk tier, in two halves. The analysis half
read working tree `cd4710aa0aa62a45edcaa9c183055b066ddcce9e` (HEAD
`3bafb2515`) against `61ca4e8e1`. Result: one blocking finding (FA1). It
found the admission rule, the token's handling, a connection's isolation,
the limits, the bridge and the migration sound against the bypasses it
tried.

| Id | Severity | Finding |
| --- | --- | --- |
| P8-R1-FA1 | Blocking | `read_draft` and `list_drafts` returned the stored status, which the check-report route sets from the whole report. A draft whose only warning was an expression name the chosen Avatar lacks read `warnings` and any other read `ready`, so a client could key one name a version and learn that Avatar's names (D28, T12). No test went through the route. |
| P8-R1-FA2 | Should fix | The connection code is the address, `#` and the token. It has the shape of a URL, so an app may make it a link, and opening it leaves the token in a browser's history. |
| P8-R1-FA3 | Should fix | No test captured the logs for the token, which T14's "in no log line" needs. The code was sound by reading. |
| P8-R1-FA4 | Should fix | `create_draft` stored the draft, then its project, then the conversation's title, in three transactions. A read of the conversation between the first two deletes a draft without a project. The limits were read in an earlier transaction still, so calls that overlap could pass them together. |
| P8-R1-FA5 | Should fix | A message whose id is `NaN`, which Python reads as JSON, got an error answer that echoed it and could not be written: a 500. |
| P8-R1-FA6 | Optional | The page tries a version's check once. A failed check of a connector draft that is not on screen leaves it `checking`: `check_draft` answers "not finished yet" without end, and three such drafts fill the poll's list ahead of older ones, which a comment denied. |
| P8-R1-FA7 | Optional | A call admitted just before a revocation still revised a draft, or returned a check or frames it was waiting for. Only `create_draft` read the connection again. |

Design-level, not code findings: a refused `selector_id` tells a client
that a Selector ID exists in the person's Library, which follows from
"validated as `submit_draft` is" (D24) and sits against D28; and on a
self-hosted stack a local program that sends a page's headers can store a
report on a connector draft, whose text then reaches the client's model.
Not confirmed by the reviewer: whether Vite answers a cross-origin
preflight for the connector's path in development (the backend refuses the
request itself), and that each open Generate tab holds one of a browser's
six connections to the origin for its poll.

The checks half ran on working tree
`56e1848dcdc9274cab3d1334288f019dc98afaaa` (HEAD `a6cecc3fd`, with the
repairs below). Result: pass, no blocking finding. It reran every line of
the check record with the same result, the Prettier check apart, which its
rules leave to the implementer. Of 62 mutations made on an export of the
tree, 53 failed a test. Each repair below was among them: the stored status
told as it stands, the creation without its hold or split in two commits,
a revoked connection still read, `NaN` still parsed, and the token logged.
So were every item of the admission rule, the token stored as itself, a
revoked token still verified, owner scoping dropped, another connection's
draft reached, an in-app run on a connector conversation, the rate limit
not applied, the protocol's refusals and the migration's columns. Nine
survived, which gave three findings; two of the nine change nothing a test
could see.

| Id | Severity | Finding |
| --- | --- | --- |
| P8-R1-FC1 | Should fix | No test covered the reads that P8-R1-FA7 added inside a call: `get_review_frames` after its wait and `revise_draft` before it stores. The revocation test revoked before each call. |
| P8-R1-FC2 | Should fix | D30's values of 10, 50 and 120 were pinned by no test: each test set the constant or looped over it. |
| P8-R1-FC3 | Optional | No refusal case sent the page's CSRF marker without a token, so a rule that admitted it passed every test. The shipped rule reads no such header. |

#### Code Review #1 Revisions

| Id | Disposition |
| --- | --- |
| P8-R1-FA1 | Fixed. A client is told a status that leaves the comparison out: a draft left with warnings is judged again from its report without `expression_names` (`_status_for_client`), in `read_draft` and `list_drafts`. The listing reads the report only for such drafts. A test stores three reports through the page's route and reads the same status for a draft the Avatar lacks a name for as for one it does not; it failed before the fix. |
| P8-R1-FA2 | Not changed, and put to the owner. D29 words the code as the address and the token; the `#` between them is the build's. A form that is not a URL, such as the port and the token, would end the concern and changes the bridge's pattern, the dialog and the tests. |
| P8-R1-FA3 | Test added: pairing, a paired call, a refused call, an unknown token and a revocation log neither a token nor its hash. It passed at once, as the reviewer had read. |
| P8-R1-FA4 | Fixed. `ConnectionService.add_draft` stores the conversation when a new one is needed, the draft with its first version and the title in one transaction that holds the connection's row from the first read. A test looks at storage from another session after every commit and sees no draft without a project; another makes eight calls at once against a limit of three and gets three drafts. Both failed before the fix. |
| P8-R1-FA5 | Fixed. `NaN` and the infinities are refused as a parse error, and an id that is not a string or a whole number is never echoed. Test added; it failed before the fix. |
| P8-R1-FA6 | Partly. `check_draft`'s answer now says what to do when it repeats: ask the person to open the draft on the Generate page, where a failed check can be tried again. The comment is corrected. The page still tries a version once; see the limits below. |
| P8-R1-FA7 | Fixed. Every read of a conversation, a draft or the listing for a connection reads the connection first, and `get_review_frames` reads the draft again after its wait, so a revoked connection is answered as one whose drafts are gone. The revocation test now covers every tool; it failed before the fix. |

The design-level points are recorded: ADR 0044 and the feature page now
say that a client learns whether a Selector ID it proposes is taken, and T13
names the self-hosted case as accepted under ADR 0002. Both are the owner's
to change.

#### Code Review #2 Findings

Targeted recheck of the repair commit `a6cecc3fd` against `3bafb2515`, by
the analysis reviewer. Result: no blocking findings. P8-R1-FA1, FA3, FA4,
FA5 and FA7 are closed, FA6 as described, and FA2's disposition is
defensible. For FA1 the reviewer tried six report shapes against the
status a client is told and found no remaining difference with the chosen
Avatar's names in any tool's status, wording, order, errors or timing. For
the new creation it found no lock cycle, nothing half stored on a refusal,
and the stored draft's version and status as before.

| Id | Severity | Finding |
| --- | --- | --- |
| P8-R2-FA1 | Optional | The API page and the connections module said a call running at a revocation "writes nothing more". That is exact for a new draft. A revision whose last read came just before the revocation is still stored. |
| P8-R2-FA2 | Optional | A message with half of a surrogate pair as its id, a tool's name or a declared version still got an answer that could not be written. It predates the repair, and only a paired client's own malformed message does it. |
| P8-R2-FA3 | Optional | The same gap as P8-R1-FC1 for the frames call. |
| P8-R2-FA4 | Optional | The log test's guard that something was logged could be met by the HTTP client's own lines. |

#### Code Review #2 Revisions

Commit `78ce829c4`. No third review: the round is tests, wording and one
guard, and each new test was seen to fail on an export of the tree with its
behaviour removed (the two re-reads, the guard, the surrogate id and a
limit).

| Id | Disposition |
| --- | --- |
| P8-R1-FC1, P8-R2-FA3 | Fixed. One test revokes the connection while a frames call waits for its sheets and gets a refusal with no image. Another revokes inside a revision, after its first read, and finds the draft unrevised. |
| P8-R1-FC2 | Fixed. A test pins five connections, ten and 50 drafts, 120 calls a minute, the two 20-second waits and the 4 MiB body. |
| P8-R1-FC3 | Fixed. The refusal cases now send the page's CSRF marker alone and with `Sec-Fetch-Mode`. |
| P8-R2-FA1 | Fixed. Both texts now say that a new draft is never stored after a revocation and that any other call is refused at its next read. |
| P8-R2-FA2 | Fixed. A string id that cannot be written as UTF-8 is refused before a tool runs, and an answer that would quote such text from elsewhere is refused as a message that is not JSON. The test covers an id, a tool's name and an example's name. |
| P8-R2-FA4 | Fixed. The test requires the app's own lines for pairing, a draft and a revocation among what it captured. |

### Phase 9: Acceptance and closing records

Review tier: light. Its review is the last integration review's.

1. G4: the owner runs the D15 requests in the app and the skill on the same
   requests, and judges the saved Gestures.
2. G8: the packaged desktop check.
3. Bring the feature, model settings and creator documentation, the ADR and
   the glossary up to the delivered behavior. Mark the spec Delivered in #942
   and refresh the snapshot.

## Integration reviews

One per pull request (D14): combined acceptance for its phases, any light
phase folded in, and still-valid phase evidence. Then, with the owner's
agreement (G3), the full pre-push suite once on that candidate; its results
go in the pull request. Each pull request states which evidence is local and
which checks did not run.

### Phases 0 to 3 (first pull request)

Final integration review of `26084dd7c` (the branch with `origin/main`
`9b275f6e4` merged) by an independent reviewer, reusing the phases' evidence
and running no suite. It compared both sides of every seam between the
phases (the check report, the stream's events, expression names, the project
shape after main dropped a Gesture's description, refusal codes, the frames
upload and the questions rule), the one source of guidance, the merge's two
conflict resolutions line by line, local-only delivery, contract versions,
records and leftovers, and found no code defect. Result: blocked by two
evidence and decision items.

| ID | Kind | Finding | Disposition |
| --- | --- | --- | --- |
| INT-F1 | Required | The journey's evidence predated the merge of main, which changed the creator's save and import, and no other journey had run on the branch. | Resolved by evidence: the journey passed on `26084dd7c`, and the fast journey suite ran on the candidate (below). |
| INT-F2 | Required | The model control lists key-based connections, which belong to Phase 4: such a run shows no token use (a draft costs 60,000 to 100,000 input tokens), Phase 4's context-size rule, adequacy note and manual check (G2) are absent, and on an OpenAI API key whose organisation stores no responses a pass fails at its second response. | **Waits for the owner**: accept the wider list in this pull request with those gaps stated, or have the page list plan models only until Phase 4. The fallback for unstored responses is now a step of Phase 4. |
| INT-F3 | Optional | A six-row review sheet is 2,008 pixels tall and the server's image opener caps the long edge at 2,000, so such a sheet is scaled by 0.4% and re-encoded. | Not acted on: the change is below what a reader of the sheet can see. Phase 4 can lift the cap for sheets when it touches the frame review. |
| INT-F4 | Optional | The tool's description of the AI description said "one or two sentences"; the guidance carried from main says about 120 characters, led by when chat should use the Gesture. | Fixed in `tools.py`. |
| INT-F5 | Optional | `scripts/generation_probe.py` keeps its own role statement, task messages and three-round loop, so its results no longer predict a product run. | Deferred: rebuild it on the product modules or retire it when Phase 4 settles C5. |
| INT-F6 | Optional | Small record and documentation inaccuracies (the snapshot's capture time, a stale note on the image-capability work, `frames.requested` missing from a step, the plan client's callers, the journeys page's coverage sentence). | Fixed. |

What this pull request delivers of the spec, for Gestures on the Generate
page: R1.1, R1.3 to R1.5, R2.1 (the remembered choice), R2.2, the frame
review of R2.3, R2.4 in chat's wording, R3.1 to R3.7, R4.1 to R4.4, R5.1,
R6.1, R6.2, R6.4, R6.5 and the plan notice of R6.3. Remaining: token use,
cost and the rest of the key-connection work (Phase 4); the creator control,
revising saved items and Reactions (Phase 5); batches and effects (Phase 6);
references and presets (Phase 7); the connector (Phase 8).

Evidence on the candidate, after the review:

| Check | Result |
| --- | --- |
| Journey `generate-gesture` on a disposable built stack at `26084dd7c` | 2 passed |
| `pnpm e2e:test:fast` through the heavy slot on a disposable built stack (`ANIMAMA_LLM_SKIP=1`, production build), tree `c7b4c75d…` | 41 passed in 6.2 minutes |
| Package sets built from `9b275f6e4` (main) and `26084dd7c`, then `scripts/package-sets/build.py compare` | Compatibility policy passed (closes P2-R1-FC1) |
| `pytest` on the generation authoring, prompt, probe and run tests after the INT-F4 change | 347 passed |

Full pre-push suite (G3; the owner's go-ahead on 2026-11-27), through the
heavy slot on `3d692bcb9` (tree `062c1a7e…`, clean), macOS arm64, while the
task's development stack was also running:

| Check | Result |
| --- | --- |
| `make check-test` (typed-content audit, format, lint, mypy, `pytest`) | mypy clean in 970 files; 6,630 passed, 30 skipped |
| `pnpm verify` (from `src/frontend`) | 7,011 web tests passed, 2 skipped; the build succeeded |
| `pnpm web:test:browser` | 143 of 144 passed. `scripts/animation-combo.browser.test.mjs` failed its playback-speed assertion (1.16 times real time) |
| `pnpm prettier:check` | Clean |

The failing test and the page it drives are unchanged by this branch. Run
alone it passed 8 of 9 times here and 5 of 6 on `main` (`9b275f6e4`) in the
same hour, so it is the existing timing flake under load, not a regression.

Not run: the `@complete-anima` journeys.

### Phases 4 to 7 (second pull request)

Final integration review of `9b4c89c83` (the branch with `origin/main`
`85c9b7838` merged; main brought only README and desktop release files) by
an independent reviewer, reusing the phases' evidence. It followed the
seams between the phases: the reasoning effort and token use across creator
runs, batches and runs with references; the replay without a stored
response with images and examples on the request; references, the request's
kind and `images_sent` across questions, retry, reload and Stop; the one-run
claim on every new route; settling of batch drafts and a starting point's
two versions; pruning with the image deletion rule; contract versions, the
two revisions and the hosted exclusion of all eleven routes. It found no
code defect across the phases. Result: blocked by F1 and F2, then passed at
round 2 after one repair round.

| ID | Kind | Finding | Disposition |
| --- | --- | --- | --- |
| INT2-F1 | Required | R7.3 is delivered for Gesture drafts on the Generate page only, and R8's references, style and starters are on the Generate page only. These were the agent's scope choices, recorded nowhere as decisions and carried by no later phase, so the last pull request would have closed #942 with them unmet. | Recorded, **waits for the owner** (G9): the Decision Log lists each limit as the agent's choice, and the pull request lists them. |
| INT2-F2 | Required | On a model without image input the composer still took, uploaded and linked images and only noted afterwards that they were not sent. R2.3 says image references are unavailable there and the app says why. | Fixed: the attach controls, paste and the person's own images in Inspirations are unavailable with chat's sentence, and nothing is uploaded. Images attached before a change of model stay, marked as not used. |
| INT2-F3 | Optional | A stopped run, a batch out of time or a request that failed kept a cost estimate that left out the request that never answered. | Fixed: such a run stores its completed responses' tokens and no estimate. A refused replay without a stored response does not count. |
| INT2-F4 | Optional | The 64,000-token floor was described by Phase 4's figure, though examples, effect listings and images now add to a pass. | Fixed in words; the floor is unchanged and was not measured live. |
| INT2-F5 | Optional | Passages of the API page had ended up under the wrong headings after four phases, and five statements in the docs and ADR 0041 were stale. | Fixed; the API page was reordered without loss of content. |
| INT2-F6 | Optional | The plan disagreed with itself: the threat table, the branch name, the recovery notes, the outcomes and a carried note of Phase 5. | Fixed. |
| INT2-F7 | Optional | Images and examples were bounded by passes in the records, but a route without a stored-response cursor resends them on each tool round. | Fixed in the feature page and T7: at worst 88 requests of a batch carry them. |
| INT2-R2-F1 | Required | No journey had run on the repaired page. | Resolved by evidence (below). |
| INT2-R2-F3 | Optional | A request a provider refuses outright also counts as unanswered, so a batch that survives one rate-limited item shows no estimate. | Not acted on: the estimate errs toward absent, never low. |
| INT2-R2-F4 | Optional | The API page listed `unfinished_requests` among a turn's fields that are always present. | Fixed. |

Scope limits that wait for the owner at G9:

- Effects are placed on Gesture drafts on the Generate page: not on Reaction
  drafts and not from a creator's panel. From a creator, a result that ends
  before one of the item's own effects starts is refused.
- Library Gestures and images as references, style presets, starters and
  inspirations are on the Generate page, not in a creator's panel.
- The Generate control is absent from the narrow layout and from VRMA items.
- A starting point is for a new Gesture, not a Reaction.

What this pull request delivers of the spec: R2.1 to R2.5 and R6.3 (Phase
4); R1.2, R5.2, R7.1 and R7.2 (Phase 5); R5.3, R7.3 within the limit above
and R7.4 (Phase 6); R8.1, R8.2, R8.4 and R8.5 on the Generate page, R8.3
built but off in every built app until the owner decides (G5), and R8.6
without curated outside items (G7) (Phase 7). Remaining: the connector
(Phase 8), and acceptance and closing records (Phase 9).

Evidence on the candidate:

| Check | Result |
| --- | --- |
| After the merge of main, on `9b4c89c83`: `check_source.py`; the CI policy tests; `tests/test_desktop_runtime_packaging.py` | Every file covered; 143 OK; 20 passed |
| `pnpm e2e:test:fast` on a disposable built stack at `9b4c89c83` | 46 of 47. "Library keeps Included files between visits" failed, the flake that also fails on `main` |
| The implementer's checks on the repaired tree `a84d857f…`: the Phase 7 backend list; `ruff check`; `ruff format --check`; `mypy`; the CI policy tests; `pnpm web:test`; `pnpm check`; `pnpm web:lint`; `pnpm prettier:check`; `pnpm e2e:check:source` | 1,488 passed; clean; 983 files; 143 OK; 7,434 passed and 2 skipped; clean |
| The coordinator on that tree: `check_source.py`; `pnpm openapi-ts:check` | Every file covered; current |
| The reviewer's own rerun on that tree: the run, batch and API test files; the two touched page test files | 387 passed; 55 passed |
| `pnpm e2e:test:fast` on a disposable built stack of that tree, while the reviewer's reruns were using the machine | 45 of 47. All ten Generate journeys passed, the reference-image journey with its new expectation among them. The Library flake failed again, and "selection, Stop and subsequent persisted reply" timed out reloading the page; that journey passed alone on a fresh stack of the same tree in 3.3 seconds |

Not run by this review: the full pre-push suite and the package-set
`compare` (they follow on the candidate, with the owner's agreement, G3),
the `@complete-anima` journeys, any browser look at the interface of Phases
4 to 7, and any live model on what these phases add (G1, G2).

#### Found in the owner's testing, 2026-11-28

On the task stack the owner's request to revise a draft on a key-based
Claude model (`claude-haiku-5-5`) failed at once with
`generation_run_failed`, before any model request (the log names a
`ValueError` in the adapter's schema conversion). The Anthropic adapter sent
every tool as a strict tool, and the conversion rejects `edit_draft`, whose
`value` has no type. Every revise, repair and review pass offers that tool,
so each failed before its request. A write pass for a new draft did send its
request, with `submit_draft`'s clip closed to an empty object, so it could
spend up to eight responses and end without a valid draft. No run on a
Claude key model could have produced a draft since Phase 4 listed those
models. The live key-model check (G2) had not been run. Two tests ran a
write pass through that adapter but compared tool names only; none checked
the tool schemas there or built another pass's request through it.

Fix (`3225884eb`): the adapter sends a tool that declares `strict: false`
with its schema as written and without `strict`. Only the assistant's tools
declare it, so chat and Memory Manager requests are unchanged. Tests in
`tests/test_anthropic_messages_client.py` build each pass's request for both
intents through the adapter and fail without the fix (9 failed, then 58
passed); ruff, the format check and mypy pass on the touched files.

A targeted independent recheck of the commit found the code correct and
without effect on other callers, and one Required record correction (PT-F1:
the first version of this record said no test used the adapter and gave one
cause for every pass), made here. Its Optional findings are not acted on
and are for the live check to watch:

- **PT-F2.** If a model streams tool arguments that are not valid JSON, the
  SDK raises an error the adapter does not catch, and the run ends as
  `generation_run_failed` instead of a refused tool call. Expected to be
  rare.
- **PT-F3.** No test drives a revise, repair or review pass, review sheets
  or reference images through the Anthropic adapter end to end. The
  reviewer built both rounds of a review pass by hand and found no defect.
- **PT-F4.** A pass request carries chat's server-side compaction; a pass
  above the trigger would have its clip summarised mid-pass. Unlikely.
- **PT-F5.** A reply cut at the output cap reads as "no valid draft", not as
  truncated.
- **PT-F6.** A whole clip may arrive as one late burst; whether the
  60-second read gap always holds is unverified.
- **PT-F7.** A review sheet of up to 2,048 pixels may be scaled down by a
  Claude model; unverified against current limits.

Not verified: a live run on a Claude key model, which still waits for G2.

### Gates

- **G0.** Owner review of this plan, including D1 to D17. Passed on
  2026-11-26.
- **G1.** A live ChatGPT plan account for Phase 0 and the manual checks. The
  account holder signs in themself in their own browser. Usage is bounded: at
  most 15 requests in Phase 0 and 10 runs in each later manual check.
- **G2.** Spend on a key-based provider for Phase 4's manual check, within an
  amount the owner approves first.
- **G3.** Owner agreement to each full pre-push run.
- **G4.** Owner acceptance: the D15 comparison with the skill's output, a
  visual check of the Generate page and the creator control, and a Gesture
  and a Reaction made for an Avatar with ARKit or MMD shapes (R3.7).
- **G5.** The owner's decision on video references after C3.
- **G6.** Owner review of the connector's design after C4, before any
  connector code. Passed on 2026-12-13: approved as proposed.
- **G7.** Owner approval of new shipped material: the faces guidance, the
  Reaction guidance, and each curated inspiration with its licence entry.
- **G8.** A packaged desktop build with a fresh profile: the Generate page
  opens, a run completes and a draft saves. The agent drives the app only
  after the owner's go-ahead.
- **G9.** The owner's decision, before #942 closes, on each scope limit the
  Phases 4 to 7 integration review lists (INT2-F1): accepted as delivered,
  or assigned to a phase.

Outside this repository: at its next repin, Animama Cloud admits each new
`local-http` major and keeps `content_generation` false; a composition that
runs the shared chat and Anima delete query needs revision
`reference_images_20261127`. No Cloud work is
part of this plan.

## Validation and acceptance

Each spec acceptance criterion and the evidence planned for it:

| Criterion | Evidence |
| --- | --- |
| Two or three requests on a named plan model, judged against the skill | G4, with D15's requests and model |
| Journey: request, playback on the chosen and Included Avatars, revision, Save, editable after reload | Phase 3 journey |
| A plan run on desktop and a self-hosted stack with the plan notice; a key run with token use | Phase 3 manual check, G8; Phase 4 tests and manual check |
| Setup with no model; no model without tool calling; text-only models explained | Phase 3 and 4 tests |
| A seeded fault is repaired or warned; unloadable output reaches neither preview nor Save; app and skill agree | Phase 1 parity test; Phase 2 pipeline tests; Phase 3 page tests |
| Stop keeps finished drafts; restart restores; discard removes | Phase 2 tests; Phase 3 journey |
| A cost estimate when the price is known | Phase 4 tests |
| Hosted exposes neither routes nor interface | Phase 2 inventory, capability and hosted-composition tests |
| A revised Local Gesture and Reaction keep their identity; effects save with dependencies; a batch survives one failure | Phase 5 and 6 journeys |
| Non-portable references refused; images and video reach an image model; starters and presets; inspirations licence check | Phase 7 tests |
| Conversations appear in no chat list, memory file or chat search | Phase 2 tests (T5) |
| The assistant is given the chosen Avatar's names; Gestures and Reactions share the faces guidance; an Avatar with ARKit or MMD shapes gets names it has | Phase 1 and 2 tests; G4 |
| A paired client creates a draft; unpaired and revoked clients are refused; authoring tools only | Phase 8 tests (T9) |
| Suites and documentation | Each pull request's full suite (G3); Phases 3 to 9 |

## Idempotence and recovery

- The schema change adds four tables in two revisions. An existing profile
  upgrades in place. Only this feature reads the first three; the shared
  chat and Anima delete query also reads `generation_reference_images`.
- Conversations and drafts are the person's working data. Discarding one
  removes its rows; saved Local items do not depend on them.
- A run can be stopped or lost at any point. Stored drafts are whole
  versions, and the page re-runs checks that never reported.
- Guidance and the joint table are packaged files with a drift check; running
  the generator again is safe.
- Each phase is a commit on the task branch and reverts alone in reverse
  order. Reverting Phase 2 after use leaves the tables in place, unused.
- The task stack holds only test data and can be removed with its volumes.

## Outcomes & Retrospective

Phases 0 to 3 were delivered by #956, merged on 2026-11-27 as `12e333c4a`:
the Generate page for Gestures. Phases 4 to 7 are the second pull request.
The retrospective is written in Phase 9.
