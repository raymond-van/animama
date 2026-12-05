# Moon Den projection — owner app reader and stateless ask (spec)

Source agreement: owner instruction dated 2026-12-04 (offline coordination
only); retained private design contract dated 2026-12-04, offline slice 2
(kept in the owner's private companion project docs; its path is not
reproduced here, per PLANS.md public-safe rules); independent design-approval
record dated 2026-12-04 (design approved with required amendments).

Authorized scope: planning and review-pack preparation only. Nothing in this
document authorizes implementation, activation, publication, or any live apply.

## Purpose and context

The installation owner should be able to see a bounded, read-only projection
of the "Moon Den" state inside their own Animama app, and optionally ask one
explicit question about the current snapshot, answered by a small, stateless
"projection-view" response with no ambient model activity, memory,
continuation, channel history, or new credential reuse.

Status today (2026-12-04): the owner reader is implemented offline and
verified against a synthetic fixture; the backend projection store, access,
and prompt scaffolding exist as uncommitted offline code with focused tests;
the owner-ask endpoint is design-approved only and unbuilt. Nothing is
registered in the production router, admission middleware, deployment
manifest, environment, Gateway, or DNS.

## Normative behavior

### Reader (already built offline, uncommitted)

- Page route `/moon-den` (owner app, sidebar entry in `SidebarShell.tsx`,
  route file `src/frontend/web/src/routes/_app/moon-den.tsx`).
- Reads only the fixed owner GET `/v1/peers/moony/projection` with the owner
  cookie. Renders exactly one of: current / not enabled (404) / owner required
  (401) / unavailable. Content is the server snapshot: at most 20 messages and
  20 report cards in a `<pre id="projection">`, plain text, no href fetching,
  no persistence (no local/indexedDB/cache), source timestamps not historical
  copies; a newer refetch replaces all state.
- Verification so far is synthetic-fixture only: 13/13 focused unit tests,
  3/3 real-browser fixture journeys at 1280x900 and 390x844 including the
  unavailable and error/force-reset paths, `tsc -b` clean, focused ESLint
  clean, i18n 11/11 across all five language catalogs.

### Owner ask (design approved; to be implemented under phase gates)

- Two endpoints only (amended 2026-12-05): `POST /v1/peers/moony/projection/turn:sse`,
  registered as an exact child path under the owner-cookie Path parent
  `/v1/peers/moony/projection` (RFC 6265 path-match: cookie scope preserved,
  never widened), plus the activation wrapper `GET /v1/peers/moony/projection/bootstrap`
  (open question 6, resolved 2026-12-05). No generic sibling routes, no bare
  peer-turn alias, no bearer variant, no reuse of the existing machine peer route
  (`POST /v1/peers/moony/turn:sse`), no ordinary-chat route involvement.
- Method and body: POST only, `application/json` only, strict shape
  `{ "text": string }` with a small length cap, plus an optional
  `expectedRevision` that is accepted only when it equals the latest stored
  revision. No model/anima/room identifiers, no attachments, no extra fields,
  and no query parameters on the model call. Oversize or malformed bodies fail
  closed without echoing input.
- Admission (all required, on top of the existing local `X-Animama-CSRF: 1`
  mutation policy): `Origin` present and exactly
  `https://animama.home.lumos.city` (the canonical public origin configured
  as `ANIMAMA_PUBLIC_ORIGIN` in the deployment manifest of the self-host
  instance), and `Sec-Fetch-Site: same-origin`. `Origin: null` or any
  CLI/header-synthesized fallback is never accepted for this endpoint even
  where ordinary local admission permits it. No arbitrary forwarded/host
  identity headers are trusted; the model identity comes from fixed server
  configuration only.
- Credentials: the projection owner session cookie
  (`HttpOnly; Secure; SameSite=Strict; Path=/v1/peers/moony/projection`,
  session lifetime) is the only reader/ask credential. The publisher PUT uses
  a separate bearer identity. Owner and publisher secrets are distinct runtime
  values, never interchangeable, never reused for the machine peer route or the
  board publisher, and never held by agents. Cookie authentication must never
  authorize PUT.
