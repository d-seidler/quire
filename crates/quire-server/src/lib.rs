//! quire-server: the hosted Quire (accounts, projects, real-time collaboration, web app).
//!
//! CONTRACT (fixed): routes, JSON field names, cookie and header names, the module layout and
//! the public signatures in `api.rs`, `storage.rs`, `state.rs` and `error.rs`. Change them only
//! together with the mirrors: `frontend/web/src/api/types.ts` (JSON types) and
//! `frontend/ui/src/collab/types.ts` (Yjs schema).
//!
//! The server never compiles Typst: every browser compiles its own PDF (crate `quire-wasm`).
//! It serves the web app (`dist-web/`), the REST API, the Yjs rooms and Typst packages/fonts.
//!
//! # Deployment assumptions
//! - Listens on `Config::bind` (default `127.0.0.1:39500`) behind a TLS proxy (Tailscale Funnel
//!   first, Caddy later). `Config::public_url` is the external origin, e.g.
//!   `https://box.tail1234.ts.net`; it is used for links, cookie `Secure` and the WebSocket
//!   `Origin` check.
//! - Reachable from the internet (Funnel): registration is closed by default, logins are rate
//!   limited, no default passwords. The first admin is created with
//!   `quire-server create-admin --email <e> --name <n>`, which prints a one-time account link.
//! - Several nodes later: HTTP handlers are stateless (sessions in Postgres, files behind
//!   [`storage::BlobStore`]). Only the Yjs rooms of a project live in one process; a proxy routes
//!   `/api/v1/projects/<id>/ws/*` by project id. Never keep other state only in memory.
//!
//! # Conventions
//! - All routes under `/api/v1`. JSON bodies and answers, field names camelCase.
//! - Ids are UUID strings, times are Unix milliseconds (`i64`).
//! - Errors: status 4xx/5xx with body `{"error": {"code": "<code>", "message": "<English>"}}`,
//!   codes in [`error::ErrorCode`]. The client translates by code.
//! - Roles per project: `read` < `review` < `edit` < `owner` ([`api::Role`]). Exactly one owner.
//!
//! # Authentication
//! - Browser: cookie `__Host-quire_session` over HTTPS or `quire_session` over HTTP (random
//!   32 bytes, base64url; DB stores its sha256 hex). It uses `HttpOnly; SameSite=Lax; Path=/`
//!   and `Secure` over HTTPS. Sessions last 30 days and are renewed when
//!   older than a day. Every non-GET request authenticated by cookie must send header
//!   `X-Quire-CSRF` equal to the session's `csrf` (from login or `GET /auth/me`), else 403
//!   `csrf`.
//! - Apps and scripts: `Authorization: Bearer qt_<token>` (personal access token), no CSRF.
//!   WebSockets of apps pass it as `?access_token=qt_…`. Unknown and expired tokens receive 401
//!   `unauthorized`. Admin routes require a browser session and refuse tokens with 403.
//!   Password changes, account disabling, and admin demotion revoke all of the affected user's tokens.
//! - Client IP (rate limits, audit): the peer address, or the first `X-Forwarded-For` entry
//!   when `Config::trust_proxy` is set and the peer is loopback or in
//!   `Config::trusted_proxies`. Per-IP limits are skipped for such a proxy without a usable
//!   forwarding address.
//! - Login limits: 5 failures per email in 15 min or 30 per client IP in 15 min → 429
//!   `rate_limited` (also for correct passwords). Password minimum 10 characters.
//!   Registration has a separate limit of 30 attempts per client IP in 15 min.
//!
//! ## Routes, wave 1 (server-core)
//! | Route | Who | Body → answer |
//! |---|---|---|
//! | `POST /auth/login` | anyone | [`api::LoginRequest`] → [`api::AuthState`] + cookie |
//! | `POST /auth/token-login` | anyone | `{email, password, name, expiresInDays?}` (default 365) → like `POST /auth/tokens` (desktop app; no session, login limits apply) |
//! | `POST /auth/logout` | session | → 204, cookie cleared, session row deleted |
//! | `GET /auth/me` | session/token | → [`api::AuthState`] (401 `unauthenticated` without) |
//! | `PATCH /auth/me` | session/token | [`api::UpdateMe`] → [`api::User`] |
//! | `POST /auth/password` | session | [`api::ChangePassword`] → 204; ends all other sessions |
//! | `GET /auth/account-invites/{token}` | anyone | → [`api::AccountInviteInfo`] (404 if used/expired) |
//! | `POST /auth/register` | anyone | [`api::RegisterRequest`] → [`api::AuthState`] + cookie |
//! | `GET /auth/tokens` | session | → array of `{id, name, createdAt, expiresAt, lastUsed}`, with `lastUsed` null until first use |
//! | `POST /auth/tokens` | session | `{name, expiresInDays?}` (30, 90, or 365, default 90) → the same fields plus `token` shown once |
//! | `DELETE /auth/tokens/{id}` | session | → 204 |
//! | `GET /projects` | user | → `[`[`api::ProjectSummary`]`]`, most recently updated first |
//! | `POST /projects` | user | [`api::CreateProject`] → [`api::Project`]; creates `main.typ` |
//! | `GET /projects/{id}` | member | → [`api::Project`] |
//! | `PATCH /projects/{id}` | edit+ (name: owner) | [`api::UpdateProject`] → [`api::Project`] |
//! | `DELETE /projects/{id}` | owner | → 204 (soft delete) |
//! | `POST /projects/{id}/members` | owner | [`api::AddMember`] → [`api::Member`], 404 for an unknown email, 429 after 20 misses per caller in an hour |
//! | `PUT /projects/{id}/members/{userId}` | owner | [`api::SetRole`] → [`api::Member`]; `owner` transfers ownership (old owner becomes `edit`) |
//! | `DELETE /projects/{id}/members/{userId}` | owner, or the member itself | → 204; the owner cannot leave |
//! | `GET /projects/{id}/invites` | owner | → `[`[`api::ProjectInvite`]`]` |
//! | `POST /projects/{id}/invites` | owner | [`api::CreateProjectInvite`] → [`api::ProjectInvite`] (with `link`) |
//! | `DELETE /projects/{id}/invites/{inviteId}` | owner | → 204 |
//! | `GET /invites/{token}` | user | → [`api::ProjectInviteInfo`] |
//! | `POST /invites/{token}/accept` | user | → [`api::ProjectSummary`]; a member keeps the higher role |
//! | `GET /admin/users` | admin | → `[`[`api::AdminUser`]`]` |
//! | `PATCH /admin/users/{id}` | admin | [`api::AdminUpdateUser`] → [`api::AdminUser`] (an admin cannot disable or demote itself) |
//! | `GET /admin/account-invites` | admin | → `[`[`api::AccountInvite`]`]` (open ones) |
//! | `POST /admin/account-invites` | admin | [`api::CreateAccountInvite`] → [`api::AccountInvite`] (with `link`) |
//! | `DELETE /admin/account-invites/{id}` | admin | → 204 |
//! | `GET /healthz` (no `/api/v1`) | anyone | → `200 ok` when the database answers |
//!
//! Links: account invite `<public_url>/invite/account/<token>`, project invite
//! `<public_url>/invite/<token>`. Tokens are random 32 bytes base64url; only sha256 hex is stored.
//! Default expiry 14 days. Non-members get 404 `not_found` for a project (not 403).
//!
//! ## Routes, wave 2 (server-rooms, chat-notify)
//! Files (paths relative, `/`-separated, checked against `..`, absolute paths and `.quire/`):
//! - `GET /projects/{id}/files` → `[`[`api::TreeEntry`]`]`
//! - `GET /projects/{id}/file?path=` → raw bytes; text docs with a live room: the room's text
//! - `PUT /projects/{id}/file?path=` (edit+) raw body → 204; live rooms get a minimal text change
//! - `POST /projects/{id}/fs/mkdir {path}`, `/fs/rename {from,to}`, `/fs/trash {path}` (edit+)
//! - `POST /projects/{id}/upload` (edit+) multipart: field `dir` then files → `[TreeEntry]`
//! - `GET /projects/{id}/zip` → ZIP of the project without `.quire/`;
//!   `POST /projects/import` multipart (`name`, `file`=ZIP) → [`api::Project`]
//! - History: `GET|POST /projects/{id}/history/…` with the same sub-routes, parameters and
//!   answers as `quire-collab` (`/api/history…`, see `crates/quire-collab/src/lib.rs`).
//!
//! Rooms: `GET /projects/{id}/ws/{room}` (WebSocket, y-websocket protocol, same rooms and Yjs
//! schema as `quire-collab`: `project`, `file:<path>`). Auth by cookie (then `Origin` must equal
//! `public_url`'s origin) or `?access_token=`. `read` connections cannot change documents. The
//! awareness user is set by the server from the account ([`api::UserRef`], id `u:<uuid>`).
//!
//! Review index, chat, notifications (migration `0002_review_chat.sql`):
//! - The server mirrors comment threads from the Yjs `review`/`replies` maps into
//!   `comment_threads`/`comment_messages` and notifies mentioned users, the thread author on
//!   replies and earlier repliers. `GET /projects/{id}/threads?status=open|resolved|all&path=`
//!   → `[`[`api::ThreadSummary`]`]`.
//! - `GET /projects/{id}/chat?before=<ms>&limit=` → `[`[`api::ChatMessage`]`]` (newest last),
//!   `POST /projects/{id}/chat` [`api::PostChat`] (review+) → [`api::ChatMessage`].
//! - `GET /notifications?unread=true&limit=` → `[`[`api::Notification`]`]`,
//!   `POST /notifications/read` [`api::MarkRead`] → 204.
//! - `GET /events?project=<id>` Server-Sent Events, one stream per tab: event names
//!   `notification` ([`api::Notification`]), `chat` ([`api::ChatMessage`], only for `project`),
//!   `project` ([`api::Project`] after changes to it), `removed` (`{"projectId"}`: access lost).
//!   Keep-alive comment every 25 s.
//!
//! Typst resources for the browser compiler:
//! - `GET /packages/preview/{name}/{version}` → `.tar.gz` of `@preview/name:version`, fetched
//!   once from `Config::package_upstream` and cached in `<data_dir>/packages/`. Name
//!   `[a-z0-9-]+`, version `\d+\.\d+\.\d+`. Cache-Control immutable.
//! - `GET /fonts` → `[`[`api::FontInfo`]`]` from `Config::fonts_dir`; `GET /fonts/{file}` → bytes.
//!
//! ## Routes, wave 3
//! - `GET /metrics` (admin browser session or configured metrics bearer token; else 404) → Prometheus text
//!   format 0.0.4 (`quire_http_*`, `quire_ws_connections`, `quire_db_pool_*`, …), see `metrics`.
//!
//! Everything else that is not `/api/*` serves `Config::web_dir` (the built `dist-web/`), with
//! `index.html` for unknown paths (client-side routes).
//!
//! # Module layout (each module owns its routes: `pub fn routes() -> Router<AppState>`)
//! wave 1: `config`, `error`, `state`, `db`, `auth` (`password`, `session`, `idp`, `limits`),
//! `users`, `projects`, `invites`, `admin`, `storage` (disk impl), `app` (router assembly).
//! wave 2: `files`, `rooms`, `history`, `zip`, `packages`, `fonts`, `review_index`, `chat`,
//! `notify`, `events`. wave 3: `metrics`. wave 4: `import` (CLI).

pub mod admin;
pub mod api;
pub mod app;
pub mod auth;
pub mod chat;
pub mod config;
pub mod db;
pub mod error;
pub mod events;
pub mod files;
pub mod fonts;
pub mod history;
pub mod import;
pub mod invites;
pub mod metrics;
pub mod notify;
pub mod packages;
pub mod projects;
pub mod review_index;
pub mod rooms;
pub mod state;
pub mod storage;
pub mod users;
pub mod zip;

pub use config::Config;
pub use error::{ApiError, ErrorCode};
pub use state::AppState;
