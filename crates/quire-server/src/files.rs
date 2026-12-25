//! Project files over REST (`/projects/{id}/files`, `/file`, `/fs/*`, `/upload`), see lib.rs
//! "Routes, wave 2". Text documents of a loaded hub go through the hub (live rooms follow);
//! everything else through the [`crate::storage::BlobStore`].

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Multipart, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{Stream, StreamExt, TryStreamExt};
use quire_collab::{ProjectHub, is_text_doc};
use serde::Deserialize;
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use crate::api::{Role, TreeEntry};
use crate::app::{JsonBody, PathParam};
use crate::auth::session::CurrentUser;
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::projects;
use crate::state::AppState;
use crate::storage::check_path;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/projects/{id}/files", get(list))
        .route(
            "/projects/{id}/file",
            get(read).put(write).layer(DefaultBodyLimit::disable()),
        )
        .route("/projects/{id}/fs/mkdir", post(mkdir))
        .route("/projects/{id}/fs/rename", post(rename))
        .route("/projects/{id}/fs/trash", post(trash))
        .route(
            "/projects/{id}/upload",
            post(upload).layer(DefaultBodyLimit::disable()),
        )
}

/// Maps a file operation error to the API format.
pub(crate) fn io_error(e: std::io::Error) -> ApiError {
    match e.kind() {
        std::io::ErrorKind::InvalidInput => ApiError::invalid(e.to_string()),
        std::io::ErrorKind::IsADirectory => ApiError::new(ErrorCode::Conflict, "is a folder"),
        _ => e.into(),
    }
}

/// Runs blocking file work.
pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> ApiResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(ApiError::internal)?
        .map_err(io_error)
}

pub(crate) fn too_large(what: &str, max: u64) -> ApiError {
    ApiError::new(
        ErrorCode::TooLarge,
        format!("{what} larger than {max} bytes"),
    )
}

/// Updates `projects.size_bytes` and `updated_at` after a write.
pub(crate) async fn touch_project(st: &AppState, project: Uuid) -> ApiResult<()> {
    let blobs = st.blobs.clone();
    let size = blocking(move || blobs.size(project)).await?;
    sqlx::query("UPDATE projects SET size_bytes = $2, updated_at = now() WHERE id = $1")
        .bind(project)
        .bind(size as i64)
        .execute(&st.db)
        .await?;
    Ok(())
}

fn ok() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "ok": true }))
}

/// The project tree: from the hub if loaded (it is what the rooms see), else from the store.
async fn tree(
    st: &AppState,
    project: Uuid,
    hub: Option<Arc<ProjectHub>>,
) -> ApiResult<Vec<TreeEntry>> {
    match hub {
        Some(hub) => Ok(tokio::task::spawn_blocking(move || hub.tree())
            .await
            .map_err(ApiError::internal)?),
        None => {
            let blobs = st.blobs.clone();
            blocking(move || blobs.list(project)).await
        }
    }
}

async fn list(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
) -> ApiResult<Json<Vec<TreeEntry>>> {
    projects::require(&st.db, id, me.user.id, Role::Read).await?;
    Ok(Json(tree(&st, id, st.rooms.loaded(id)).await?))
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

fn bytes_response(bytes: Vec<u8>) -> Response {
    ([(header::CONTENT_TYPE, "application/octet-stream")], bytes).into_response()
}

async fn read(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    Query(q): Query<PathQuery>,
) -> ApiResult<Response> {
    projects::require(&st.db, id, me.user.id, Role::Read).await?;
    check_path(&q.path)?;
    if is_text_doc(&q.path)
        && let Some(hub) = st.rooms.loaded(id)
        && let Some(text) = hub.live_text(&q.path)
    {
        return Ok(bytes_response(text.into_bytes()));
    }
    let blobs = st.blobs.clone();
    let bytes = blocking(move || {
        let abs = blobs.local_dir(id).map(|d| d.join(&q.path));
        if abs.is_some_and(|a| a.is_dir()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::IsADirectory,
                "is a folder",
            ));
        }
        blobs.read(id, &q.path)
    })
    .await?;
    Ok(bytes_response(bytes))
}