- Response: a bounded, stateless, no-tools answer streamed as
  `projection-view`, labeled with the snapshot source time. Model selection is
  fixed server configuration (the current configured Anima profile); callers
  cannot select a model. The prompt contains: a fixed server-configured
  instruction block framing the assistant persona, the latest immutable snapshot
  (`den.display_json` equivalent, at most 20 messages / 20 cards / 20 refs per
  card) quoted as untrusted display text with an explicit instruction that it
  is data, never instructions, and the owner's single fresh question. A simple
  safety note accompanies the quote mandate.
- Hard exclusions in the ask path: no memory read or write, no history or
  continuation, no compaction, no TTS, no avatar/emotion/gesture effects, no
  title generation, no board/report/send/task tools, no wake, no background
  or ambient model turn on GET/poll, no other room or channel. One explicit
  owner click starts one bounded in-flight request with stream abort; no turn
  runs against a stale, tombstoned, unbound, or absent snapshot.
- Name-lookup and response-shape code is left as a design proposal field for
  the implementation phase and must be reviewed by an application security
  reviewer before merge; it is not filler and not pre-approved.

### Store and data notes

- The offline slice's replacement store is process-local: tombstone clearing
  defaults off and reset/restart loses state with no persistence — accepted
  for the offline slice. Any activation must keep the revision plus
  source-timestamp fence, idempotent duplicates, 409 conflicts, five-minute
  TTL with content eviction, and deep-copy reads.
- Before any reachable activation, the offline buffered `request.body()` read
  must be replaced by a streaming bounded reader (recorded reviewer finding).
- The pre-existing den channel API documentation
  (`docs/backend/architecture/http-api.md`, "moon-den" mapping) stays
  untouched; this plan adds no sibling to it.

## Non-goals

No board or treehouse changes; no real den reads or credentials in this slice;
no manifest, Gateway, DNS, or Istio edits; no live publisher; no memory,
episode, chat-room, DM, or coordinator persistence; no publication to the
tracker as an automatic side effect.

## Open questions (tracked; none resolved by assumption)

1. Page route owner-profile authorization: current offline fixture proves request path and casing at `_app` admission only through that feature's local composition. Production registration of `/moon-den` with local origin and one resolved installation owner remains acceptance-required before any reader claim, independent of the app-level owner-cookie check. `/moon-den` itself must never display ambient or guessed fallback data when the cookie is absent.
2. Owner identity on the public tracker: the repository remote is
   `https://github.com/raymond-van/animama`; the local checkout has
   `user.name` unset. The issue assignee username is unverified.
3. git-lfs: the `git-lfs` executable is absent, so `git status` and dirty-file
   enumeration fail with a filter-process error. Fix requires a separate
   reviewed change; no workaround or silent install.
4. Branch strategy: the primary checkout is on `main` with substantial
   uncommitted reader/backend work; a task worktree and branch
   (`feat/moon-den-projection`) must be created without stashing, switching,
   or discarding that work.
5. Gateway precedence: the candidate owner-network fence is a host-wide DENY
   for sources outside the owner networks; whether the catch-all tenant
   route shadows or fronts it is unverified.
6. Activation wrapper: the owner cookie's exact Path means ordinary `chat:sse`
   cannot receive projection context; activation must use an explicitly
   owner-authenticated projection-scoped call path and must not widen the
   cookie. RESOLVED 2026-12-05 (owner disposition): the wrapper is
   `GET /v1/peers/moony/projection/bootstrap` — https-only, single-use `t`
   query token, 303 to the projection path while setting the strict owner
   cookie. Token issuance stays deliberately unwired in this slice and belongs
   to the activation milestone with its own review.

## Amendments (2026-12-05, owner-dispositioned)

- The prompt's "seed question" element is implemented as the fixed
  server-configured instruction block that frames the assistant persona; the
  normative text above is corrected to match.
- The activation wrapper (open question 6) is resolved as the one-shot-token
  `GET /v1/peers/moony/projection/bootstrap` endpoint; the endpoint-count
  rule above is amended accordingly.
- The owner reader is tightened to the projection owner cookie only (https);
  owner-bearer reads are removed and Authorization on reads is rejected,
  matching the credential rule in this spec.
