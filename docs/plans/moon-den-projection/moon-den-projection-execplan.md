# Moon Den projection — owner reader and stateless ask (ExecPlan)

Source agreement: owner instruction dated 2026-12-04 (offline planning only),
plus the companion spec in this directory and the retained private design
contract dated 2026-12-04 (public path not reproduced). Authorized scope:
Phase 0 (facts/receipts) is complete as an offline record. Every later phase
is blocked behind the explicit gates below; none may start on this document
alone.

## Purpose and context

Deliver the owner-only Moon Den reader and the one approved owner-ask endpoint
under full SDLC discipline: tracked plan, issue, task branch, review tiers,
negative security convoy, owner-approved publish. Reader exists offline and
uncommitted; the ask endpoint is design-approved and unbuilt.

## Progress

- [x] Phase 0: offline facts, receipts, and this plan/spec (2026-12-04)
- [ ] Phase 1: workspace readiness (gate G-D)
- [ ] Phase 2: tracker publication (gate G-E)
- [ ] Phase 3: ask endpoint implementation (gate G-A)
- [ ] Phase 4: gateway/network review (gate G-B)
- [ ] Phase 5: full verification pipeline
- [ ] Phase 6: publish (gate G-C)

## Surprises & Discoveries (2026-12-04)

- `git-lfs` is absent on the working machine: `git status` and even
  `git ls-files -m` abort with a filter-process failure, so dirty-state
  enumeration is partial. Reproduced read-only; not fixed, not worked around.
- The uncommitted backend set is broader than the projection files: the
  peer-turns router and its tests are also untracked and must be preserved.
- The canonical origin lives in the self-host deployment manifest
  (`ANIMAMA_PUBLIC_ORIGIN`), not in this repository. No prior plan or issue
  for this work exists in `docs/plans/` or local docs; only the unrelated den
  channel API documentation mentions the area.

## Decision Log

- 2026-12-04, independent design reviewer: design APPROVED with amendments
  (exact child path, POST-only JSON, strict admission, stateless no-tools
  answer).
- 2026-12-04, owner/babysitter record: gateway/tokens/live publish each need a
  separate explicit review; no automatic apply, ever.

## Explicit gates (blocking; each requires a fresh, separately recorded go)

- **G-A (model-view code)**: the ask endpoint and its prompt/name-lookup code
  are implemented only by the designated implementation agent, only after a
  fresh explicit owner go naming that agent. No other actor writes model-view
  code or runs model tooling or probes.
- **G-B (gateway review)**: the owner-network fence candidate and the
  publisher route are reviewed together — route precedence/fronting (catch-all
  tenant route), side-side exact source whitelist, and proof the fence would
  not gate unrelated tenant app access — before any apply. No live probes.
- **G-C (fresh per-publish apply)**: every publish/apply to the live instance
  requires its own explicit owner go for that exact run, with the exact
  manifest reviewed. No automatic or inherited approval.
- **G-D (git fix)**: the missing `git-lfs` is repaired only as a separately
  reviewed change; the primary checkout's uncommitted work is preserved
  verbatim (no stash, no destructive checkout, no silent branch switch); the
  task branch is created in a new worktree.
- **G-E (tracker read-before-write)**: a read-only remote check
  (`gh repo view --json nameWithOwner`, then issue/PR search for duplicates)
  is completed and the owner's tracker username verified before any issue is
  created. Issue creation itself is a separately reviewed act; no issue URLs
  are invented or referenced before they exist.

## Phased implementation

### Phase 1: Workspace readiness

Review tier: standard (environment/branch repair, no behavior change).

- Repair `git-lfs` under G-D; re-verify with `git status` and record the true
  dirty set. Do not commit or discard anything.
- Create `feat/moon-den-projection` in a new worktree at the verified current
  HEAD of `main` (upstream merge `c9a7b2d3`); leave the primary checkout on
  `main` with its uncommitted work intact. Untracked projection and peer-turn
  files are carried over deliberately, with a file-for-file manifest here.
- Checks: clean `git status` interpretation, `git worktree list`, branch naming.

### Phase 2: Tracker publication

Review tier: standard (public record accuracy).

- Complete G-E: read-only duplicate search and owner username verification.
- Draft the issue from this spec (owner-assigned, scope summary, plan link)
  and submit only after the separate review go; record the issue link here.

### Phase 3: Ask endpoint implementation

Review tier: high risk (new reachable auth + model boundary).

- Under G-A only: implement `POST /v1/peers/moony/projection/turn:sse`,
  the admission chain (owner cookie, CSRF header, exact `Origin`,
  `Sec-Fetch-Site: same-origin`), strict body validation with
  `expectedRevision`, the stateless no-tools model view with fixed
  configuration, source-time-labeled `projection-view` output, and the
  streaming bounded body reader. Register only the exact child path.
- Test-first: red/green for admission negatives (no/foreign/none origin,
  bearer/publisher/missing cookie, wrong method, query params, oversize,
  unknown fields), stateless bounds (no memory/history/tools), stale/tombstone
  no-turn, one in-flight request with abort.

### Phase 4: Gateway/network review

Review tier: high risk (host-wide network fence).

- Under G-B only: review the candidate `animama-restrict` deny policy against
  the live route table (precedence, fronting, catch-all tenant route), the
  publisher path, and the side-side source whitelist; apply nothing. No live
  probes at any point in this phase.

### Phase 5: Full verification pipeline

Review tier: high risk.

- Full backend/frontend suites and hosted validation as applicable, plus a
  negative security convoy executed by a non-implementer (cross-credential,
  cross-origin, cross-route, stale/tombstone). Phase 0 receipts do not
  substitute for this phase.

### Phase 6: Publish

Review tier: high risk.

- Under G-C only: per-run reviewed apply of the exact manifest, then
  post-apply negative probes (in-mesh outsider, wrong credential, tombstone).
  Publisher and owner credentials are created by the owner, never by agents.

#### Code Review #1 Findings

(awaiting first bounded review; to be recorded per SDLC)

#### Code Review #1 Revisions

(awaiting dispositions)

## Final integration review

(awaiting; combined acceptance plus the full pre-push suite on the final
candidate, recorded in the PR)

## Validation and acceptance

Performed offline 2026-12-04 (focused evidence only — do not overstate):
13/13 reader unit tests; 3/3 real-browser fixture journeys at 1280x900 and
390x844 including unavailable and error paths, screenshots visually reviewed;
`tsc -b` clean on the production Node; focused ESLint clean; i18n 11/11;
projection backend suites 61 passed; existing turn-executor suites 166
passed; Ruff clean; boundary check 0 forbidden edges; independent code
review APPROVE with non-blocking notes.

Not performed (must not be claimed): full backend/frontend suites, global
baselines, any live/cluster/gateway probe, publish, or remote duplicate search.

## Idempotence and recovery

- Phase 1 is recoverable: a worktree can be recreated; the primary checkout's
  uncommitted work is never what gets moved.
- Every gated apply is a separate reviewed run of whole reviewed units, so a
  failed apply leaves no partial promotion.

## Outcomes & Retrospective

(to be completed at delivery)
