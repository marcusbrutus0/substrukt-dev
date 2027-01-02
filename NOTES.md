# NOTES.md

Working notes for Claude Code. Update this file as you learn things while building substrukt.

## Architectural Decisions

- **Session layer ordering**: Session layer applied via `.layer(session_layer)` on the final Router (outermost). Auth middleware applied inside via `from_fn_with_state`. Axum applies layers outside-in, so session runs before auth — Session is in request extensions when auth middleware checks it. Verified working.
- **Auth middleware reads Session from extensions**: Can't use `Session` as a function parameter in `from_fn_with_state` middleware because it creates extraction ordering issues. Instead, read from `request.extensions().get::<Session>()`.
- **Content storage modes**: `directory` = one JSON file per entry in `data/content/<slug>/<entry-id>.json`. `single-file` = all entries in `data/content/<slug>.json` as a JSON array with `_id` fields.
- **Upload storage**: Content-addressed via SHA-256. Files at `data/uploads/<first-2-hex>/<remaining-hex>` with `.meta.json` sidecar.
- **Form generation**: Done in Rust (not templates) via `content::form::render_form_fields`. Returns raw HTML string. Must use `|safe` filter in templates.

## Code Style & Patterns

- Route handlers return `impl IntoResponse` or `axum::response::Result<Html<String>>`
- Template rendering: acquire `state.templates.read().await`, get template, render with `minijinja::context!`
- Schema files are plain JSON Schema with `x-substrukt` extension for metadata
- Error handling: `eyre::Result` for internal functions, axum error responses for routes

## Dependency Versions (Critical)

These specific version combos are required due to trait compatibility:

```toml
axum = "0.8"                    # uses axum-core 0.5
tower-sessions = "0.14"         # MemoryStore for flash/CSRF only (no sqlx-store)
sqlx = "0.9.0-alpha.1"         # shared pool with allowthem-core
allowthem-core = { path = "../allowthem/crates/core" }  # auth system
rand = "0.9"                    # 0.8's `gen()` is reserved keyword in edition 2024
```

- **allowthem integration**: Auth handled by allowthem-core (path dep at ../allowthem/crates/core). Shared SQLite pool (both on sqlx 0.9.0-alpha.1). allowthem's `allowthem_`-prefixed tables live in substrukt's database. `AllowThemBuilder::with_pool(pool)` shares the pool. Cross-references (app_access.user_id, app_tokens.api_token_id) are TEXT UUIDs. tower-sessions kept for flash messages and CSRF only (MemoryStore, no sqlx-store).
- **Role checking**: Roles are in allowthem (admin, editor, viewer). Checked via `auth_client.check_role()`. Role hierarchy (admin > editor > viewer) enforced in `auth::require_role()`, `auth::has_min_role()`, and `auth::token::require_api_role()`.
- **Data migration**: One-time Rust migration runs at startup (`db::migration`). Reads old `users` table (if present), creates users in allowthem with existing Argon2 hashes via `create_user_with_hash()`. Remaps `app_access.user_id` from INTEGER to TEXT UUID. Creates `app_tokens` table. Drops old auth tables. Idempotent.
- **sqlx 0.9 SqlSafeStr**: Dynamic SQL queries need `sqlx::AssertSqlSafe()` wrapper. All use bind parameters for user data — safe despite dynamic construction.

## Lessons Learned