/// Size of an existing file (0 if absent).
fn file_size(entries: &[TreeEntry], path: &str) -> u64 {
    entries
        .iter()
        .find(|e| e.path == path && !e.is_dir)
        .map_or(0, |e| e.size)
}

struct StagedFile {
    path: PathBuf,
    size: u64,
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

async fn stage(
    dir: &Path,
    mut chunks: impl Stream<Item = ApiResult<Bytes>> + Unpin,
    max_file: u64,
    upload: Option<(u64, u64)>,
) -> ApiResult<StagedFile> {
    let path = dir.join(format!(".upload-{}.tmp", Uuid::new_v4()));
    let handle = std::fs::File::create_new(&path)?;
    let mut staged = StagedFile { path, size: 0 };
    let mut file = tokio::fs::File::from_std(handle);
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk?;
        staged.size += chunk.len() as u64;
        if let Some((previous, max)) = upload
            && staged.size > max - previous
        {
            return Err(too_large("upload", max));
        }
        if staged.size > max_file {
            return Err(too_large("file", max_file));
        }
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    file.sync_all().await?;
    Ok(staged)
}

impl StagedFile {
    fn install(
        &self,
        st: &AppState,
        id: Uuid,
        path: &str,
        hub: Option<&ProjectHub>,
    ) -> std::io::Result<()> {
        if let Some(hub) = hub
            && is_text_doc(path)
            && hub.live_text(path).is_some()
        {
            return hub.put_file(path, &std::fs::read(&self.path)?);
        }
        st.blobs.put_file(id, path, &self.path)
    }
}

async fn write(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    Query(q): Query<PathQuery>,
    body: Body,
) -> ApiResult<StatusCode> {
    projects::require(&st.db, id, me.user.id, Role::Edit).await?;
    check_path(&q.path)?;
    let limits = &st.config.limits;
    let chunks = body
        .into_data_stream()
        .map_err(|_| too_large("file", limits.max_file_bytes));
    let staged = stage(&st.config.data_dir, chunks, limits.max_file_bytes, None).await?;
    let blobs = st.blobs.clone();
    let entries = blocking(move || blobs.list(id)).await?;
    let total: u64 = entries.iter().map(|e| e.size).sum();
    let after = total - file_size(&entries, &q.path) + staged.size;
    if after > limits.max_project_bytes {
        return Err(too_large("project", limits.max_project_bytes));
    }
    let hub = st.rooms.loaded(id);
    let state = st.clone();
    blocking(move || {
        staged.install(&state, id, &q.path, hub.as_deref())?;
        if let Some(hub) = hub {
            hub.flush()?;
        }
        Ok(())
    })
    .await?;
    touch_project(&st, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct PathBody {
    path: String,
}

async fn mkdir(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(body): JsonBody<PathBody>,
) -> ApiResult<Json<serde_json::Value>> {
    projects::require(&st.db, id, me.user.id, Role::Edit).await?;
    check_path(&body.path)?;
    let hub = st.rooms.loaded(id);
    let blobs = st.blobs.clone();
    blocking(move || match hub {
        Some(hub) => hub.mkdir(&body.path),
        None => blobs.mkdir(id, &body.path),
    })
    .await?;
    touch_project(&st, id).await?;
    Ok(ok())
}

#[derive(Deserialize)]
struct RenameBody {
    from: String,
    to: String,
}

async fn rename(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(body): JsonBody<RenameBody>,
) -> ApiResult<Json<serde_json::Value>> {
    projects::require(&st.db, id, me.user.id, Role::Edit).await?;
    check_path(&body.from)?;
    check_path(&body.to)?;
    if body.from == body.to || body.to.starts_with(&format!("{}/", body.from)) {
        return Err(ApiError::invalid(format!(
            "cannot move {} to {}",
            body.from, body.to
        )));
    }
    let hub = st.rooms.loaded(id);
    let blobs = st.blobs.clone();
    blocking(move || match hub {
        Some(hub) => hub.rename(&body.from, &body.to),
        None => blobs.rename(id, &body.from, &body.to),
    })
    .await?;
    touch_project(&st, id).await?;
    Ok(ok())
}

async fn trash(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(body): JsonBody<PathBody>,
) -> ApiResult<Json<serde_json::Value>> {
    projects::require(&st.db, id, me.user.id, Role::Edit).await?;
    check_path(&body.path)?;
    let hub = st.rooms.loaded(id);
    let blobs = st.blobs.clone();
    blocking(move || match hub {
        Some(hub) => hub.trash(&body.path),
        None => blobs.trash(id, &body.path),
    })
    .await?;
    touch_project(&st, id).await?;
    Ok(ok())
}

fn multipart_error(e: axum::extract::multipart::MultipartError) -> ApiError {
    if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
        ApiError::new(ErrorCode::TooLarge, "upload too large")
    } else {
        ApiError::invalid(e.body_text())
    }
}

async fn upload(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    mut form: Multipart,
) -> ApiResult<Json<Vec<TreeEntry>>> {
    projects::require(&st.db, id, me.user.id, Role::Edit).await?;
    let limits = st.config.limits.clone();
    let mut first = form
        .next_field()
        .await
        .map_err(multipart_error)?
        .ok_or_else(|| ApiError::invalid("missing field dir"))?;
    if first.name() != Some("dir") {
        return Err(ApiError::invalid("first field must be dir"));
    }
    // Keep only the normalized directory, including across chunk boundaries.
    let mut dir = Vec::new();
    let mut slashes = 0usize;
    while let Some(chunk) = first.chunk().await.map_err(multipart_error)? {
        for &byte in &chunk {
            if byte == b'/' {
                if !dir.is_empty() {
                    slashes = (slashes + 1).min(513);
                }
            } else {
                if dir.len() + slashes >= 512 {
                    return Err(ApiError::invalid("directory path too long"));
                }
                dir.resize(dir.len() + slashes, b'/');
                dir.push(byte);
                slashes = 0;
            }
        }
    }
    drop(first);
    let dir = String::from_utf8_lossy(&dir);
    if !dir.is_empty() {
        check_path(&dir)?;
    }

    // Stage every file before changing the project.
    let mut files = Vec::new();
    let mut total = 0u64;
    while let Some(field) = form.next_field().await.map_err(multipart_error)? {
        let Some(name) = field.file_name().map(str::to_owned) else {
            continue;
        };
        let path = if dir.is_empty() {
            name
        } else {
            format!("{dir}/{name}")
        };
        check_path(&path)?;
        let staged = stage(
            &st.config.data_dir,
            field.map_err(multipart_error),
            limits.max_file_bytes,
            Some((total, limits.max_upload_bytes)),
        )
        .await?;
        total += staged.size;
        files.push((path, staged));
    }

    let blobs = st.blobs.clone();
    let entries = blocking(move || blobs.list(id)).await?;
    let mut after: u64 = entries.iter().map(|e| e.size).sum();
    for (path, data) in &files {
        after = after - file_size(&entries, path).min(after) + data.size;
    }
    if after > limits.max_project_bytes {
        return Err(too_large("project", limits.max_project_bytes));
    }

    let hub = st.rooms.loaded(id);
    let state = st.clone();
    let hub2 = hub.clone();
    blocking(move || {
        for (path, data) in &files {
            data.install(&state, id, path, hub2.as_deref())?;
        }
        match &hub2 {
            Some(hub) => hub.flush(),
            None => Ok(()),
        }
    })
    .await?;
    touch_project(&st, id).await?;
    Ok(Json(tree(&st, id, hub).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunks() -> impl Stream<Item = ApiResult<Bytes>> {
        futures_util::stream::iter([Ok(Bytes::from_static(b"ab")), Ok(Bytes::from_static(b"cd"))])
    }

    #[tokio::test]
    async fn stage_removes_partial_file_on_limit() {
        let dir = tempfile::tempdir().unwrap();
        let result = stage(dir.path(), chunks(), 3, None).await;
        assert!(matches!(
            result,
            Err(ApiError {
                code: ErrorCode::TooLarge,
                ..
            })
        ));
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    }

    #[tokio::test]
    async fn stage_accepts_exact_limit() {
        let dir = tempfile::tempdir().unwrap();
        let file = stage(dir.path(), chunks(), 4, Some((2, 6))).await.unwrap();
        assert_eq!(std::fs::read(&file.path).unwrap(), b"abcd");
        drop(file);
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    }
}
