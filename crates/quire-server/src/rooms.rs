//! Real-time rooms of all projects (CONTRACT for the public items; implemented in wave 2,
//! task "server-rooms"). Route: `GET /api/v1/projects/{id}/ws/{room}` (see lib.rs).
//!
//! One hub per project with open connections (loaded on first connection, saved and unloaded
//! after `room_idle` without connections), built on `quire-collab`'s room code. Files on disk
//! through the project folder of [`BlobStore::local_dir`]; Yjs state and history in
//! `<project>/.quire/` as in `quire-collab`.

use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::{WebSocketUpgrade, rejection::WebSocketUpgradeRejection};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, header};
use axum::response::Response;
use axum::routing::get;
use parking_lot::Mutex;
use quire_collab::{Access, ConnInfo, DocObserver, HubOptions, ProjectHub, Writers, is_text_doc};
use serde::Deserialize;
use uuid::Uuid;

use crate::api::Role;
use crate::app::PathParam;
use crate::auth::hash_token;
use crate::auth::session::{CurrentUser, TOKEN_PREFIX};
use crate::config::Config;
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::state::AppState;
use crate::storage::{BlobStore, check_path};
use crate::users::UserRow;

/// Told whenever a text document's state was saved (debounced, at most every few seconds per
/// document). Implemented by the review index (task "chat-notify"). Must return quickly: copy
/// what it needs out of `doc` and do database work on a spawned task.
pub trait DocListener: Send + Sync + 'static {
    fn doc_saved(&self, project: Uuid, path: &str, doc: &yrs::Doc);

    /// Like [`DocListener::doc_saved`], with the connections (`u:<account>`) that wrote the
    /// review items since the room was loaded.
    fn doc_saved_by(&self, project: Uuid, path: &str, doc: &yrs::Doc, writers: &Writers) {
        let _ = writers;
        self.doc_saved(project, path, doc);
    }
}

/// A [`DocListener`] seen by one project's hub.
struct ProjectObserver {
    project: Uuid,
    listener: Arc<dyn DocListener>,
}

impl DocObserver for ProjectObserver {
    fn doc_saved(&self, path: &str, doc: &yrs::Doc) {
        self.listener.doc_saved(self.project, path, doc);
    }

    fn doc_saved_by(&self, path: &str, doc: &yrs::Doc, writers: &Writers) {
        self.listener.doc_saved_by(self.project, path, doc, writers);
    }
}

type Hubs = Mutex<HashMap<Uuid, Arc<ProjectHub>>>;

pub struct Rooms {
    config: Arc<Config>,
    blobs: Arc<dyn BlobStore>,
    listener: Option<Arc<dyn DocListener>>,
    hubs: Arc<Hubs>,
    /// Serializes loading, so a project never gets two hubs.
    loading: tokio::sync::Mutex<()>,
    sweeper: std::sync::Once,
    /// Open WebSockets per user.
    sockets: Arc<Mutex<HashMap<Uuid, u32>>>,
}

/// Idle time of a hub without connections before it is saved and unloaded.
const ROOM_IDLE: Duration = Duration::from_secs(60);

/// Largest WebSocket message (and frame) a client may send; tungstenite's default is 64 MiB.
pub const MAX_MESSAGE_BYTES: usize = 16 << 20;

/// User id in awareness and for [`ProjectHub::close_user`].
fn conn_user_id(user: Uuid) -> String {
    format!("u:{user}")
}

/// Counts one open WebSocket of a user until dropped.
struct SocketGuard {
    sockets: Arc<Mutex<HashMap<Uuid, u32>>>,
    user: Uuid,
}

impl Drop for SocketGuard {
    fn drop(&mut self) {
        let mut sockets = self.sockets.lock();
        if let Some(n) = sockets.get_mut(&self.user) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                sockets.remove(&self.user);
            }
        }
    }
}

impl Rooms {
    pub fn new(
        config: Arc<Config>,
        blobs: Arc<dyn BlobStore>,
        listener: Option<Arc<dyn DocListener>>,
    ) -> Self {
        Self {
            config,
            blobs,
            listener,
            hubs: Arc::default(),
            loading: tokio::sync::Mutex::new(()),
            sweeper: std::sync::Once::new(),
            sockets: Arc::default(),
        }
    }

    /// The project's hub if it is loaded.
    pub(crate) fn loaded(&self, project: Uuid) -> Option<Arc<ProjectHub>> {
        self.hubs
            .lock()
            .get(&project)
            .filter(|h| !h.is_closed())
            .cloned()
    }

