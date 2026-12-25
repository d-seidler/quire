# Security review: hosted Quire server and web app

Date: 2026-12-08 · Reviewer: Claude

## Scope

- Server `crates/quire-server` (all modules: auth, sessions, tokens, CSRF, rate limits, users,
  invites, admin, projects/members, files, storage, ZIP, history, rooms/WebSocket, events/SSE,
  chat, notifications, review index, packages, fonts, metrics, router/headers/CORS, config,
  CLI import).
- Web app `frontend/web/src` and shared UI `frontend/ui/src` (DOM sinks, routing/redirects,
  link handling). `frontend/ui/src/review/**` and `frontend/ui/src/share/**` were read but not
  changed (other tasks own them).
- Read for context only: `crates/quire-collab` (room/hub code the server builds on),
  `docs/hosting.md`, the API contract in `crates/quire-server/src/lib.rs`.

Out of scope: `src-tauri/`, `frontend/desktop/`, `deploy/`, infrastructure (Tailscale, Postgres,
host), dependency audit (`cargo audit`/`npm audit` were not run: no network).

## Method

Manual code review with an OWASP ASVS 4.0 level 2 checklist (V2 authentication, V3 sessions,
V4 access control, V5 validation/injection, V7 logging, V8 data protection, V12 files, V13 API,
V14 configuration). Every route in `lib.rs` was traced to its handler and its role check was
compared with the route table (`lib.rs`) and the role order `read < review < edit < owner`.
WebSocket and SSE handlers were checked for authentication before the upgrade, per-room write
permission and lifetime after a permission change. All SQL was checked for bound parameters.
Each fix got a regression test that fails without the fix; the whole suite ran against a local
PostgreSQL 17.

## Findings

Severity: critical / high / medium / low / info. Line numbers refer to this branch after the
fixes.

