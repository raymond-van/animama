# Generate effects in the app: art, then Avatar, Particle and Scene Effects

Status: Agreed
Owner decision: accepted as written by the owner on 2026-11-28, including
decisions 1 to 11 and the choices this draft proposed (P1 to P13), and
approved again on 2026-12-13. Revised by the owner on 2026-12-13 after the
feasibility trial (decisions 12 to 14).
Authority: [#998](https://github.com/raymond-van/animama/issues/998). This
file is a snapshot of that issue captured 2026-12-13T21:22:34Z; change the
issue, not this file.

## Problem and intended users

The content assistant on the Generate page writes Gestures and Reactions
([#942](https://github.com/raymond-van/animama/issues/942)). For effects it
can only place ones already in the Library on a Gesture draft's timeline. It
cannot make an effect, and #942 lists two later slices for that: effect art,
and generating Avatar, Particle and Scene Effects.

Making an effect today takes the repository agent skills
(`animama-effect-assets`, `animama-avatar-vfx`, `animama-particle-vfx` and
`animama-scene-vfx`), a source checkout, an agent CLI and an image generator
outside the app. The art checks and fixes, the visible-art check and the
review renders run from `pnpm` scripts, and saving drives a creator in a
headless browser. Inside the app the three effect creators are manual, and
nothing produces art: the backend has no image generation, and the chat
models the assistant uses do not return raster images.

An effect is a definition plus art. A chat model can write the definition as
it writes a clip. Art is the harder half. Every Avatar Effect owns its art.
A Particle Effect needs textures, though the creator has built-in ones. A
Scene Effect needs images only for its tile, marquee and scatter layers.

Intended users are people who run Animama locally, in the desktop app or a
self-hosted stack, and want effects for their Gestures and Reactions without
drawing skill or developer tooling. The maintainer also gains an effect
authoring loop beside the live Avatar.

## Goals, scope and non-goals

Goals:

- Ask for an Avatar, Particle or Scene Effect in words, watch the draft play
  on an Avatar, revise it by chat and save it as Local content.
- Get an effect's art from an image model on the person's own Model
  connection, from the person's own image, or as SVG the chat model writes.
- Keep effect generation usable with no image model set up.
- Approach the quality of the effect skills without making the person wait
  on, or be blocked by, their checks.
- Let a Gesture or Reaction request create the effect it needs when the
  Library has none.
- Revise an open effect from its creator.

This spec extends the assistant that #942 delivers. Everything #942 sets for
the assistant applies unless this spec says otherwise: its conversations,
drafts, runs, model choice, references, limits and privacy rules.

Non-goals:

- The hosted composition.
- Image generation through the ChatGPT plan connection, which offers none.
- Sounds. A generated effect is silent; a sound is added in its creator.
- Art for a whole face part laid over its UV layout (face skin, irises,
  lashes). Decals on the under-eye, cheek and mouth areas are in scope.
- Promoting an effect to Included content, and equipping generated content.
- Effect tools in the connector for a person's own Claude client (#942 R9).
- An Anima generating effects during an ordinary chat.
- A general image generator: art is made only as part of an effect.
- A redesign of the Generate page or the effect creators.

## Required behavior

"The assistant" is the content assistant. "Art" is any image an effect uses:
an Avatar Effect's image or flipbook sheet, a Particle texture or sprite
sheet, a Scene tile or item.

### R1: Effect drafts

- **R1.1** On the Generate page a request may ask for an Avatar Effect, a
  Particle Effect or a Scene Effect. Each is a draft in the conversation's
  list with its kind, status and warnings, beside Gesture and Reaction
  drafts.
- **R1.2** An effect draft holds what its creator's Save needs: the
  definition (an `animama/avatar-effect/2` definition, a Particle Effect's
  settings and three.quarks manifest, or an `animama/scene-effect/1`
  definition), its art, and a name and description.
- **R1.3** The assistant may ask one short set of questions when the request
  leaves the effect open (what it expresses, the moment it plays, how loud,
  held or timed). The person can skip them.
- **R1.4** A follow-up message revises the selected draft: its definition,
  its art or both. The person can restore the version from before the last
  revision, art included.
- **R1.5** Save stores the draft as Local content through the same save path
  as its creator. The saved effect opens in its creator and can be edited
  there. Saving is always the person's action.
- **R1.6** "Open in creator" moves a draft and its art into the creator as an
  unsaved document.
- **R1.7** One request may ask for up to ten effects, with each draft's own
  status, as batches work in #942 (R7.4).
- **R1.8** The person can pick a portable Library effect as a starting point
  or as an example. Non-portable content cannot be picked.

### R2: Art

- **R2.1** Art comes by one of three routes: an image model (R3), an image
  the person attaches to the request, or restricted static SVG that the chat
  model writes.
- **R2.2** Which route applies:
  - Art the person supplies for an effect is used as given, ahead of any
    other route.
  - With an image model set up, Avatar Effect art and Particle textures come
    from it.
  - For Scene tile, marquee and scatter items the assistant may write SVG
    even when an image model is set up.
  - With no image model, or when the person asks, the assistant writes SVG
    for Avatar Effect art and Particle textures too. The draft then says the
    art is a simple drawn shape and not one of the hand-drawn styles.
- **R2.3** A Scene Effect keeps SVG art as an SVG file, as a Local Scene
  already allows. For an Avatar Effect or a Particle texture the app turns
  the SVG into a PNG.
- **R2.4** An effect that needs no new art uses none. A Scene may use only
  its drawn layers (solid, gradient, pattern, rays, lines, entry flash, focus
  lines) or the Included stickers, and a Particle Effect may use the
  creator's built-in textures.
- **R2.5** Art for an image model is requested in the style its use calls
  for: one of the two hand-drawn styles (Ink or Marker) for Avatar Effect
  art, glossy sprites for Particle textures, flat motifs for Scene art. The
  assistant follows the same art guidance as the skills.
- **R2.6** Every image, from any route, is checked against the budget of its
  use and fixed automatically where it can be: a flat or checkered
  background is removed, near-opaque and faint transparency is settled,
  margins are trimmed and padded where the use allows, and the image is
  shrunk to its budget. The draft shows the result on dark, light and
  checkered backdrops.
- **R2.7** What the fixes cannot resolve is listed on the draft as warnings.
  Art warnings never block Save. Only the limits Save already applies to an
  effect's images do.
- **R2.8** An Avatar Effect's art may be a line-boil flipbook that the app
  derives from one key image, with no further generation. A flipbook drawn
  frame by frame is not part of this work (decision 12).
- **R2.9** The person can replace any image of a draft with their own file,
  or ask the assistant to make it again.

### R3: Image models

- **R3.1** An image model is a model of a Model connection. The built-in
  OpenAI connection offers its image models with the person's OpenAI key. A
  connection the person adds may offer image models when its server
  generates images, local servers included.
- **R3.2** The person chooses the assistant's image model. The choice is
  remembered and is separate from the assistant's chat model.
- **R3.3** Setup and the model control say plainly that the ChatGPT plan
  connection and the Anthropic connection make no images, that an API key or
  a local image server gives image models, and that without one art comes
  from the person's own images and from SVG.
- **R3.4** No image model is ever required. With none chosen, every effect
  kind can still be generated through the other two routes.
- **R3.5** With an image model that cannot return transparency, the app's
  background removal (R2.6) applies. With one that cannot take a reference
  image, style references and frame-by-frame flipbooks are unavailable and
  the app says why.
- **R3.6** A missing key, a rate limit, a refused request or a provider
  error fails the affected image with a plain message. The draft and the
  conversation are kept, and the person can retry, choose another image
  model or supply the art. A refusal is not retried automatically.
- **R3.7** Image generation runs without a confirmation step, inside fixed
  limits on images per effect, regenerations per image and images per
  request. The run shows how many images it generated, and an estimated cost
  when the app knows the model's price.

### R4: Checks, repair and review

- **R4.1** Every effect draft is validated as Save validates it: the
  definition (with the faulty field named), the kind's limits, the art
  limits and, for a Particle Effect, the creator's readiness rules and its
  estimate of particles alive at once against the declared budget and the
  runtime limit. A draft the app cannot load is never shown as playable or
  offered for Save. The assistant repairs it, or the draft is marked failed
  with the reason.
- **R4.2** Every loadable draft is applied on both Included Avatars. A
  missing face part, bone or image is a failed check. So is art that changes
  nothing visible on an Included Avatar at any checked time across the
  effect's life.
- **R4.3** The assistant repairs failed checks itself for up to three
  rounds. What remains is listed on the draft as warnings in plain words.
  Warnings never block Save.
- **R4.4** When the Avatar the person chose for the preview lacks a face
  part or bone the effect needs, the draft carries a note that says so. The
  note is not a failed check.
- **R4.5** With a chat model that accepts images, the assistant looks at
  each new image once, on dark and light backdrops, and may ask for it to be
  made again once. Art the person supplied is never replaced; the assistant
  reports what it sees as a warning.
- **R4.6** With such a model the assistant then looks at rendered frames of
  each draft version: one sheet for each Included Avatar across the effect's
  life, in front, three-quarter and face views, or a chat-shaped view for a
  Scene. It accepts the draft or makes one edit, which is checked once more.
  The app renders the frames itself.
- **R4.7** With a chat model that does not accept images, R4.5 and R4.6 are
  unavailable and the app says why. The checks in R4.1 and R4.2 still run.

### R5: Preview

- **R5.1** The selected effect draft plays in the preview on an Avatar the
  person picks from their own Avatars and the Included Avatars, with replay
  and a held or looping view. A Scene shows behind and in front of the
  Avatar as chat draws it.
- **R5.2** The person can play a Library Gesture or Reaction under the
  effect, to judge art that sits on a moving hand or among a Reaction's other
  effects.

### R6: Avatar Effects

- **R6.1** R1 to R5 apply to Avatar Effects in every attachment: floating on
  the face, a painted decal, on a body point, a sticker beside the Avatar
  and the silhouette.
- **R6.2** The assistant picks the attachment, region, face options, look
  and motion from the request and the shared guidance, and says which
  Reaction intensities the effect suits in its description.

### R7: Particle and Scene Effects

- **R7.1** R1 to R5 apply to Particle Effects. The assistant writes only the
  three.quarks forms the creator saves as written, so a saved draft opens in
  the creator with every emitter editable.
- **R7.2** R1 to R5 apply to Scene Effects of both kinds: background layers
  and focus lines.
- **R7.3** A Scene or Particle draft can be generated on a chat model alone,
  with no image model and no attached image (R2.4).

### R8: Effects made for a Gesture or Reaction

- **R8.1** When a Gesture or Reaction request needs an effect, the assistant
  first looks for a Library effect it can place with per-use overrides
  (#942 R7.3). It creates a new effect only for new art or a new attachment
  kind.
- **R8.2** A new effect made this way is its own effect draft, linked to the
  Gesture or Reaction draft that plays it. The preview shows them together.
- **R8.3** Saving the Gesture or Reaction first saves each linked effect
  draft as a Local effect, then records it as a dependency. A failed save is
  reported per item, and the Gesture or Reaction is not saved without its
  effects.
- **R8.4** One Gesture or Reaction draft may bring at most three new
  effects.
- **R8.5** This applies wherever #942 lets a draft place effects.

### R9: The effect creators

- **R9.1** The Avatar Effect, Particle Effect and Scene Effect creators show
  the Generate control that the Gesture and Reaction creators have. It opens
  the same assistant, scoped to the open effect.
- **R9.2** The assistant revises the open Local effect. Its change appears as
  an unsaved change the person can undo, and the creator's Save keeps the
  effect's identity. An Included effect is customised into a new Local
  effect, as the creator does today.

### R10: Runs

- **R10.1** Progress names the step in plain words, including making art,
  checking art, writing, checking, repairing and reviewing frames.
- **R10.2** Stopping a run keeps finished drafts and finished images. An
  unfinished draft is kept only if it loads.
- **R10.3** Effect drafts and their art survive closing and restarting the
  app. Discarding a draft or its conversation removes its stored art. A
  saved effect no longer depends on its draft.
- **R10.4** Token use, cost and the plan notice follow #942 (R6.3). Image
  use is shown beside them (R3.7).

## Constraints

- **Depends on #942.** This work builds on the assistant's batches, effects
  on the timeline and references (#942 Phases 4 to 7) and starts after they
  are merged.
- **Local compositions only.** The hosted composition exposes neither effect
  generation nor image models. No Animama Cloud change is part of this work.
- **Existing interface.** The Generate page, its draft list and the three
  effect creators are extended with their existing components.
- **Provider terms.** Images are requested only from a key-based or local
  Model connection the person chose. The ChatGPT plan connection is never
  asked for an image. Every generation starts from the person's own message.
- **Content rules.** Saves go through the typed save path (ADR 0004). Avatar
  Effect definitions and per-use overrides follow ADRs 0015 and 0025. Sound
  rules (ADR 0022) are untouched. Non-portable content (ADR 0018) cannot be
  a starting point or example, and its data is never sent to a model.
- **Untrusted output.** A definition is validated before the app loads it.
  SVG passes the restricted static SVG rules before it is drawn, turned into
  a PNG or saved. Images from an image model or an upload are decoded under
  the bounded limits chat images use. The app never fetches a URL that a
  model names. The assistant's tools stay limited to authoring.
- **Privacy.** A request, its art prompts and its reference images go only
  to the providers of the chat model and the image model the person chose,
  and the app shows which model makes images. Frames sent to a model are
  rendered on the Included Avatars; the person's own Avatar is never shown
  to a chat model or an image model. An image the person attaches reaches
  the chat model as reference images do, and reaches an image model only
  when the person asks for art based on it.
- **One source of truth.** The app and the effect skills share the check
  logic, the art fixes and the authoring guidance. The skills keep working,
  and the app and `effects check` report the same findings for the same
  effect.
- **Cost bounds.** Repair rounds, effects per request, new effects per
  Gesture, images per effect, regenerations per image, images per request
  and frames per review are fixed limits.
- **Responsiveness.** The stop control and the interface stay responsive
  while art is fixed and checks run. The preview uses one Avatar canvas at a
  time.
- **Schema and API.** Stored effect drafts and image-model settings change
  the schema only through a new Alembic revision with the ORM change (ADR
  0035). API changes regenerate the frontend client.
- **Language and accessibility.** Interface text is localised, and the
  assistant converses in the UI locale (ADR 0024). Backdrop previews of art
  carry text alternatives.
- **Licensing.** Every file the app ships for this work, the style
  reference images included, has a licence inventory entry that permits
  redistribution. The creator's built-in textures keep their own records.
- **Records.** The change needs an ADR for image models and effect drafts,
  and glossary updates for the content assistant, a draft and a Model
  connection's model kinds.

## Acceptance criteria

- [ ] The owner runs one or two agreed requests for each effect kind on a
  named chat model and a named image model, and judges each saved effect
  against the Included effect the skills made for the same brief. The plan
  names the requests, the reference effects and the models.
- [ ] A browser journey covers a request for an Avatar Effect, its art
  shown on the three backdrops, the draft playing on the chosen Avatar and
  on each Included Avatar, a revision by chat, Save, and the effect opening
  in the Avatar Effect creator after a reload. Journeys cover the same for a
  Particle Effect and a Scene Effect.
- [ ] With no image model set up, an Avatar Effect is generated with SVG art
  and its draft says the art is a simple drawn shape. A Scene and a Particle
  Effect are generated on a chat model alone.
- [ ] An attached image becomes an effect's art unchanged in subject, and is
  never regenerated.
- [ ] Tests show that an image with a flat background, wide margins and a
  size over budget comes out transparent, trimmed and within budget; that an
  image the fixes cannot resolve leaves a warning and still saves; and that
  an image over Save's own limits cannot be saved.
- [ ] Tests show that a draft with a seeded fault (a missing face part, art
  that shows nothing, a particle estimate over budget) is repaired or kept
  with a visible warning; that an unloadable definition reaches neither the
  preview nor Save; and that the app and `effects check` report the same
  findings for the same effect.
- [ ] Tests show that SVG outside the restricted rules is refused before it
  is drawn or saved, and that an oversized or undecodable image from an
  image model is refused.
- [ ] An image model on the built-in OpenAI connection and one on a
  connection the person added each generate art. The ChatGPT plan connection
  lists no image model. A refused or failed image leaves the draft and the
  conversation intact with a plain message.
- [ ] A run stops at its image limit, shows the images it generated, and
  shows an estimated cost when the model's price is known.
- [ ] With a chat model that does not accept images, the art review and the
  frame review are disabled with an explanation and the checks still run.
- [ ] Tests show that frames and art sent to any model are rendered on the
  Included Avatars only, and that non-portable effects cannot be picked or
  read.
- [ ] A Gesture request that needs a missing effect produces a linked effect
  draft; saving the Gesture saves the effect first and records the
  dependency; a failed effect save leaves the Gesture unsaved with the
  reason shown.
- [ ] From each effect creator, a revised Local effect keeps its identity on
  Save, and the change can be undone before Save.
- [ ] Stopping a run keeps finished drafts and images. Restarting the app
  restores effect drafts with their art, and discarding removes the stored
  art.
- [ ] The hosted composition exposes neither the routes, the interface nor
  image models.
- [ ] Backend tests, `pnpm verify` and the affected browser tests pass. The
  feature, model settings, creator and skill documentation describe the
  behavior.

## Open questions and decisions

Decided by the owner (2026-11-28):

1. **One spec, art first.** One spec covers effect art and all three effect
   kinds, and art comes before effects that need none.
2. **First delivery.** Art ships together with Avatar Effects, the kind that
   cannot exist without art. Scene and Particle Effects follow.
3. **Art routes.** An image model on the person's own key (the direction
   agreed in #942), the person's own image, SVG written by the chat model
   for Scene items, and SVG turned into PNG for Particle and Avatar art.
4. **When SVG is used for Particle and Avatar art.** As the fallback when no
   image model is set up, or when the person asks (R2.2).
5. **Image model providers.** Any image-capable Model connection, not a
   named list (R3.1).
6. **Art clean-up.** Fix automatically and warn on the rest; only Save's
   existing limits block Save (R2.6, R2.7).
7. **Checks.** Everything `effects check` covers, plus a note about the
   person's own Avatar (R4.1 to R4.4).
8. **Frame review.** Each new image once, then the effect on the Included
   Avatars (R4.5, R4.6).
9. **Image spend.** Fixed limits and visible use, with no confirmation step
   (R3.7).
10. **Acceptance.** Against the Included effects the skills made, not fresh
    skill runs.
11. **Placement.** The Generate page first; the effect creators get the
    Generate control in a later phase (R9).

Decided by the owner after the feasibility trial (2026-12-13):

12. **Frame-by-frame flipbooks are out.** In the trial, frames edited from
    the previous one kept their look but barely followed the change asked
    for. Line-boil flipbooks stay (R2.8).
13. **Image limits are doubled** to eight generated images an effect and
    eighty a request, with one regeneration an image (P6, R3.7).
14. **The rest stays as written.** The SVG fallback promises simple drawn
    shapes and never a hand-drawn style (R2.2). Image models are reached
    through any image-capable Model connection, with no provider added or
    removed (R3.1). The style reference image is attached as planned and
    is compared with and without at the first live check.

Proposed by this draft and accepted by the owner on 2026-11-28:

- **P1** Phase order: art with Avatar Effects on the Generate page; Scene and
  Particle Effects; effects made for a Gesture or Reaction (R8); the effect
  creators (R9).
- **P2** Generated effects are silent (non-goal: sounds).
- **P3** Whole-part face art over a UV layout is not generated; decals are.
- **P4** Line-boil flipbooks are in scope; frame-by-frame flipbooks are not
  (decision 12, R2.8).
- **P5** Ten effects a request (R1.7) and three new effects a Gesture or
  Reaction draft (R8.4).
- **P6** Image limits: eight generated images an effect, one regeneration
  an image, eighty images a request. The owner doubled the first and last
  on 2026-12-13 (decision 13); the draft proposed four and forty.
- **P7** The image model is its own remembered choice (R3.2).
- **P8** Frames and art shown to any model use the Included Avatars only.
- **P9** An attached image reaches the chat model as reference images do,
  and an image model only on request.
- **P10** Promotion, equipping and connector tools are non-goals.
- **P11** A Library Gesture or Reaction can play under an effect in the
  preview (R5.2).
- **P12** Reuse before adding (R8.1), as the skills rule.
- **P13** The provider's own safeguards apply to image requests, as they do
  to the assistant's chat requests in #942. A refusal is reported, not
  retried.

Checks, all answered by the feasibility trial on 2026-12-13. The numbers
are in the plan.

- **C1** Resolved: a chat model writes valid Avatar Effect and Scene
  definitions on the first call, and whole three.quarks manifests that the
  creator's rules accept. The assistant writes a manifest whole.
- **C2** Resolved: OpenAI's image model returns real transparency and the
  requested styles. Frame-by-frame edits did not follow the change asked
  for (decision 12). From documentation, Google's OpenAI-compatible
  endpoint lacks edits and transparency, and a local server's support
  varies; neither was sent a request.
- **C3** Resolved: the art checks and fixes, turning SVG into PNG, the
  visible-art check and the Scene pictures all run from page code with the
  scripts' verdicts.
- **C4** Resolved: model-written SVG reads at chat size as simple shapes.

Related work: #942 (the assistant, ADR 0041), chat image input (#904, ADR
0038) and the ChatGPT plan connection (#919, ADR 0039).

## Spec

This issue.

## ExecPlan

Approved by the owner on 2026-12-13 (G0), including D1 to D21; workspace
setup and Phase 0 (the feasibility trial for C1 to C4) were authorized the
same day. The reviewed plan is
[in-app-effect-generation-execplan.md](https://github.com/raymond-van/animama/blob/f31f19b8d60b9099aba01fa71db24b1c3c2f94d1/docs/plans/in-app-effect-generation/in-app-effect-generation-execplan.md),
kept current on branch `feat/in-app-effect-generation`.

## Delivery links

To be added as phases complete.