    /// The project's hub, loaded if needed (`meta.main` from `projects.main_file`).
    pub(crate) async fn hub(&self, st: &AppState, project: Uuid) -> ApiResult<Arc<ProjectHub>> {
        if let Some(hub) = self.loaded(project) {
            return Ok(hub);
        }
        let _loading = self.loading.lock().await;
        if let Some(hub) = self.loaded(project) {
            return Ok(hub);
        }
        let main: Option<String> =
            sqlx::query_scalar("SELECT main_file FROM projects WHERE id = $1")
                .bind(project)
                .fetch_optional(&st.db)
                .await?
                .flatten();
        let root = self
            .blobs
            .local_dir(project)
            .ok_or_else(|| ApiError::internal("project storage has no local folder"))?;
        let observer = self.listener.clone().map(|listener| {
            Arc::new(ProjectObserver { project, listener }) as Arc<dyn DocObserver>
        });
        let snapshot_idle = Duration::from_secs(self.config.history_idle_secs.max(1));
        let hub = tokio::task::spawn_blocking(move || {
            let data_dir = root.join(".quire");
            let history = quire_collab::History::open(&root, &data_dir.join("history.git"))
                .map_err(|e| ApiError::internal(format!("history of {project}: {e}")))?;
            let hub = ProjectHub::open(HubOptions {
                data_dir,
                snapshot_idle,
                room_idle: ROOM_IDLE,
                history: Some(Arc::new(history)),
                observer,
                ..HubOptions::new(&root)
            })
            .map_err(|e| ApiError::internal(format!("rooms of {project}: {e}")))?;
            if let Some(main) = main.as_deref() {
                hub.set_main(Some(main));
            }
            Ok::<_, ApiError>(hub)
        })
        .await
        .map_err(ApiError::internal)??;
        self.hubs.lock().insert(project, hub.clone());
        self.start_sweeper();
        Ok(hub)
    }

    /// Unloads hubs that have had no connections for [`ROOM_IDLE`].
    fn start_sweeper(&self) {
        self.sweeper.call_once(|| {
            let hubs: Weak<Hubs> = Arc::downgrade(&self.hubs);
            tokio::spawn(async move {
                let mut interval = tokio::time::interval(ROOM_IDLE / 12);
                loop {
                    interval.tick().await;
                    let Some(hubs) = hubs.upgrade() else { return };
                    let idle: Vec<Arc<ProjectHub>> = {
                        let mut hubs = hubs.lock();
                        let ids: Vec<Uuid> = hubs
                            .iter()
                            .filter(|(_, h)| h.is_closed() || h.idle_for() >= Some(ROOM_IDLE))
                            .map(|(id, _)| *id)
                            .collect();
                        ids.iter().filter_map(|id| hubs.remove(id)).collect()
                    };
                    for hub in idle {
                        close_hub(hub).await;
                    }
                }
            });
        });
    }

    /// Counts a new WebSocket of `user`; None when the user is at `max_ws_per_user`.
    fn open_socket(&self, user: Uuid) -> Option<SocketGuard> {
        let mut sockets = self.sockets.lock();
        let n = sockets.entry(user).or_default();
        if *n >= self.config.limits.max_ws_per_user {
            return None;
        }
        *n += 1;
        Some(SocketGuard {
            sockets: self.sockets.clone(),
            user,
        })
    }

    /// Projects with a loaded hub (metrics).
    pub fn projects_loaded(&self) -> usize {
        self.hubs.lock().values().filter(|h| !h.is_closed()).count()
    }

    /// Open WebSockets of all users (metrics).
    pub fn open_sockets(&self) -> u64 {
        self.sockets.lock().values().map(|n| u64::from(*n)).sum()
    }

    /// Saves and unloads the project's rooms and closes its connections (project deleted).
    pub async fn close_project(&self, project: Uuid) {
        let hub = self.hubs.lock().remove(&project);
        if let Some(hub) = hub {
            close_hub(hub).await;
        }
    }

    /// Closes the connections of one user in a project (removed from the project).
    pub async fn disconnect_user(&self, project: Uuid, user: Uuid) {
        if let Some(hub) = self.loaded(project) {
            hub.close_user(&conn_user_id(user));
        }
    }

    /// Closes the connections of one user in every loaded project (account disabled).
    pub async fn disconnect_user_everywhere(&self, user: Uuid) {
        let hubs: Vec<Arc<ProjectHub>> = self.hubs.lock().values().cloned().collect();
        let id = conn_user_id(user);
        for hub in hubs {
            hub.close_user(&id);
        }
    }

    /// True when `path` is a file on disk or has a live room.
    async fn file_exists(&self, project: Uuid, path: &str) -> bool {
        if self
            .loaded(project)
            .is_some_and(|hub| hub.live_text(path).is_some())
        {
            return true;
        }
        let Some(dir) = self.blobs.local_dir(project) else {
            return false;
        };
        let abs = path.split('/').fold(dir, |p, s| p.join(s));
        tokio::fs::metadata(abs).await.is_ok_and(|m| m.is_file())
    }

    /// The main file changed through the REST API: mirror it into the project room's `meta`.
    pub async fn set_main(&self, project: Uuid, path: Option<&str>) {
        if let Some(hub) = self.loaded(project) {
            let path = path.map(str::to_owned);
            let _ = tokio::task::spawn_blocking(move || hub.set_main(path.as_deref())).await;
        }
    }

    /// Saves the loaded rooms of one project, so the blob store holds the live text (ZIP export).
    pub async fn flush_project(&self, project: Uuid) {
        if let Some(hub) = self.loaded(project) {
            let flushed = tokio::task::spawn_blocking(move || hub.flush()).await;
            if !matches!(flushed, Ok(Ok(()))) {
                tracing::warn!("project {project}: saving rooms failed");
            }
        }
    }

