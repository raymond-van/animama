# Generate effects in the app: art, then Avatar, Particle and Scene Effects

Source agreement: [#998](https://github.com/raymond-van/animama/issues/998),
published on 2026-12-13 from the agreed [spec](in-app-effect-generation-spec.md)
and captured at 2026-12-13T20:19:52Z. The owner accepted the spec on
2026-11-28, including decisions 1 to 11 and P1 to P13, and approved it again
on 2026-12-13.
Authorized scope: workspace setup and Phase 0. The owner approved this plan
on 2026-12-13 (G0), including D1 to D21, and authorized that range the same
day. Gates G1 to G7 still apply where the phases name them.
Planning baseline: `origin/main` at `51dd342f1` for the effect creators, the
effect scripts, the model catalog and content save.
`origin/feat/in-app-generation-phases-4-7` at `1724283c6` for the
assistant's backend and the Generate page; that branch is not merged. Line
numbers below refer to those two revisions and come from read-only surveys
on 2026-12-13.
Workspace: worktree `relaxed-mccarthy-5151bc`, branch
`feat/in-app-effect-generation`, created at `f31f19b8d` (which contains
`origin/main` `51dd342f1`) and pushed. The spec and this plan were drafted on
the local branch `docs/in-app-effect-generation-spec`. No stack is running
for this work.

## Purpose and context

After this plan, a person running Animama locally asks the content assistant
on the **Generate** page for an Avatar Effect, a Particle Effect or a Scene
Effect in words. The assistant writes the effect's definition as a draft and
gets its art by one of three routes: an image model on a Model connection the
person set up, an image the person attached, or SVG the assistant writes. The
app fixes the art (background, transparency, margins, size), shows it on
dark, light and checkered backdrops, checks the effect on both Included
Avatars as `pnpm -s effects check` does, has the assistant repair what fails,
and lists what is left as warnings. The person watches the draft on an
Avatar, revises by chat, and saves it as Local content through the effect
creator's own save path. Later phases let a Gesture or Reaction request make
the effect it needs, and open the assistant from the three effect creators.
Nothing here exists in the hosted composition.

Delivery follows the spec's P1: art with Avatar Effects first (Phases 0 to
4), then Scene and Particle Effects (Phase 5), then effects made for a
Gesture or Reaction and the effect creators (Phases 6 and 7).

This plan extends the assistant that
[#942](https://github.com/raymond-van/animama/issues/942) delivers. That
plan's design (ADR 0041), threat model (T1 to T10) and limits stay in force;
this plan adds to them.

Orientation. Backend paths are under `src/backend/animama` and web paths
under `src/frontend/web/src` unless they start with `src/`, `scripts`,
`tests`, `docs`, `content` or `contracts`.

- **The skills' loop.** `animama-effect-assets` makes PNGs and runs
  `pnpm -s effects:assets` (check, fix, frames, flipbook, preview).
  `animama-avatar-vfx`, `animama-particle-vfx` and `animama-scene-vfx` write
  an effect folder (a descriptor with the definition, plus images), run
  `pnpm -s effects check`, read `effects:render` sheets, and save through the
  creator in a headless browser (`effects save`).
- **Art tooling is Node-only today.** `src/frontend/web/scripts/effect-assets.mjs`
  (1,633 lines) holds the budgets (`BUDGETS`, L60), `checkImage` (L367),
  `fixImage` (L581), `assembleFlipbook` (L712), `deriveFrames` (L1064) and
  `previewImage` (L1162). Background detection and removal, alpha settling,
  the interior and padding measures, edge bleed and the line-boil frames are
  plain loops over an RGBA buffer. Decoding, cropping, resizing (Lanczos3),
  padding, compositing and PNG encoding go through `sharp`.
- **The effect checks need a browser.** `scripts/effect-check.mjs` joins the
  art checks with a Vite and Playwright page (`scripts/effect-render.mjs`
  `withRendererPage`, L156). The page modules under `scripts/effect-render/`
  are browser-safe TypeScript outside the app's project: `EffectSession`
  (`session.ts` L185) mounts a production `Avatar` (L239), applies Avatar
  Effects through `applyAvatarVFXEffectById`, plays Particle Effects through
  the Avatar's particle controller, and steps frames at a fixed 60 Hz with a
  seeded `Math.random`. The visible-art check renders each frame with the
  effect and against a baseline and counts changed pixels
  (`countChangedPixels`; `VISIBLE_SHARE` 0.001 of a 256 × 320 tile,
  threshold 8; views front, three-quarter and face; times 0.25 s and 1 s).
- **Frames are browser screenshots.** Each tile is
  `page.locator("#review-stage").screenshot()` (`effect-render.mjs` L380),
  because Scene layers are page elements, not part of the WebGL canvas.
- **Scene layers are DOM and CSS.** `ui/main/scene-vfx/SceneVFXLayers.tsx`
  draws every layer as elements under and over the canvas: CSS backgrounds
  for solid, gradient, pattern, tile, marquee and scatter; inline SVG for
  rays, lines and focus lines; CSS keyframes (`styles/scene-vfx.css`) for
  motion. Geometry comes from `lib/scene-vfx/layerGeometry.ts`,
  `patterns.ts` and `focus-lines.ts`. Page code cannot screenshot them.
- **The Gesture checks cannot carry effects.** The assistant's motion checks
  run in a worker on VRMs from `loadHeadlessVrm`, whose textures are empty
  placeholders. Avatar Effects composite face textures through page canvases
  and need a production `Avatar` with real textures, on the main thread.
- **Definitions already validate in app source.** Avatar:
  `lib/avatar/vfx/definition.ts` (`parseAvatarEffectDefinition`) and
  `app/contracts/avatar_effect.py` (`AvatarEffectDefinitionV2`, 64 KiB).
  Scene: `lib/scene-vfx/limits.ts` (`sceneDefinitionLimitIssues`) and
  `app/services/content_package_capabilities.py`
  (`validate_scene_effect_definition`). Particle:
  `lib/avatar/particle-vfx/editor/` (`validateParticleVFXContentReadiness`,
  `estimateParticleVFXParticles`); the backend checks only the texture
  limits and the sprite grid (`app/services/effect_art_validation.py`).
- **Creator documents.** Each creator edits its own document and builds it
  from a stored definition: `createAvatarEffectDocumentFromDefinition`
  (`lib/avatar/vfx/editor/document.ts` L610),
  `createSceneEffectDocumentFromDefinition` (`lib/scene-vfx/editor/document.ts`
  L839) and `createParticleVFXEditorDraftFromImport`
  (`lib/avatar/particle-vfx/editor/draft.ts` L162). Image bytes are held
  beside the document as `File` or `Blob` values, and undo snapshots include
  them. A creator's Import keeps no images and asks the person to choose
  them again.
- **Save.** All three creators save through `useCreatorSave`
  (`ui/content-creator/useCreatorSave.ts` L240) with a per-kind
  `CreatorSaveAdapter` (L79) and `saveCatalogItem`
  (`lib/content/catalogApi.ts` L242), a multipart
  `PUT /v1/{avatar,particle,scene}-effects/{entry_name}`. Only a Local item
  is revised in place; anything else saves as a new Local item.
- **Previews.** The creators preview an unsaved effect directly:
  `avatarEffectRuntimeEntry` (L354), `sceneEffectRuntimeEntry` (L388) and a
  three.quarks preview object. The Particle and Scene creators show only the
  last active Anima's Avatar. The Generate page's preview
  (`ui/generate/GeneratePreview.tsx`) plays clips through
  `PoseCreatorPreviewProvider` with the person's own and the Included
  Avatars, and shows placed Library effects through sandbox entries built
  from saved previews.
- **Art limits at Save.** Particle textures: 4 MiB, 2,048 px, 16 files,
  PNG, JPEG or WebP. Scene images: 8 MiB, 4,096 px, 16 files, plus
  restricted static SVG (`app/services/content_svg.py`). Avatar Effect
  images: 16 MiB and 4,096 px in the creator
  (`lib/avatar/vfx/effect-image-limits.ts`); the backend applies no image
  limit of its own to them.
- **The assistant's backend** (Phases 4 to 7 branch). A draft is a row of
  `generation_drafts` with `intent` (`gesture` or `reaction`, a CHECK
  constraint), a `project` (an `animamaActionProject/1.0` document) and a
  `previous_project`. A run is bounded passes built from stored state
  (`app/generation/run.py`): one write or revise pass, at most three repair
  passes and one frame review, with at most eight tool rounds a pass. The
  tools are fixed per pass (`tools.py` `PASS_TOOLS`, L79). `list_effects`
  and `read_effect` read portable Library effects (`effects.py`).
  Reference images are chat's stored image files, linked to a conversation.
  Review sheets are uploaded per request and never stored. Every
  `/v1/generation` route is withheld without the `content_generation`
  capability.
- **The Generate page** (same branch). Drafts arrive over the run's stream
  (`ui/generate/generationStream.ts`). `useDraftWorker.ts` validates and
  checks clips and uploads review sheets. `useSaveGenerationDraft.ts` saves
  through the Action creator's own save. "Open in creator" passes a draft's
  id in the route search, and the creator reads the project from the
  conversation. The page assumes throughout that a draft is a `gesture` or
  a `reaction` holding a clip.
- **The creator panel** (same branch). `ui/generate/creator/CreatorGenerateControl.tsx`
  needs the Action creator's workspace context (`prepareAssistantRun`,
  `pendingPoseEdit`, `applyAssistantResult`) and a clip preview provider.
