//! Project history (`/projects/{id}/history…`): the same sub-routes, parameters and answers as
//! `quire-collab`'s `/api/history…`, on `<project>/.quire/history.git` through the project's
//! hub (which also takes the automatic snapshots after `history_idle_secs`).

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use quire_collab::{FileDiff, HistorySource, ProjectHub, Version};
use serde::Deserialize;
use uuid::Uuid;

use crate::api::Role;
use crate::app::{JsonBody, PathParam};
use crate::auth::session::CurrentUser;
use crate::error::{ApiError, ApiResult};
use crate::files::touch_project;
use crate::projects;
use crate::state::AppState;
use crate::storage::check_path;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/projects/{id}/history", get(list))
        .route("/projects/{id}/history/version", get(version))
        .route("/projects/{id}/history/diff", get(diff))
        .route("/projects/{id}/history/file", get(file))
        .route("/projects/{id}/history/snapshot", post(snapshot))
        .route("/projects/{id}/history/label", post(label))
        .route("/projects/{id}/history/unlabel", post(unlabel))
        .route("/projects/{id}/history/note", post(note))
        .route("/projects/{id}/history/restore", post(restore))
}

/// Checks the caller's role and returns the project's hub and its history.
async fn open(
    st: &AppState,
    me: &CurrentUser,
    project: Uuid,
    min: Role,
) -> ApiResult<(Arc<ProjectHub>, Arc<dyn HistorySource>)> {
    projects::require(&st.db, project, me.user.id, min).await?;
    let hub = st.rooms.hub(st, project).await?;
    let history = hub
        .history()
        .ok_or_else(|| ApiError::internal("hub without history"))?;
    Ok((hub, history))
}

fn failed(e: String) -> ApiError {
    ApiError::internal(format!("history: {e}"))
}

/// Runs blocking history work.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> ApiResult<T> + Send + 'static,
) -> ApiResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(ApiError::internal)?
}

fn ok() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "ok": true }))
}

/// Most versions one list request returns.
pub const MAX_LIST: usize = 500;

/// `limit` of a list request: default 50, at most [`MAX_LIST`].
fn list_limit(limit: Option<usize>) -> usize {
    limit.unwrap_or(50).min(MAX_LIST)
}

#[derive(Deserialize)]
struct ListQuery {
    limit: Option<usize>,
    before: Option<String>,
}

async fn list(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Vec<Version>>> {
    let (_, h) = open(&st, &me, id, Role::Read).await?;
    blocking(move || {
        h.list(
            list_limit(q.limit),
            q.before.as_deref().filter(|b| !b.is_empty()),
        )
        .map(Json)
        .map_err(failed)
    })
    .await
}

#[derive(Deserialize)]
struct RevQuery {
    rev: String,
}

async fn version(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    Query(q): Query<RevQuery>,
) -> ApiResult<Json<Version>> {
    let (_, h) = open(&st, &me, id, Role::Read).await?;
    blocking(move || h.version(&q.rev).map(Json).map_err(failed)).await
}

#[derive(Deserialize)]
struct DiffQuery {
    from: String,
    to: Option<String>,
    path: Option<String>,
}

async fn diff(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    Query(q): Query<DiffQuery>,
) -> ApiResult<Json<Vec<FileDiff>>> {
    let (hub, h) = open(&st, &me, id, Role::Read).await?;
    let path = q.path.filter(|p| !p.is_empty());
    if let Some(p) = &path {
        check_path(p)?;
    }
    blocking(move || {
        let to = q.to.as_deref().filter(|t| !t.is_empty());
        if to.is_none() {
            // Diff against "now": make sure the files are current.
            let _ = hub.flush();
        }
        h.diff(&q.from, to, path.as_deref())
            .map(Json)
            .map_err(failed)
    })
    .await
}

#[derive(Deserialize)]
struct FileQuery {
    rev: String,
    path: String,
}

async fn file(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    Query(q): Query<FileQuery>,
) -> ApiResult<Response> {
    let (_, h) = open(&st, &me, id, Role::Read).await?;
    check_path(&q.path)?;
    blocking(move || match h.file_at(&q.rev, &q.path).map_err(failed)? {
        Some(bytes) => {
            Ok(([(header::CONTENT_TYPE, "application/octet-stream")], bytes).into_response())
        }
        None => Err(ApiError::not_found()),
    })
    .await
}

#[derive(Deserialize)]
struct SnapshotBody {
    #[serde(default)]
    message: String,
}

async fn snapshot(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(body): JsonBody<SnapshotBody>,
) -> ApiResult<Json<Option<Version>>> {
    let (hub, _) = open(&st, &me, id, Role::Edit).await?;
    blocking(move || hub.snapshot(&body.message).map(Json).map_err(failed)).await
}

#[derive(Deserialize)]
struct LabelBody {
    rev: String,
    name: String,
}

async fn label(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(body): JsonBody<LabelBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let (_, h) = open(&st, &me, id, Role::Edit).await?;
    if body.name.trim().is_empty() {
        return Err(ApiError::invalid("name: empty"));
    }
    blocking(move || h.label(&body.rev, &body.name).map_err(failed)).await?;
    Ok(ok())
}

async fn unlabel(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(body): JsonBody<LabelBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let (_, h) = open(&st, &me, id, Role::Edit).await?;
    blocking(move || h.remove_label(&body.rev, &body.name).map_err(failed)).await?;
    Ok(ok())
}

#[derive(Deserialize)]
struct NoteBody {
    /// Ignored: the author is the signed-in account.
    #[serde(default)]
    #[allow(dead_code)]
    author: String,
    text: String,
}

async fn note(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(body): JsonBody<NoteBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let (hub, _) = open(&st, &me, id, Role::Review).await?;
    if body.text.trim().is_empty() {
        return Err(ApiError::invalid("text: empty"));
    }
    hub.add_note(&me.user.name, &body.text);
    Ok(ok())
}

#[derive(Deserialize)]
struct RestoreBody {
    rev: String,
    path: String,
}

async fn restore(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(body): JsonBody<RestoreBody>,
) -> ApiResult<Json<Option<Version>>> {
    let (hub, h) = open(&st, &me, id, Role::Edit).await?;
    check_path(&body.path)?;
    let version = blocking(move || {
        let bytes = h
            .file_at(&body.rev, &body.path)
            .map_err(failed)?
            .ok_or_else(ApiError::not_found)?;
        hub.restore(&body.path, &bytes).map_err(failed)
    })
    .await?;
    touch_project(&st, id).await?;
    Ok(Json(version))
}

#[cfg(test)]
mod tests {
    use super::{MAX_LIST, list_limit};

    #[test]
    fn list_limit_is_capped() {
        assert_eq!(list_limit(None), 50);
        assert_eq!(list_limit(Some(7)), 7);
        assert_eq!(list_limit(Some(usize::MAX)), MAX_LIST);
    }
}