    /// Saves every loaded room (shutdown).
    pub async fn flush_all(&self) {
        let hubs: Vec<(Uuid, Arc<ProjectHub>)> = self
            .hubs
            .lock()
            .iter()
            .map(|(id, h)| (*id, h.clone()))
            .collect();
        for (id, hub) in hubs {
            let flushed = tokio::task::spawn_blocking(move || hub.flush()).await;
            if !matches!(flushed, Ok(Ok(()))) {
                tracing::warn!("project {id}: saving rooms failed");
            }
        }
    }
}

async fn close_hub(hub: Arc<ProjectHub>) {
    let root = hub.root().to_path_buf();
    let closed = tokio::task::spawn_blocking(move || hub.close()).await;
    if !matches!(closed, Ok(Ok(()))) {
        tracing::warn!("{}: saving rooms failed", root.display());
    }
}

pub fn routes() -> Router<AppState> {
    Router::new().route("/projects/{id}/ws/{room}", get(ws))
}

#[derive(Deserialize)]
struct WsQuery {
    access_token: Option<String>,
}

/// `scheme://host[:port]` of a URL.
fn origin_of(url: &str) -> &str {
    let start = url.find("://").map_or(0, |i| i + 3);
    match url[start..].find('/') {
        Some(end) => &url[..start + end],
        None => url,
    }
}

/// The user of `?access_token=qt_…`.
async fn token_user(st: &AppState, token: &str) -> ApiResult<UserRow> {
    if !token.starts_with(TOKEN_PREFIX) {
        return Err(ApiError::new(
            ErrorCode::Unauthenticated,
            "bad access token",
        ));
    }
    sqlx::query_as(
        "UPDATE access_tokens t SET last_used = now() FROM users u
         WHERE t.token_hash = $1 AND u.id = t.user_id
         RETURNING u.*",
    )
    .bind(hash_token(token))
    .fetch_optional(&st.db)
    .await?
    .ok_or_else(|| ApiError::new(ErrorCode::Unauthenticated, "bad access token"))
}

/// Checks a room name: `project` or `file:<path>` of a text document.
fn check_room(room: &str) -> ApiResult<()> {
    if room == "project" {
        return Ok(());
    }
    let Some(path) = room.strip_prefix("file:") else {
        return Err(ApiError::invalid(format!("unknown room: {room}")));
    };
    check_path(path)?;
    if !is_text_doc(path) || !ProjectHub::is_room(room) {
        return Err(ApiError::invalid(format!("not a text document: {path}")));
    }
    Ok(())
}

async fn ws(
    State(st): State<AppState>,
    PathParam((id, room)): PathParam<(Uuid, String)>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    current: Option<axum::Extension<CurrentUser>>,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> ApiResult<Response> {
    let user = match query.access_token.as_deref().filter(|t| !t.is_empty()) {
        Some(token) => token_user(&st, token).await?,
        None => {
            let Some(axum::Extension(current)) = current else {
                return Err(ApiError::new(ErrorCode::Unauthenticated, "not signed in"));
            };
            if current.session.is_some() {
                // Cookies also come with cross-site WebSockets: only our own pages may use them.
                let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
                let ours = origin_of(&st.config.public_url);
                if !origin.is_some_and(|o| o.eq_ignore_ascii_case(ours)) {
                    return Err(ApiError::new(ErrorCode::Forbidden, "foreign origin"));
                }
            }
            current.user
        }
    };
    if user.disabled {
        return Err(ApiError::new(ErrorCode::Disabled, "account disabled"));
    }
    let role = crate::projects::role(&st.db, id, user.id).await?;
    check_room(&room)?;
    // Only edit+ may create files; a room for a missing file would create it on the first
    // write (reviewers) or keep an empty room in memory (readers).
    if role < Role::Edit
        && let Some(path) = room.strip_prefix("file:")
        && !st.rooms.file_exists(id, path).await
    {
        return Err(ApiError::not_found());
    }
    let upgrade = upgrade
        .map_err(|e| ApiError::invalid(e.to_string()))?
        .max_message_size(MAX_MESSAGE_BYTES)
        .max_frame_size(MAX_MESSAGE_BYTES);
    let guard = st
        .rooms
        .open_socket(user.id)
        .ok_or_else(|| ApiError::new(ErrorCode::RateLimited, "too many open connections"))?;
    let hub = st.rooms.hub(&st, id).await?;
    let conn = ConnInfo {
        user_id: conn_user_id(user.id),
        user_name: user.name,
        color: user.color,
        // Checked in the room: reviewers write only their own suggestions and comments in file
        // rooms, edit+ write review items only under their own author; the project room's
        // `meta` (main file, track-changes settings) is for owner/edit only.
        access: if role >= Role::Edit {
            Access::Edit
        } else if role >= Role::Review {
            Access::Review
        } else {
            Access::Read
        },
    };
    Ok(upgrade.on_upgrade(move |socket| async move {
        let _guard = guard;
        hub.serve_socket(socket, room, conn).await;
    }))
}