- **Models.** A model row has a `model_kind` of `chat` or `embedding`
  (`domain/model_connection.py` L31, and a CHECK constraint). Embedding rows
  are the precedent for a kind that is not chat: listed through the shared
  `GET /v1/model-providers`, added by the owner on a Chat Completions
  connection, and called outside the chat client registry
  (`server/embeddings.py`). Built-in rows are in `app/model_catalog.py`
  (`MODEL_CATALOG`, L252). Outside the local composition,
  `ModelCatalogPolicy` (`app/services/model_provider_catalog_service.py`
  L20) admits built-in rows of the `openai` connection.
- **No image generation exists.** Nothing calls an image endpoint. The cost
  estimator prices only token rows (`app/util/model_pricing.py` L193).
- **Bounded image decoding.** `canonicalize_chat_image_stream`
  (`app/services/content_image.py` L357) decodes PNG, JPEG, WebP and GIF
  under pixel and dimension caps and strips metadata.

### How an effect run works

This is the design the phases build (D1 to D9). Names are proposals.

1. The page posts the person's message to the existing
   `POST /v1/generation/conversations/{id}/runs:sse` with the chosen chat
   model, the chosen image model if any, the draft kind and any references.
2. **Write pass.** The chat model writes the effect through function tools:
   the definition, the name and description, and an art plan. Each art slot
   names its use (which sets its budget) and its route: `image_model` (a
   subject, a style and whether it is transparent), `svg` (the SVG text),
   `supplied` (an attached image), `included` (an Included sticker or a
   built-in particle texture) or `derived` (a line-boil flipbook of another
   slot). The server validates the definition and any SVG at the write and
   applies the spec's route rule (R2.2).
3. **Art step.** No chat request. The backend asks the image model for each
   `image_model` slot, inside the image limits. The page then fetches each
   new image, turns SVG into PNG where the kind needs it, runs the fixes in
   a worker, shows the result on the three backdrops and uploads the fixed
   PNG with its art report.
4. **Art review.** With a chat model that accepts images, one pass looks at
   a sheet of the new images on dark and light backdrops. It accepts them,
   or asks once per image for it to be made again. Supplied art is never
   replaced.
5. **Checks and repair.** The page applies the draft on both Included
   Avatars, runs the checks and sends the report. While checks fail, the
   backend runs a repair pass, at most three for a draft version. Repairs
   edit the definition and SVG art; they request no image-model art.
6. **Frame review.** The page renders one sheet for each Included Avatar
   across the effect's life. The chat model accepts the draft or makes one
   edit, which is checked once more.
7. The draft ends `ready`, `warnings` or `failed`. Save and Open in creator
   are the person's actions.

A draft version therefore costs at most six chat passes (one write, one art
review, three repairs, one frame review) and at most eight image requests
(four images, each made again once).

## Threat model

Assets, in addition to #942's: the person's image-model key and its spend,
and their attached art. New boundaries: the backend and an image provider,
and model-written SVG entering the page. T1 to T10 of the #942 plan still
apply; these are added.