- tower-sessions ecosystem has persistent version lag between the main crate and store crates. Always check `cargo tree -d` for duplicate `tower-sessions-core` or `axum-core`.
- Rust 2024 edition reserves `gen` as keyword — breaks `rng.gen()` from rand 0.8. Use `rng.random()` with rand 0.9 instead.
- `cargo build` / `git` not available without direnv — always source it first.
- Session cookie `Secure` flag must be disabled for HTTP dev (`.with_secure(false)`). Otherwise browsers won't send session cookies over plain HTTP.
- Upload fields in schemas use `type: "string", format: "upload"` but are stored as `{hash, filename, mime}` objects. Content validation patches the schema at runtime to accept either string or object for upload fields.
- HTML forms can't send PUT/DELETE. Schema update uses POST, deletes use `fetch()` with DELETE and return 204.
- serde_json uses BTreeMap for JSON objects — properties iterate alphabetically, not in insertion order. This affects `generate_entry_id` which picks the first string field.
- **serde_json preserve_order**: Enabled `preserve_order` feature on serde_json so JSON object keys use IndexMap instead of BTreeMap. This preserves schema property ordering in form field rendering, API output, and `generate_entry_id`. The `indexmap` crate was already a direct dependency.
- Per-entry publish/unpublish: `set_entry_status` writes `_status` directly to disk without going through `save_entry` (avoids re-validation and snapshots). `save_entry` now respects explicit `_status` in incoming data for API inline status. `publish_all_drafts` removed; publish routes only fire webhooks.
- API token creation requires editor+ role. Viewers can view the tokens page but cannot create tokens. This means "viewer API token" tests must be done through the UI session path, not via API bearer tokens.
- Test infrastructure: `signup_user_with_role` creates a user with a specific role via the admin invite flow. Use the returned `Client` for session-based tests with that role.
- **Configurable deployments**: Replaced hardcoded staging/production webhook system with admin-managed deployment targets. Each deployment has its own webhook URL, auth token, include_drafts toggle, and optional auto-deploy with debounce. Data stored in `deployments` table in audit.db. Auto-deploy uses one tokio task per deployment with `CancellationToken` from `tokio-util`, tracked in `DashMap<i64, CancellationToken>` on AppState. Background tasks poll `deployment_state.is_dirty` then fire webhook + debounce sleep. Old CLI webhook flags, `/publish` routes, and `/settings/webhooks` page removed.
- SQLite foreign keys require `PRAGMA foreign_keys = ON` per connection. Added `.pragma("foreign_keys", "ON")` to both `init_pool()` and `test_pool()` in audit.rs. Without this, CASCADE deletes silently do nothing.
- **S3-compatible backups**: Full-system backup to any S3-compatible storage (AWS S3, Minio, R2, B2). Archives include all app directories + both SQLite databases (via `VACUUM INTO` for consistent snapshots) as a single tar.gz. Background tokio task uses three-way `tokio::select!` over scheduled delay, manual trigger channel (`mpsc`), and cancellation token. `AtomicBool` with drop guard prevents concurrent backups. Admins configure frequency/retention through `/settings/backups` UI page. API endpoints at `/api/backups/status` and `/api/backups/trigger`.
  - **rust-s3 v0.37**: Use `default-features = false, features = ["tokio-rustls-tls"]` to avoid OpenSSL dependency. API: `Bucket::new()` returns `Result<Bucket>` (not `Result<(Bucket, u16)>` like older versions). `put_object_stream(&mut tokio::fs::File, path)` for upload. `list(prefix, delimiter)` for listing. Custom regions via `Region::Custom { region, endpoint }`.
  - **VACUUM INTO gotcha**: Requires file-based SQLite databases — does not work with `:memory:` databases. Unit tests that exercise `create_archive()` must use `tempfile::NamedTempFile` for DB paths and create pools via `SqlitePoolOptions` with file URIs.
  - **Rust 2024 `ref` pattern change**: `if let (Some(x), Some(ref y))` patterns on owned values are not allowed in edition 2024. Use `if let (Some(x), Some(y))` — the `ref` is either unnecessary or must be replaced with borrowing before the match.
- **User management improvements**: `/settings/users` now displays a registered users table (read-only) above the invite form. `/settings/profile` page available to all authenticated users for password changes. Profile page uses flash messages (set_flash/take_flash pattern). Nav username in sidebar is now a link to the profile page. Profile route uses `current_user_id` (not `require_role`) so all roles can access it.
- **Write with AI** (`src/ai/`, `src/routes/ai.rs`, `static/js/ai-writer.js`): the server keeps no writer state. The page holds brief, plan, sections and images (with a localStorage copy) and sends what each step needs, so Save is the only write. Prompt building is kept in pure functions (`plan_request`, `section_prompt`, `review_prompt`, `suggest_prompt`) so tests can inspect what Claude gets. All untrusted text goes through `prompt::data_block`, which escapes `& < >`. Must-not-miss checks (banned phrases, 8-word copying, numbers, quotes, SEO lengths) are plain code in `ai::checks`; Claude only reviews language and unsupported claims. Sections stream as SSE from a spawned task that `select!`s on `tx.closed()`, so a browser Stop drops the Claude request; stopped calls are logged with estimated tokens. `save_entry` overwrites `{id}.json` if it exists, so the writer picks a free id with `ai::save::choose_id` and passes it in. The `wf-ai-*` prefix is taken by align-items utilities; writer styles use `wf-writer-*`. Test with `anthropic::transport::mock::MockHttpClient` via `Client::new(k)?.to_builder().http_client(mock).max_retries(0).build()` and `AiWriter::with_client`.
