# Frozen local backend

The frontend workspace's `desktop:runtime:stage` orchestrates this packaging
directory. It uses the pinned `desktop-build` group and the `documents` extra
(the upload parsers) in a separate Python 3.12 environment.

`animama-runtime.spec` builds a PyInstaller onedir executable. Its entrypoint
delegates to `animama.runtime.cli`. Commands are:

```text
animama-runtime serve --host 127.0.0.1 --port <port>
animama-runtime database provision
animama-runtime database inspect
animama-runtime database bootstrap
animama-runtime content rescan
animama-runtime content audit
animama-runtime worker avatar-cleanup
animama-runtime parse-upload
animama-runtime audiocpp-setup scan|write|voices --models-dir <folder> …
animama-runtime audit-resources
```

No command accepts a password or provider secret as an argument. Only
`audiocpp-setup` takes paths: the audio.cpp models folder the owner chose for
Start server in the desktop app, and the runtime and data folders its Pocket
voices come from (spec #962 D22, D23).
`serve` rejects non-loopback publication and requires the exact saved
`ANIMAMA_PUBLIC_ORIGIN`, `ANIMAMA_WEB_ROOT`, paired renderer/control credentials
and owned-process start token. FastAPI serves the built UI and product routes
through the same admission boundary as self-host. `content audit`
uses `ANIMAMA_DESKTOP_INCLUDED_ROOT`; it reads the typed starter closure without
a database. Only the server starts `parse-upload`, once per uploaded file: the
child reads the file from standard input with network access blocked and
writes one JSON answer, while the server enforces its time and memory limits.

The supervisor supplies a private expected PGDATA, build ID, renderer capability,
desktop control token, immutable Included source array, and writable
Local/data roots. `database provision` can create only the fixed local
`animama` database after the connection's actual PGDATA matches. `inspect` and
`bootstrap` return bounded JSON version/principal reports and fail closed on a
missing installation principal. `serve` exposes token-protected
`/_desktop/health` and `POST /_desktop/runtime:quiesce` only through private
control admission. Readiness includes the exact PID/start token and local HTTP
schema so main verifies its own child before granting renderer access. These
controls are excluded from OpenAPI and absent in self-host composition.
`audit-resources` reports `local_http_schema_version: 1`, matching the
`animama-desktop-runtime/2` resource manifest. It also fails when the
embedding columns are not pgvector vectors, which means PyInstaller missed
a dynamically imported package; import such packages statically. See backend
operations for inputs.

`archive_feature_pack.py` is a build-only deterministic USTAR writer. It emits
only inventoried regular files after containment/size/hash checks. It is not a
runtime extractor; Electron's bounded zstd/USTAR pipeline owns installation.

`animama.runtime.resources.RESOURCE_INPUTS` is the single map for migrations,
the data-only SQL seeds in `src/backend/migrations/seeds/`, and frontend-owned manifest inputs.
Source execution knows the checkout layout; frozen execution resolves package resources and fails if one
is missing. Prompt code ships in the backend package, and versioned starter
policy uses package resources. The spec includes the complete Alembic tree: the
frozen `baseline_20260908` revision with its `0001_baseline.sql`, and every later
revision, which bootstrap applies to an existing profile
([ADR 0035](../../../docs/adr/0035-released-schema-changes-use-forward-migrations.md)). Restage after changing these resources. Existing
profiles/backups with a removed pre-release revision need the matching old app
or checkout, or an explicitly disposable fresh profile; bootstrap must not stamp
or silently reset them. `database bootstrap` uses Alembic's Python API
under the existing advisory lock, then applies the same ordered seeds as Compose
reset. Alembic alone owns extension creation; PostgreSQL init scripts are not
packaged. Bootstrap sends intact SQL files to PostgreSQL so
comments and quoted semicolons cannot corrupt the batch.

`stage_content.py` uses the production filesystem scanner and typed resolver,
plus the same starter specs, optional portrait keys, default idle, and loadout
policy as private creation. It first converts the tracked snapshot into a
scratch tree where effect art is WebP derivatives of its PNG masters
(`animama/runtime/included_derivatives.py`). Every inventory and copy reads that
tree, and the staged `licenses/inventory.json` records each derivative's master.
To keep a file as PNG after a failed visual check, add it to `PNG_EXCEPTIONS`
there with the reason. The core is rescanned after copying. Missing
dependencies, license records, identity collisions, and unsafe files fail the
stage. A development checkout's ignored assets are not silently shipping inputs.
The tracked Included library supplies both starters without Mixamo animations.
Staging must resolve their complete reviewed closure; ignored Local assets
cannot satisfy a missing package input. [Mixamo motions](../../../../docs/frontend/runtime/mixamo-acquisition.md)
are optional Local content. Content-closure checks do not establish native
playback or signed-release acceptance.

`probe_postgres.py` exercises only disposable native loopback data: pgvector,
frozen schema bootstrap twice, principal stability, absence of local account
tables, and a real custom-format backup restored into a second fresh database.
It checks the restored principal, schema head, pgvector version, and exact
owner-scoped marker rows after changing the source database. This does not
replace application upgrade acceptance or back up Local files and credentials.
The cluster path contains a space and non-ASCII characters, as a user profile
path may. `--postgres-only` skips the frozen backend steps to check a native
PostgreSQL build on its own. It generates a temporary password and never writes
credentials to command arguments or reports. It does not touch Compose.
When running `audit-resources` directly, set `ANIMAMA_LOG_TO_FILE=0` and
`ANIMAMA_LOG_TO_CONSOLE=0` to avoid audit-time files inside immutable resources.
The orchestrated stage/audit already sets them.

See [Desktop backend operations](../../../../docs/backend/operations/desktop-runtime.md),
[runtime staging](../../../../docs/frontend/desktop/runtime-staging.md) and the
[maintainer release process](../../../../docs/frontend/desktop/release-process.md)
for build commands, source/licensing review, size budgets, acceptance gates,
and the distinction between a feasibility artifact and a release.