| # | Threat | Mitigation | Tests |
| --- | --- | --- | --- |
| T11 | Model-written SVG carries scripts, styles, event handlers or outside references. | The server checks it with the restricted static SVG rules Save uses (`content_svg.py`), under a small size and element cap, before it is stored. The page draws it only as an image (an `<img>` source or a CSS background), never as page markup. A PNG made from it goes through the art checks. | Each forbidden construct is refused at the tool call; a refused SVG reaches no draft file; the page has no code path that inserts draft SVG as markup. |
| T12 | Image bytes from a provider or an upload are hostile: a decode bomb, a wrong type, an oversized file. | Only inline image data is accepted. A byte cap applies before decoding, then the bounded decoder chat images use, with PNG, WebP and JPEG only. The fixed PNG the page uploads is decoded and checked again against the kind's Save limits. | Oversized, undecodable and wrong-type images are refused from both sources. |
| T13 | A provider answers with a URL and the app fetches it. | A response without inline image data is a failed image. No generation code fetches a URL. | A URL-only response fails the image and makes no request. |
| T14 | Image generation spends without limit, or on a credential the person did not choose. | Fixed limits in the service: images an effect, regenerations an image, images a request, concurrent image requests. Only an `image` model on a key-based or local connection is called, and only the one the run names. The ChatGPT plan connection is refused. A refusal is not retried. | Each limit ends the art step with the draft kept; a plan or chat row named as the image model is refused; a refused prompt makes one request. |
| T15 | Something private reaches an image provider: the person's Avatar, a rendered frame, a reference image they did not offer, non-portable art. | The backend builds every image request from its own template and the bounded fields of an art slot. The only images it attaches are the app's own style references and an image the person attached to that request as art to work from. Frames are never sent to an image model. Non-portable items stay unreadable (T4). | An image request carries no frame and no stored reference image unless the request named it as art; the template's fixed text cannot be replaced by a slot field. |
| T16 | The page forges or bloats an art report, a fixed image or a check report. | Reports are schema-checked and bounded. A fixed image must decode, be a PNG and fit the kind's Save limits. Reports change only the warnings a draft shows; Save still goes through the typed save path. Extends T6. | Oversized and malformed reports and files are refused; a forged "clean" report cannot make an unloadable draft saveable. |
| T17 | The hosted composition lists image models or exposes the routes. | The catalog policy outside the local composition hides `image` rows. Every new route is withheld by `content_generation`. | Catalog policy, inventory and hosted-composition tests. |
| T18 | Words inside generated or supplied art, or Library effect text, steer the chat model during art review. | The review request declares image content not to be instructions. The tools can only author a draft. Extends T10. | A seeded instruction in an image changes no tool behavior. |
| T19 | Draft art stays on disk after its draft is gone, or grows without bound. | Draft files are deleted with their draft and their conversation, and when a stale creator conversation is pruned. A draft holds at most sixteen current files, and a conversation's art has a byte cap. | After discard no file or row remains; the caps refuse further art. |

A provider now also receives: for the chat model, the art sheet of a draft
and frames of the effect on the Included Avatars; for the image model, the
art request the template builds, a style reference image the app ships, and
an attached image only when the person offered it as art to work from.

## Progress

- [x] Spec agreed (2026-11-28) and approved again (2026-12-13).
- [x] Plan drafted from read-only surveys of `51dd342f1` and `1724283c6`
  (2026-12-13).
- [x] G0: the owner approved this plan, including D1 to D21 (2026-12-13).
  No phase is authorized yet.
- [x] Workspace setup (2026-12-13): the spec published as #998 and read
  back, the snapshot refreshed, branch `feat/in-app-effect-generation`
  created and pushed, this plan linked in #998 at `f31f19b8d`, the issue
  set to `triage:ready-for-agent` (G8).
- [ ] Phase 0: feasibility trial (C1 to C4). Needs G1 and G2.
- [ ] #942 Phases 4 to 7 merged to `main` (needed from Phase 1 on).
- [ ] Phase 1: art fixes, effect checks, sheets and guidance in app source.
- [ ] Phase 2: image models.
- [ ] Phase 3: effect drafts in the assistant's backend.
- [ ] Phase 4: Avatar Effects on the Generate page. First pull request.
- [ ] Phase 5: Scene and Particle Effects. Second pull request.
- [ ] Phase 6: effects made for a Gesture or Reaction.
- [ ] Phase 7: the effect creators.
- [ ] Phase 8: acceptance and closing records. Third pull request.

## Surprises & Discoveries

From the planning surveys (2026-12-13):

- **Scenes cannot be pictured the way the skill pictures them.** The
  scripts screenshot the page; the app cannot. The check that a Scene shows
  something, and its review frames (R4.2, R4.6), need another way to turn
  the Scene layers into pixels. This is the largest unknown in C3. It
  affects Phase 5, not the first delivery: an Avatar Effect draft has no
  Scene layer.