| ID | Severity | Location | Description | Status | Test |
|---|---|---|---|---|---|
| S-01 | high | `crates/quire-server/src/projects.rs:449` (`set_role`) | Changing a member's role did not touch open WebSockets: a member downgraded from `edit` to `read`/`review` kept full write access in every open room until they reconnected (possibly days). Ownership transfer had the same gap. | fixed: the target's sockets in the project are closed after the change; clients reconnect with the new role | `tests/security.rs::role_change_closes_live_sockets` |
| S-02 | high | `crates/quire-server/src/admin.rs:117` (`update_user`) | Disabling an account deleted its sessions, but open WebSockets (cookie or token) and SSE streams stayed open: a disabled user kept editing and kept receiving chat and project events. | fixed: `Rooms::disconnect_user_everywhere` closes the user's sockets in all loaded projects, `EventHub::close_user` ends their streams | `tests/security.rs::disabling_an_account_ends_its_sockets_and_streams`, `events::tests::close_user_ends_the_streams` |
| S-03 | medium | `crates/quire-server/src/rooms.rs:386` (`ws`) | Any member could open `file:<path>` rooms for paths that do not exist. A `review` member (who gets write access in file rooms) thereby created new files, although file creation is `edit+` over REST; a `read` member could load arbitrarily many empty rooms into memory. | fixed: below `edit`, a file room needs an existing file (on disk or with a live room), else 404 | `tests/security.rs::only_editors_open_rooms_for_missing_files` |
| S-04 | medium | `crates/quire-server/src/rooms.rs:394` | WebSocket messages used tungstenite's defaults (64 MiB per message, 16 MiB per frame); with 64 sockets per user one account could make the server buffer gigabytes. | fixed: `MAX_MESSAGE_BYTES` = 16 MiB for messages and frames; larger messages close the connection | `tests/security.rs::oversized_websocket_messages_close_the_connection` |
| S-05 | medium | `crates/quire-server/src/events.rs:227` | `GET /events` had no per-user limit (WebSockets have `max_ws_per_user`, SSE had nothing); each stream holds a connection, a task and broadcast receivers. | fixed: `MAX_STREAMS_PER_USER` = 32 per account, then 429 `rate_limited` | `tests/security.rs::event_streams_per_user_are_limited`, `events::tests::streams_per_user_are_limited` |
| S-06 | medium | `crates/quire-server/src/auth/mod.rs:152` (`change_password`) | `POST /auth/password` verified the current password without any attempt limit: whoever holds a session (stolen cookie, unlocked machine) could guess the password at the speed Argon2 allows, then change it and lock the owner out. | fixed: the same counters as login (5 per email / 30 per IP in 15 min, table `login_failures`) | `tests/security.rs::password_change_attempts_are_limited` |
| S-07 | low | `crates/quire-server/src/zip.rs:338` (`plan`) | ZIP import checked only the project total, not `limits.max_file_bytes` per entry (REST upload and the CLI import enforce it); a single highly compressible entry up to the project limit was extracted into memory. | fixed: entries larger than `max_file_bytes` are rejected (400) before anything is written | `tests/zip.rs::import_respects_the_file_limit` |
| S-08 | low | `crates/quire-server/src/app.rs:100` | No `Strict-Transport-Security` header, so a first plain-HTTP request to the host could be downgraded. | fixed: `max-age=31536000` when `public_url` is `https://` (no `includeSubDomains`: `ts.net` hosts are shared) | `app::tests::hsts_only_for_https_public_url` |
| S-09 | low | `crates/quire-server/src/auth/session.rs:65` | The CSRF header was compared with `==` (early exit on the first differing byte). | fixed: `same_secret`, constant time for equal lengths | `auth::session::tests::secrets_compare_by_value` |
| S-10 | low | `crates/quire-server/src/history.rs:93` | `GET /history?limit=` was unbounded (a huge limit walks the whole Git history in one request). | fixed: capped at `MAX_LIST` = 500 | `history::tests::list_limit_is_capped` |
| S-11 | low | `frontend/ui/src/viewer/links.ts:35` | PDF link annotations of any scheme (`javascript:`, `file:`, `data:`) became `href`s in the viewer. A plain click goes through `openExternal` (which allows only http/https/mailto), but Ctrl/Cmd-click and middle-click follow the `href` directly. Any `edit`/`review` member controls the document's links. The web CSP blocks `javascript:`; the desktop depends on its own CSP. | fixed: only `http:`, `https:`, `mailto:` links are kept | `links.test.ts` "drops links with unsafe schemes" |
| S-12 | low | `frontend/web/src/router.ts:56` (`safeNext`) | `?next=` accepted control characters and backslashes; URL parsing turns `/\t/evil.example` into `//evil.example`. Not exploitable today (`history.pushState` refuses cross-origin URLs), but the check relied on that. | fixed: control characters and `\` are refused and the target must resolve to the own origin | `router.test.ts` "safeNext" |
| S-13 | high | `crates/quire-server/src/rooms.rs:407`, `crates/quire-collab/src/hub.rs:132` | The `review` role is mapped to full Yjs write access (`can_write`) in file rooms. "Reviewers always suggest" is enforced only by the client: a modified client can edit text directly, accept/reject suggestions and delete or rewrite other people's comments. | fixed (wave 6): `crates/quire-collab/src/policy.rs` checks every update of a `file:` room per connection role; a `review` connection may only add/withdraw its own suggestions, write its own comments and replies, and resolve comments. Refused updates are undone with a `UndoManager` and the undo goes to everybody, so all clients converge | `quire-collab/tests/review.rs::reviewer_suggests_and_withdraws`, `::reviewer_refusals_are_undone_for_everybody`, `::reviewer_comments_and_replies`, e2e step 5b |
| S-14 | medium | `crates/quire-server/src/review_index.rs:354` | Comment and reply authors (`author.id`, `resolvedBy`) come from Yjs content written by the client. Any writer can post comments "as" another member; the index stores that author, and mention/reply notifications show the forged actor. | fixed (wave 6): new or changed items must carry the writing connection's author (`u:<account>` or `ai:*`); the review index and notifications take the actor from the connection that wrote the item (AI: "Claude (KI) via <name>") | `quire-collab/tests/review.rs::editors_keep_authors`, `tests/review_enforce.rs::forged_comment_authors_do_not_reach_notifications`, `::the_index_takes_the_actor_from_the_writer` |
| S-15 | medium | `crates/quire-server/src/users.rs:197`, `auth/session.rs` | Personal access tokens never expire, have no scope (a token of an admin can call `/admin/*`), and survive a password change (which ends only other sessions) and an admin demotion. | fixed (wave 6): tokens expire (30/90/365 days, existing ones after 90), are refused on `/admin/*`, and are revoked on password change, disabling and demotion; rejected tokens answer 401 `unauthorized`, and the desktop app then asks to sign in again | `tests/auth_hardening.rs::token_expiry_last_use_and_admin_scope`, `::password_change_revokes_every_token`, `::disabling_and_demoting_revoke_tokens` |
| S-16 | medium | `crates/quire-server/src/files.rs:165`, `files.rs:314` | `PUT /file` and `POST /upload` buffer the whole body in memory (up to `max_file_bytes` = 100 MiB / `max_upload_bytes` = 200 MiB per request); a few concurrent requests of one editor can exhaust RAM. | fixed (wave 6): `PUT /file` and `POST /upload` stream into a temp file in the data dir and enforce the limits while streaming | `tests/upload_stream.rs::put_and_multipart_preserve_bytes_and_clean_up` |
| S-17 | low | `crates/quire-server/src/auth/mod.rs:217` (`register`) | Registration has no rate limit. With `registration = open` anyone can create accounts in bulk and load Argon2 (queued by the semaphore, so the server stays up but logins slow down). The answer "an account with this email exists" also enumerates accounts (only reachable with a valid invite or open registration). Default `closed` is not affected. | fixed (wave 6): registration counts attempts per IP like login; an existing email gets the generic `invalid` answer unless the invite is bound to it | `tests/auth_hardening.rs::register_limits_success_and_invalid_attempts_by_ip`, `::register_duplicates_match_invalid_email_unless_invite_is_bound` |
| S-18 | low | `crates/quire-server/src/projects.rs:357` (`add_member`) | Adding a member by email answers 404 "no account with this email" for unknown addresses. Every user can create a project and so test which emails have accounts. | fixed (wave 6): more than 20 unknown-email lookups per user and hour answer 429 | `tests/auth_hardening.rs::unknown_member_limit_is_per_actor_across_projects_and_expires` |
| S-19 | low | `crates/quire-server/src/auth/session.rs:132` | The session cookie is `quire_session` without the `__Host-` prefix, so a sibling host could set (not read) it. Cookie name is part of the contract. | fixed (wave 6): with an https `public_url` the cookie is `__Host-quire_session` | `auth::session` unit tests |
| S-20 | info | `crates/quire-server/src/config.rs:83`, `metrics.rs`, `auth/limits.rs` | `trust_proxy` defaults to true and trusts `X-Forwarded-For` from loopback; `/metrics` trusts loopback peers without forwarding headers. Both assume the local proxy (Funnel, Caddy) always sets `X-Forwarded-For`. If it does not, every client is `127.0.0.1`: 30 failed logins of anyone lock all logins for 15 minutes, and `/metrics` is public. | fixed (wave 6): without a usable `X-Forwarded-For` from a loopback peer the per-IP counters are skipped (per-email ones stay) and a warning is logged; `/metrics` needs an admin session or `metrics_token` (`QUIRE_METRICS_TOKEN`), loopback is no longer trusted. Still to check on the target host: that Funnel sets `X-Forwarded-For` | `tests/auth_hardening.rs::metrics_requires_a_scrape_token_or_admin_session`, `tests/metrics.rs::metrics_token_or_admin_session_only` |

### Recommendations for open findings (all fixed in wave 6; kept for the reasoning)

- **S-13 (review role writes freely).** Enforce the role on the server inside the room: give
  `quire-collab` a third connection role ("suggest") and filter updates of such connections so
  only the `review`/`replies` maps and suggestion-marked insertions/deletions are accepted (or
  re-apply them server-side as suggestions). Until then, document that `review` is trusted like
  `edit` and give that role only to trusted people. Touches `crates/quire-collab` (out of scope).
- **S-14 (forged authors).** Stamp authors on the server: when a connection adds a comment or
  reply, check `author.id == u:<account>` of that connection in `quire-collab` (reject or
  rewrite otherwise), and have the review index ignore author ids that do not match the
  connection that wrote the item. The index should also take `resolvedBy` only from
  `edit+` connections.
- **S-15 (token lifetime and scope).** Add `expires_at` (e.g. 90 days, renewable) and an
  optional scope (`projects` vs `admin`) to `access_tokens` (new migration); refuse `/admin/*`
  for tokens without the admin scope; offer "sign out everywhere" that also deletes tokens and
  delete tokens on password change, or ask in the UI (the desktop would need to sign in again).
  Cap the number of tokens per user.
- **S-16 (upload memory).** Stream `PUT /file` and multipart files to a temporary file under
  `<data_dir>/tmp` (as `zip.rs` already does) and move it into place; add a global semaphore
  for concurrent uploads.
- **S-17 (registration).** Count registrations per client IP (new table or a `kind` column on
  `login_failures`, new migration) and answer duplicates with the same message as success
  where possible (send "you already have an account" by mail once mail exists).
- **S-18 (member lookup).** Answer "invite sent / user added" uniformly, or create a pending
  project invite for unknown addresses instead of 404.
- **S-19 (cookie prefix).** When `public_url` is https, name the cookie `__Host-quire_session`
  (requires `Secure`, `Path=/`, no `Domain` — all already true); update `lib.rs` contract.
- **S-20 (proxy trust).** After deployment, log in once with a wrong password through Funnel
  and check `SELECT client_ip FROM login_failures`: it must show the real client address, not
  `127.0.0.1`. If not, set `trust_proxy = false` and accept per-email limits only, and protect
  `/metrics` by admin only.

## Checked and found fine

- **SQL injection:** all queries use bound parameters (`$n`); the only formatted SQL is the test
  helper's `CREATE/DROP DATABASE` with a generated name. Dynamic parts are compile-time
  `concat!` macros.
- **Passwords:** Argon2id with random salt, dummy hash for unknown accounts (same timing),
  10–1024 characters, concurrency semaphore; login failures limited per email and per IP;
  disabled accounts are rejected after the password check (no oracle without the password).
- **Sessions:** 32 random bytes, only sha256 stored, `HttpOnly`, `SameSite=Lax`, `Secure` with
  https, 30-day expiry with server-side check, renewal; login always creates a new session (no
  fixation); logout deletes the row and clears the cookie; password change ends all other
  sessions; disabling deletes all sessions.
- **CSRF:** every non-GET route authenticated by cookie goes through `CurrentUser`
  (`SessionUser`/`AdminUser` build on it) which requires `X-Quire-CSRF`; JSON bodies need
  `Content-Type: application/json` anyway; multipart and raw-body routes (upload, import,
  `PUT /file`) also go through `CurrentUser`. GET routes have no side effects beyond caches.
- **Cookie WebSockets:** `Origin` must equal `public_url`'s origin (no cross-site WebSocket
  hijacking); token WebSockets need a valid `qt_` token; authentication and membership are
  checked before the upgrade.
- **Authorization:** every project route checks membership (`projects::role`/`require`, 404 for
  non-members and deleted projects) and the minimum role matches the table in `lib.rs`: files
  read `read`, write/mkdir/rename/trash/upload `edit`; history read `read`, note `review`,
  snapshot/label/restore `edit`; chat list `read`, post `review`; threads `read`; ZIP export
  `read`; members/invites `owner`; project rename `owner`, main file `edit`; delete `owner`.
  `project` room writes need `edit`, file rooms `review`. Notifications are filtered by
  `user_id` and current membership; `mark_read` only touches own rows. Token deletion is scoped
  to the owner. Invite ids are scoped to their project. No IDOR found.
- **Removal from a project:** sockets closed and `removed` sent, which ends the project stream.
- **Invites:** 32-byte tokens, only hashes stored, expiry and `max_uses` checked under
  `FOR UPDATE`, fixed-email invites compared case-insensitively, invites cannot grant `owner`,
  account invites are single use (`used_at` under `FOR UPDATE`); `make_admin` only by admins
  or the CLI.
- **Admin:** all `/admin/*` routes use `AdminUser`; admins cannot demote or disable themselves.
- **Paths:** `check_path` rejects empty/`.`/`..` segments, absolute paths, backslashes, `:`,
  NUL and `.quire/`; every file, history, room and main-file path goes through it, and
  `quire-collab` checks again. The disk store joins checked segments only.
- **ZIP:** entries with `..`, absolute paths, backslashes, colons, symlinks or encryption are
  rejected; at most 10 000 entries; declared and actual sizes are both counted (a lying
  header is caught); upload streamed to a temp file with `max_upload_bytes`; cleanup on
  failure. Export flushes rooms and streams from an unlinked temp file;
  `Content-Disposition` is sanitized.
- **CLI import:** skips symlinks and enforces file/project/upload limits.
- **SSRF:** packages are fetched only from the configured upstream with validated name
  (`[a-z0-9-]{1,64}`) and version (`x.y.z`), 50 MiB cap, 30 s timeout, signed-in users only.
  Fonts are served only from `fonts_dir` with plain validated file names.
- **Logs:** the request span logs only the path (no query, so `?access_token=` never reaches
  the logs); tokens and passwords are never logged; internal errors are logged server-side
  and answered as "internal error".
- **Headers:** CSP `default-src 'self'` without `unsafe-eval` (only `wasm-unsafe-eval`),
  `object-src 'none'`, `frame-ancestors 'none'`; `nosniff`; `Referrer-Policy: same-origin`;
  raw file/history answers are `application/octet-stream` with `nosniff` (no stored XSS via
  uploaded HTML/SVG).
- **CORS:** an explicit origin list (`tauri://localhost`, `http://tauri.localhost`), `*`
  refused, no `Allow-Credentials` (cookies never cross origins; the desktop uses bearer
  tokens).
- **Body limits:** 1 MiB JSON; raw/multipart routes count bytes against the configured limits;
  chat 4000 characters, names 100/200 characters, list `limit`s capped at 200.
- **Metrics:** loopback without proxy headers or admin; others get 404 (see S-20 for the
  assumption).
- **Frontend XSS:** no `innerHTML`/`insertAdjacentHTML` with user data anywhere in
  `frontend/web/src` and `frontend/ui/src` (including `review/**`, `share/**`, chat,
  notifications, file tree, project names); the only `innerHTML` uses are constant SVG icons.
  Text goes through `textContent`/DOM nodes. Image previews use `<img src=blob:>` (no script
  execution for SVG). `openExternal` allows only http/https/mailto.
- **Token storage:** the desktop keeps its token in `localStorage` (`quire.server`), accepted
  for now; the web app uses only the HttpOnly cookie.