- **Effect checks cannot join the existing check worker.** They need
  production Avatars with real textures on the main thread, so
  responsiveness (the spec's constraint) has to be kept by slicing the
  work, and Phase 0 measures it.
- **A creator's Import drops images.** Open in creator for an effect draft
  therefore needs a hand-off that also supplies the art.
- **Most Included Avatar Effects are flipbooks.** 85 of 109 carry a
  flipbook sheet, so R2.8's derived line boil matters for parity with the
  skills.
- **The backend applies no image limit to Avatar Effect images at Save.**
  Only the creator's client checks do. Draft art bypasses the creator's
  file input, so the draft routes apply those limits themselves.
- **PNG bytes depend on the encoder.** The byte budgets were tuned on
  `sharp`'s output. A browser encoder may produce larger files for the same
  pixels, which would change `budget_bytes` findings. Phase 0 measures it.
- **OpenAI's image API, read on 2026-12-13.** `POST /v1/images/generations`
  and `/v1/images/edits` return inline base64 data, take
  `background: "transparent"` with PNG or WebP output, accept reference
  images on edits, and report token `usage`; current models are
  `gpt-image-2.6-flare` and `gpt-image-2.6-sunburst`. Requests can take up
  to two minutes, a user-correctable failure has
  `error.type = "image_generation_user_error"`, and an organization may
  need verification before it can use GPT Image models. Image output is
  priced per token, which the existing estimator's token unit can express.
  Phase 2 verifies these again before any adapter code.
- **The two branches collide on merge.** `main` and the Phases 4 to 7
  branch each add a revision `0005` with the same parent, and both set
  `local-http` to `28.0.0`. That is for the #942 pull request to resolve;
  this plan's revisions come after it.

## Decision Log

- 2026-11-28, owner: the spec is accepted, including decisions 1 to 11 and
  P1 to P13, and stays unpublished for the time being.
- 2026-12-13, owner: the spec is approved again; write this plan, opening
  with a feasibility phase for C1 to C4. No phase is authorized.
- Standing owner instructions that bind this plan: local compositions only;
  no Animama Cloud change; extend the existing interface without a
  redesign; ask before any image-model spend; phases run the checks their
  changes affect, and the full pre-push suite runs on a final candidate
  after the owner agrees (G3).
- 2026-12-13, owner: this plan is approved at G0, including D1 to D21. No
  phase is authorized yet.
- 2026-12-13, owner: workspace setup and Phase 0 are authorized, including
  publishing the spec and pushing the task branch. G1 and G2 stay open.
- 2026-12-13, agent proposals, approved by the owner at G0. D19 departs from
  the default of one pull request a plan. D20 answers a question the spec left to the
  plan. D21 narrows what the assistant writes. The rest are implementation
  choices inside the agreed behavior.
  - **D1. The backend builds the run and holds the image-model credential;
    the page fixes art, checks drafts and renders frames.** This extends
    ADR 0041's split. Keys are in the backend; pixels, WebGL and the shared
    check code are in the page.
  - **D2. A draft's project is an effect folder as JSON.** It holds the
    kind, name and description, the definition as the skills' descriptor
    holds it (a `/2` definition, a Scene definition, or a Particle Effect's
    settings and manifest), and its art slots. The server already validates
    these forms, the skills write them, and each creator already builds its
    document from them. The alternative, storing each creator's editor
    document, has no server validator and would differ from what
    `effects check` reads.
  - **D3. Draft art is stored as draft files, not user files.** A new table
    names each file of a draft version, with its bytes in private storage.
    User files appear in the Library, and draft art must not. The current
    version keeps the raw and the fixed image; the version before it keeps
    the fixed image only, which is what restore needs.
  - **D4. The art plan is declared by the model and enforced by the
    server.** Slots and routes are as "How an effect run works" lists them.
    The server composes the image request from its own template, with the
    slot's bounded fields and the style's reference image, so no caller or
    model supplies a whole prompt (T15).
  - **D5. A new port, `ImageModelClient`, called outside the chat client
    registry**, as embeddings are. One adapter, for OpenAI's Images API on
    the row's connection, with the connection's own credential and base URL
    rules. It asks for inline image data and transparent PNG where the slot
    wants it. Under `ANIMAMA_LLM_SKIP` a packaged PNG stands in.
  - **D6. Image models are a third model kind, `image`.** Built-in rows on
    the `openai` connection for its current image models; rows the owner
    adds on a connection that speaks an OpenAI protocol. They are excluded
    wherever chat or embedding rows are chosen, and hidden by the catalog
    policy outside the local composition.
  - **D7. The image model is a preference key**,
    `generation.image_model_provider_id`, sent with each run and checked
    there, as the chat model is. With none chosen the other two routes
    apply; nothing falls back to another model.
  - **D8. Passes and limits for one draft version**: as "How an effect run
    works" states. Image limits are P6's: four images an effect, one
    regeneration an image, forty images a request, two image requests at a
    time.
  - **D9. Tool shapes follow C1's result.** The starting proposal is
    `submit_effect` (the whole project), `edit_effect` (set and remove by
    JSON Pointer), `accept_art`, `redo_art`, `accept_effect`,
    `read_effect_example` (a named Included effect in full) and `list_art`
    (Included stickers and built-in particle textures). For a Particle
    Effect, Phase 0 chooses between writing the manifest whole, editing a
    copy of an Included example, and a short emitter list that the
    creator's emitter templates expand.
  - **D10. Effect checks run on the main thread with production Avatars**,
    in slices that yield between frames. The session, stage and sheet code
    moves from `scripts/effect-render/` into `lib/avatar/effect-authoring/`,
    and the scripts import it.
  - **D11. How a Scene becomes pixels is decided in Phase 0.** First
    choice: snapshot the real layers (a serialized copy of the layer
    elements with their animations frozen, drawn to a canvas), because it
    keeps one implementation. It stands only if it works in Chromium,
    Firefox and WebKit. Otherwise: a canvas painter built on the shared
    geometry functions, held to the scripts' screenshots by a parity test.
  - **D12. Art fixes become shared pixel code** in `lib/effect-art/`, over a
    plain RGBA buffer, with resampling in that code so the command line and
    the app produce the same pixels. Decoding and encoding are supplied by
    the caller: `sharp` on the command line, the browser's decoder and
    encoder in a worker in the app. If browser-encoded PNGs miss byte
    budgets that `sharp` meets, the backend re-encodes the fixed PNG
    losslessly with Pillow; a new encoder dependency is the alternative and
    would need the owner's yes (G5).
  - **D13. SVG.** Validated on the server at the tool call. A Scene keeps
    the SVG file. For other kinds the page draws it as an image onto a
    canvas at the budget's size, then runs the fixes.
  - **D14. Preview.** The Generate page's preview gains an effect mode that
    applies the draft as the review session does: Avatar Effects through
    `applyAvatarVFXEffectById`, Particle Effects through the Avatar's
    particle controller, Scenes through the Scene layers. It keeps the
    page's Avatar picker (own and Included Avatars). A Library Gesture or
    Reaction plays under it through the existing clip player (R5.2).
  - **D15. Save and Open in creator reuse each creator's code.** The three
    save adapters are made callable outside their pages, as the Action
    creator's save was for #942. Open in creator passes the draft's id in
    the route search; the creator builds its document from the draft's
    definition and loads the draft's art through its own add-image
    functions.
  - **D16. Shared guidance lives in the backend package.** What an author
    needs from the four skills' references moves to
    `resources/authoring/`, with the two style reference images; the skills
    keep their commands and link to it (as D11 of #942 did for Gestures).
  - **D17. Draft kinds** `avatar_effect`, `particle_effect` and
    `scene_effect` join `gesture` and `reaction`, matching the content
    types. All three enter the schema and the API contract in Phase 3, so
    the contract changes once; the service refuses Particle and Scene
    drafts until Phase 5.
  - **D18. A deterministic author and image under `ANIMAMA_LLM_SKIP`**:
    one packaged example project for each kind and one packaged PNG, so
    journeys run without a provider.
  - **D19. Three pull requests**: Phases 0 to 4 (art with Avatar Effects,
    the spec's first delivery); Phase 5; Phases 6 to 8. Each is usable
    alone and has its own integration review and full pre-push run. The
    first two reference the parent issue and the last closes it.
  - **D20. Acceptance requests, reference effects and models.** Each
    request is judged against the Included effect the skills made for the
    same brief.
    - Avatar Effects: "a big sweat drop at the temple for a caught-out
      moment" against Sweat Drop; "a light bulb that pops on beside the
      head for a sudden idea" against Idea Bulb.
    - Particle Effects: "a glossy heart that swells, beats and bursts into
      little hearts" against Heart Burst; "a few gold glints twinkling
      around the head" against Twinkle Shimmer.
    - Scene Effects: "a confident glow with slowly turning rays and a few
      glints" against Emotion Confidence; "dense shock lines flickering in
      from every edge" against Fear B Background, which uses no image.
    - Models: `gpt-6-luna` on the ChatGPT plan connection at its default
      reasoning level, and the built-in OpenAI image model Phase 0 finds
      best, or others the owner names.
  - **D21. The assistant does not write whole-part face effects.** A
    `face_surface` attachment over a part's UV layout (`full` or `eyes`) is
    refused at the tool call with a plain reason, whatever the art route.
    The spec excludes generating that art (P3); refusing the attachment
    keeps the assistant from writing an effect whose art it cannot make.
    The person can still make one in the creator.

## Phased implementation

Each phase starts from the previous phase's commit and writes its tests
first. Phase 0 can start as soon as it is authorized. Phases 1 to 8 change
code that #942 Phases 4 to 7 add, so they start after that pull request is
merged. Phase 1 needs Phase 0's answers. Phase 3 needs Phases 1 and 2.
Phase 4 needs Phase 3. Phases 5 to 7 each need Phase 4 and run in order. A
finding that would change agreed behavior goes to the owner before the
phase it affects.

Module, route and table names are proposals; the implementing agent may
adjust them within the repository's layering. Each phase updates the
documentation its change makes incomplete, adds
`licenses/source-review.json` entries for its new files and runs
`python3 scripts/public-release/check_source.py`. No phase runs the full
pre-push suite. Each phase's commits, check record and numbered Code Review
Findings and Revisions are recorded under that phase as it runs.

### Workspace setup

After the owner authorizes the first phases:

1. Publish the agreed spec as a parent issue with the parent form's
   content, read it back, and refresh the spec file as a snapshot with the
   issue's URL and captured time (G8).
2. Create `feat/in-app-effect-generation` from this branch in the task's
   worktree, merge `origin/main`, and prepare dependencies as the
   [workspace guide](../../backend/operations/development.md#preparing-a-task-workspace)
   describes. Run `git lfs pull` before backend content tests.
3. Record G0 and the authorized phases here, link this plan at its reviewed
   revision in the issue, commit and push.

A task stack is started only when a phase needs one, with
`./reset.sh --name <name> --base-port <free port>`, recorded here with its
URL, and stopped after its last use.

### Phase 0: Feasibility trial

Review tier: standard. It adds developer tooling that sends model requests,
and no product code.

Requirements: checks C1 to C4; settles D9, D10, D11 and D12; evidence for
P4 and P6.

Gates: G1 before any plan request. G2 before any image request.

Steps:

1. **Page trial, no provider (C3).** Beside the existing
   `src/frontend/web/scripts/generation-trial*` files, add a trial page and
   a browser test that:
   - import the pure pixel functions of `effect-assets.mjs`, extracted into
     a browser-safe module, into a page and a worker; run check and fix on
     the Included Avatar Effect art and on images with seeded faults (a
     flat background, a checkerboard, wide margins, an oversized image);
     compare findings with `pnpm -s effects:assets check`; record the time
     for 1,024 px and 2,048 px images and the longest main-thread block;
   - encode the fixed pixels with the browser's PNG encoder and compare
     byte sizes with `sharp`'s for the same pixels (D12);
   - mount production Avatars for both Included Avatars in a page built
     from app modules, apply one Included Avatar Effect of each attachment
     kind and one Particle Effect, and run the visible-art count two ways:
     through a render target on an existing renderer and through a second
     renderer. Compare the counts with `pnpm -s effects check` for the same
     effects. Record time, the longest main-thread block and whether GPU
     memory returns after release, on the machine's GPU and on the software
     renderer (D10);
   - picture four Included Scenes (rays with scatter, lines with a flash,
     a marquee, focus lines) from page code by snapshotting the real
     layers, in Chromium, Firefox and WebKit, and compare each with the
     scripts' screenshot. If any engine refuses to give the pixels back,
     paint two layer kinds on a canvas from the shared geometry to size
     that alternative (D11);
   - draw three restricted SVG files as images onto a canvas at 512 px in
     the three engines and confirm no request leaves the page (D13).
2. **Authoring trial, live chat model (C1, C4).** Extend
   `scripts/generation_probe.py`, which builds its model client from the
   app's own composition. With the skills' guidance and D9's tools, for the
   six D20 requests: write the definition; for the two Particle requests
   try D9's three manifest approaches; send one repair request with real
   `effects check` findings and one frame-review request on a draft with a
   seeded visible fault. Ask for SVG art for three Scene items and two
   simple sprites. Wrap each result in an effect folder, with Included art
   standing in for image slots, and run `pnpm -s effects check` and
   `effects:render` on it. Record validity, findings, token use and time.
3. **Image trial, live image model (C2).** Read the provider's current
   documentation first. Add `scripts/image_model_probe.py`, composed from
   the app's credential resolver, with a request count file. On the
   built-in OpenAI connection, for four art briefs (an Ink sweat drop, a
   Marker heart, a glossy glint, a flat petal): request transparent PNGs
   with the style reference attached; record whether the alpha is real,
   the `effects:assets check` findings before and after the fixes, the
   time, the reported usage and the cost. Make three flipbook frames by
   editing the previous frame with the key as reference (P4). Then check
   from documentation whether a local OpenAI-compatible image server and a
   Google image model can be reached through an owner connection, and make
   one request to each only with the owner's yes for that provider.
4. Record the findings under Surprises & Discoveries, without account
   details. Decide D9's tool shape, D10's renderer, D11's method, D12's
   encoder, how an owner-added image model is probed without spending, and
   whether P6's numbers hold.

Checks: the browser test; `uv run --no-sync pytest -q` on the probes' test
files; `uv run ruff check` on the probes; `pnpm exec tsc -p
tsconfig.scripts.json --noEmit` and ESLint on the trial scripts from
`src/frontend/web`; the source check.

Completion: C1 to C4 are answered with numbers. D9 to D12 are confirmed or
revised. The owner decides what the answers change (G5) before the phase it
affects: frame-by-frame flipbooks (R2.8), the image limits (P6), what the
SVG fallback can promise (R2.2), a browser limit on Scenes, a new
dependency.

Bounds: at most 30 plan requests (G1) and 24 images within the amount the
owner sets (G2).

Recovery: the probes write to a scratch directory and no database row. The
plan probe is a second process over the stack's session file, so restart
the server after a probe session or sign in again.

### Phase 1: Art fixes, effect checks, sheets and guidance in app source

Review tier: high risk. It moves shared authoring code without changing
behavior, and packaging the guidance and style images changes the image
build and the desktop runtime's resource audit.

Requirements: R2.5, and the page's part of R2.6 to R2.8, R4.1, R4.2 and
R4.6; the constraints "One source of truth" and "Responsiveness".

Steps, tests first:

1. `lib/effect-art/`: the budgets, `checkArt`, `fixArt`, the line-boil
   frames, flipbook assembly and the three-backdrop preview, over a plain
   RGBA buffer, with the resampler Phase 0 chose. `effect-assets.mjs`
   becomes a command line over it and keeps `sharp` for decoding and
   encoding. `pnpm -s effects:assets` prints what it printed before on
   captured commands; where the resampler changed pixels, the difference is
   measured and recorded.
2. `workers/effect-art-worker.ts` and its client: decode, check, fix,
   derive and encode off the main thread.
3. `lib/avatar/effect-authoring/`: the session, stage and tile layout move
   from `scripts/effect-render/`; `effectChecks.ts` holds the per-kind
   validation (through the creators' own validators), the attachment
   diagnostics and the visible-art count; `effectSheet.ts` draws one sheet
   for each Included Avatar and takes no other Avatar (T4). The script page
   imports them. `pnpm -s effects check` and `effects:render` give the same
   results as before on captured cases.
4. Guidance (D16). Move to `src/backend/animama/resources/authoring/` what
   an author needs: the art brief and prompt template with the two styles
   and the budgets; what an Avatar Effect is, its definition fields and
   recipes; Particle Effect layers, the effect folder and the three.quarks
   forms the creator saves; Scene layers and focus lines; the interview
   topics. Package the two style reference images beside it. The skills
   keep their commands and link to the moved text. Update the guidance
   loader, the packaging audit and its count test, and confirm the wheel
   and the frozen desktop runtime contain the files.
5. Parity. A test runs the same effects through the command line and the
   page: a clean effect of each kind the phase covers, one with a seeded
   fault for each check, and one that does not load.

Checks: the touched Vitest files; `pnpm check`; `pnpm web:lint`;
`pnpm web:test:browser` for the art, check and render tests;
`pnpm -s effects:assets check`, `effects check` and `effects:render` on
Included effects against their output before the move;
`uv run --no-sync pytest -q tests/test_authoring_guidance.py
tests/test_desktop_runtime_packaging.py`; the source check.

Completion: the app can fix art, check an Avatar Effect and render its
sheets with the code the skills use, and the parity test passes.

Gates: the owner reads the moved guidance and approves the style images as
shipped files (G6). One real skill run follows the move, on a D20 request.

Recovery: the phase moves code and text. Reverting its commits restores the
script-only versions.

### Phase 2: Image models

Review tier: high risk. Schema, the shared model catalog contract, provider
credentials and a new outbound request.

Requirements: R3.1, R3.2, R3.5 and R3.6 (the client's part); the
constraints "Local compositions only" and "Provider terms"; T12 to T14 and
T17.

Steps, tests first:

1. Read the provider's current documentation and record the endpoints,
   fields, limits and prices used, as
   [the model guide](../../backend/runtime/adding-ai-models.md) requires.
2. `MODEL_KIND_IMAGE` in the domain, the ORM CHECK and a new Alembic
   revision; built-in rows on the `openai` connection with image token
   prices; `accepts` text and image, `produces` image. Regenerate the model
   seed.
3. Exclude `image` rows wherever a chat or embedding row is chosen: model
   roles, chat profiles, the assistant's chat model check. Hide them in the
   catalog policy outside the local composition (T17).
4. Let the owner add an image model to a connection that speaks an OpenAI
   protocol, probed the way Phase 0 decided. Refuse the ChatGPT plan and
   Anthropic connections.
5. The `ImageModelClient` port and its OpenAI Images adapter (D5): a
   request with a prompt, a size, a transparency flag and optional
   reference images; a result with image bytes, a media type and usage.
   Inline data only (T13). Map a missing key, a rate limit, a refusal, an
   unverified organization and other provider errors to stable codes
   (R3.6). The stand-in under `ANIMAMA_LLM_SKIP` (D18).
6. Model settings: image models are listed and added under a connection
   with the existing components, labelled by kind.
7. Regenerate the client with `pnpm openapi-ts`; bump `local-http` and the
   affected packages as the contract rules require.
8. Start the ADR for image models and effect drafts, as proposed.

Checks: the touched backend tests, with the catalog policy, role resolver,
model configuration, inventory and OpenAPI export files; `ruff`, the format
check and `mypy`; `pnpm openapi-ts:check`, `packages:build`,
`packages:check`, `packages:test`, the touched web tests, `pnpm check` and
`pnpm web:lint`; the source check.

Completion: an image row can be listed, added, chosen and called in the
local composition, the hosted catalog lists none, and no chat path accepts
one.

Recovery: the revision only widens a CHECK constraint; its downgrade
restores the old one after removing `image` rows.

### Phase 3: Effect drafts in the assistant's backend

Review tier: high risk. Schema, API, untrusted model output, stored files
and spend.

Requirements: the backend's part of R1, R2.1 to R2.4, R2.9, R3.3 to R3.7,
R4.1, R4.3, R4.5 to R4.7, R6 and R10; T11 to T16, T18 and T19.

Steps, tests first:

1. Kinds and storage (D2, D3, D17): widen the draft `intent` CHECK in a new
   revision; the effect project's schema and its server validation
   (`AvatarEffectDefinitionV2`, D21's refusal, the art plan's shape and
   bounds); the draft-files table and storage with T19's caps; restore and
   discard carry the art.
2. Routes, all withheld by `content_generation`: read a draft file; upload
   a fixed image with its art report for a draft version; replace an image
   with the person's own file (R2.9); upload the art sheet for a review
   (held for the request only, as review frames are). The check report's
   schema gains the effect categories: definition, limits, art,
   attachment, visibility and, for Phase 5, particles.
3. The run (D8): the art step with P6's limits and a wait for the page's
   art reports; the art review pass; repairs that edit the definition and
   SVG; the frame review. New stream events tell the page which images to
   fix and when to send the art sheet, and progress gains the art steps
   (R10.1). A run records images generated and, where the row is priced,
   their cost (R3.7).
4. Tools (D4, D9) and prompts from the packaged guidance. SVG is checked
   at the tool call (T11). The route rule (R2.2) is applied on the server:
   supplied art first; an `image_model` slot is refused without an image
   model, with a result that says to write SVG; a draft whose Avatar or
   Particle art is SVG is flagged so the page can say it is a simple drawn
   shape.
5. References (R1.8): a portable Library effect as a starting point or an
   example, read on the server with its art copied into the new draft;
   non-portable items are refused before any byte is opened.
6. The run request gains the image model and checks it (D7). Batches plan
   effect kinds (R1.7), and image limits count across a batch.
7. The deterministic author and image (D18).
8. Regenerate the client; bump the contract once for all three kinds.

Checks: `uv run --no-sync pytest -q tests/test_generation_*.py` with the
guidance, inventory, OpenAPI export and content save files; the generation
files with two workers, three times; `ruff`, the format check and `mypy`;
the import boundary test; `pnpm openapi-ts:check` and the package checks;
the source check.

Completion: with the deterministic author, a run produces an Avatar Effect
draft with stored art, survives a restart, restores its previous version
with that version's art, and leaves no file after discard. Mutation checks
show that dropping the SVG check, an image limit, the route rule or the
image-model check each fails a test.

Recovery: the revision adds a table and widens a CHECK. Its downgrade drops
the table and removes effect drafts before restoring the constraint.

### Phase 4: Avatar Effects on the Generate page

Review tier: high risk. It carries the rule that frames come only from the
Included Avatars, and it changes how the Avatar Effect creator's save is
called.

Requirements: the page's part of R1, R2.6, R2.7, R2.9, R3.2 to R3.4, R3.7,
R4.2, R4.4 to R4.7, R5, R6 and R10.

Steps, tests first:

1. Asking: the page's new-draft kind gains Avatar Effect; references gain
   the Library effect pickers and "use as art" for an attached image.
2. Art: on the stream's request the page fetches each image, turns SVG into
   PNG, runs the art worker, uploads the result and its report, and shows
   the art on the three backdrops with text alternatives. Art warnings are
   worded in the `generate` catalog. Replace and "make again" are on the
   art (R2.9).
3. Checks: a hook beside `useDraftWorker` runs the effect checks in slices
   on the preview's renderer and sends the report. It also applies the
   draft on the chosen preview Avatar and reports the face parts or bones
   that Avatar lacks, as a note from a fixed vocabulary (R4.4).
4. Sheets: the art sheet and the frame sheets, uploaded on request.
5. Preview (D14): the effect mode, with replay and a held view, and a
   Library Gesture or Reaction to play under it (R5.2).
6. The draft card: kind, status, art, warnings and notes, Save, and Open
   in creator. Save calls the Avatar Effect creator's save adapter (D15);
   a batch saves as #942's batches do.
7. Open in creator: `/avatar-effects/new` accepts a draft in its search
   and loads the definition and art (D15).
8. Models: the image model choice in the model control and in setup, with
   R3.3's wording, and images used beside token use.
9. Interface text in all five locales; journeys with the deterministic
   author: request, art on the backdrops, the draft on the chosen and each
   Included Avatar, a revision, Save, and the effect open in the creator
   after a reload; a run with no image model that ends with SVG art and the
   "simple drawn shape" notice; an attached image used unchanged.
10. Update the feature, model settings and creator documentation, and the
    glossary entries for the content assistant, a draft and a model
    connection's kinds.

Manual check (G1, G2): the two Avatar Effect requests of D20 on live
models, at most ten runs and the approved image amount.

Checks: the touched Vitest files; `pnpm check`; `pnpm web:lint`;
`pnpm web:test` through a heavy slot; `pnpm web:test:browser` for the
render tests; `pnpm prettier:check`; `pnpm e2e:test:fast` on a disposable
built stack; the source check.

Completion: the spec's first delivery works end to end with the
deterministic author and, after the manual check, on live models. Then the
integration review of Phases 0 to 4, the full pre-push suite on the
candidate (G3) and the first pull request.

Recovery: interface and client code only; reverting the phase's commits
removes it.

### Phase 5: Scene and Particle Effects

Review tier: high risk. It turns on two draft kinds and adds the Scene
picture method.

Requirements: R7, R2.3, R2.4, and R4.1, R4.2 and R4.6 for these kinds.

Steps, tests first:

1. The Scene picture method Phase 0 chose (D11), with a parity test
   against the scripts' screenshots for the four trial Scenes, and the
   chat-shaped sheet.
2. Scene drafts: server validation with the Scene definition validator and
   the emoji refusal; the page's limits, listed-image and visible-art
   checks; SVG kept as a file (R2.3); Included stickers through `list_art`
   (R2.4); both kinds, background layers and focus lines.
3. Particle drafts: the tool shape Phase 0 chose (D9); the page's
   readiness rules, particle estimate, per-texture budgets by tile use and
   the built-in name collision check; built-in textures through
   `list_art`; only the forms the creator saves as written (R7.1).
4. Preview, the draft card, Save through the two save adapters and Open in
   creator for both kinds, with the Particle creator's Save notices shown.
5. The deterministic examples, journeys for each kind including one made
   on a chat model alone (R7.3), interface text and documentation.

Manual check (G1, G2): the four Scene and Particle requests of D20.

Checks: as Phase 4, with `uv run --no-sync pytest -q
tests/test_generation_*.py`.

Completion: both kinds work end to end. Then the integration review of the
phase, the full pre-push suite (G3) and the second pull request.

### Phase 6: Effects made for a Gesture or Reaction

Review tier: high risk. Save order and recovery across several items.

Requirements: R8.

Steps, tests first:

1. A tool in the Gesture write and revise passes creates a linked effect
   draft, at most three for a draft (R8.4), after the guidance's
   reuse-first rule (R8.1). The linked draft gets its own art step, checks
   and status.
2. The Gesture draft's events name the linked draft; the preview builds
   its entries from it, so they play together (R8.2).
3. Save: each linked effect is saved first through its creator's save,
   the Gesture's dependency is rewritten to the saved item, then the
   Gesture is saved. A failure is reported on its item and leaves the
   Gesture unsaved; an effect already saved is reused on retry (R8.3).
4. This applies wherever #942 lets a draft place effects (R8.5), following
   that plan's G9 outcome.
5. Journeys: a Gesture that needs a missing effect; a failed effect save.

Checks: as Phase 5.

Completion: the two journeys pass, and discarding a Gesture draft removes
its unsaved linked effects.

### Phase 7: The effect creators

Review tier: standard. Interface behavior on existing routes.

Requirements: R9.

Steps, tests first:

1. Give `CreatorGenerateControl` a small interface in place of the Action
   creator's context: prepare the open document for a run, report a
   pending edit, apply a result as one undoable change.
2. Implement it in the three effect creators on their document history, so
   an applied result and its art undo together, and mount the control
   where it does not affect the panels' sizing.
3. The creator scope takes the effect kinds. Save keeps a Local effect's
   identity, and an Included effect becomes a new Local effect as today
   (R9.2).
4. Journeys for one creator of each kind; interface text and
   documentation.

Checks: as Phase 4.

Completion: from each effect creator a revision appears as an unsaved
change, can be undone, and saves under the same identity.

### Phase 8: Acceptance and closing records

Review tier: light.

Steps: the owner's comparison of D20 (G4); the packaged desktop check
(G7); the ADR completed; the skills' documentation current; delivery links
in the issue. Then the integration review of Phases 6 to 8, the full
pre-push suite (G3) and the third pull request, which closes the parent
issue.

## Final integration review

One for each pull request (D19), covering combined acceptance for its
phases and any light phase without its own review. Findings, revisions and
remaining gates are recorded here. The full pre-push suite runs once on
each final candidate after the review, and its results go in the pull
request.

### Gates

- **G0.** Owner review of this plan, including D1 to D21. Passed on
  2026-12-13.
- **G1.** A live ChatGPT plan account for Phase 0 and the manual checks.
  The account holder signs in themself. At most 30 requests in Phase 0 and
  ten runs in each later manual check.
- **G2.** Image-model spend. The owner approves an amount before Phase 0
  step 3 and before each manual check that makes images. A provider other
  than the built-in OpenAI connection needs its own yes.
- **G3.** Owner agreement to each full pre-push run.
- **G4.** Owner acceptance: the D20 comparison, and a visual check of
  effect drafts on the Generate page and of the control in the effect
  creators.
- **G5.** The owner's decisions after Phase 0, listed under that phase.
- **G6.** Owner approval of new shipped material: the effect guidance, the
  style reference images with their licence entries, and the packaged
  example effects and image.
- **G7.** A packaged desktop build with a fresh profile: an effect run
  completes, the art fixes run, and a draft saves. The agent drives the
  app only after the owner's go-ahead.
- **G8.** Publication of the spec as the parent issue, at workspace setup.
  Passed on 2026-12-13 (#998).

Outside this repository: at its next repin, Animama Cloud admits each new
`local-http` major, keeps `content_generation` false, and gains the image
rows in the model seed, which the catalog policy hides. No Cloud work is
part of this plan.

## Validation and acceptance

Each line of the spec's acceptance and the evidence that establishes it:

| Spec criterion | Evidence | Phase |
| --- | --- | --- |
| Requests judged against Included effects | The owner's comparison of D20 (G4) | 4, 5, 8 |
| Journey for each kind | Fast browser journeys with the deterministic author | 4, 5 |
| No image model: SVG art with its notice; Scene and Particle on a chat model alone | Journeys | 4, 5 |
| Attached image used unchanged | Backend test and a journey | 3, 4 |
| Art fixed, warned or refused | Unit tests on `lib/effect-art/` and the upload route | 1, 3 |
| Seeded faults repaired or warned; unloadable never playable; parity with `effects check` | Run tests, page tests and the parity test | 1, 3, 4 |
| SVG and image refusals | Backend tests (T11, T12) | 3 |
| Built-in and owner-added image models; plan lists none; failures keep the draft | Backend tests; the manual check for a live call | 2, 3, 4 |
| Image limit, images shown, cost when priced | Run tests and a page test | 3, 4 |
| No-image chat model disables the reviews | Run test and page test | 3, 4 |
| Frames only on Included Avatars; non-portable unreadable | Tests on the sheet renderer and the reference reader | 1, 3 |
| Gesture with a linked effect | Journeys | 6 |
| Effect creators keep identity and undo | Journeys | 7 |
| Stop, restart and discard | Backend and page tests | 3, 4 |
| Hosted exposes nothing | Inventory, capability, catalog policy and hosted-composition tests | 2, 3 |
| Suites and documentation | The full pre-push run on each candidate (G3) | 4, 5, 8 |

Not established by any automated check: whether an effect reads as its
brief at chat size, the quality of generated art, and motion that stills
cannot show. Those rest on the owner's look (G4).

## Idempotence and recovery

- A run changes a draft only when a pass leaves a valid project, as in
  #942. A stopped or failed run keeps finished drafts and finished images
  (R10.2). Images made for a version that never became a draft are deleted
  when the run settles.
- Image requests are not replayed on resume. A retry is a new request the
  person starts, and it counts against the limits again.
- Uploading a fixed image or a report twice for the same version is safe:
  the second replaces the first, and a stale version is refused.
- Save of a Gesture with linked effects can be repeated: an effect already
  saved is reused, and the Gesture is saved only once all are.
- Each Alembic revision in this plan widens a constraint or adds a table.
  Downgrades remove the new rows first. Installed desktop profiles upgrade
  in place (ADR 0035).
- The moved scripts keep their commands, so the skills work at every
  phase boundary.

## Outcomes & Retrospective

None yet.
