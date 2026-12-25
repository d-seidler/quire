//! Projects as ZIP files: `GET /projects/{id}/zip` (download) and `POST /projects/import`
//! (create a project from an uploaded ZIP). See lib.rs "Routes, wave 2".
//!
//! Live rooms save their text to the project folder within 500 ms and [`crate::rooms::Rooms`]
//! has no public way to read a room's current text, so the export reads everything from the
//! [`BlobStore`].

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::multipart::{Field, MultipartRejection};
use axum::extract::{DefaultBodyLimit, Multipart, State};
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::api;
use crate::app::PathParam;
use crate::auth::session::CurrentUser;
use crate::db;
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::projects::{self, MAIN_FILE};
use crate::state::AppState;
use crate::storage::{BlobStore, check_path};

/// Most entries an imported ZIP may have.
pub const MAX_ENTRIES: usize = 10_000;
/// Longest project name accepted in the multipart field `name` (bytes).
const MAX_NAME_BYTES: usize = 4096;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/projects/{id}/zip", get(export))
        .route(
            "/projects/import",
            // The upload limit comes from the config; `import` counts the bytes itself.
            post(import).layer(DefaultBodyLimit::disable()),
        )
}

/// Runs blocking work (ZIP and [`BlobStore`] calls) off the async threads.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> ApiResult<T> + Send + 'static,
) -> ApiResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(ApiError::internal)?
}

/// A fresh path for a temporary file under `<data_dir>/tmp/` (same disk as the projects).
fn temp_path(st: &AppState, ext: &str) -> PathBuf {
    st.config
        .data_dir
        .join("tmp")
        .join(format!("{}.{ext}", Uuid::new_v4().simple()))
}

/// Removes the file when dropped.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

// ---------------------------------------------------------------------------------------------
// Export

async fn export(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
) -> ApiResult<Response> {
    let project = projects::summary(&st.db, id, me.user.id).await?;
    // Open rooms save with a short delay; save them now so the archive has the live text.
    st.rooms.flush_project(id).await;
    let blobs = st.blobs.clone();
    let path = temp_path(&st, "zip");
    let file = blocking(move || Ok(build_zip(blobs.as_ref(), id, &path)?)).await?;

    let stream =
        futures_util::stream::unfold(Some(tokio::fs::File::from_std(file)), |state| async {
            let mut file = state?;
            let mut buf = vec![0u8; 64 * 1024];
            match file.read(&mut buf).await {
                Ok(0) => None,
                Ok(n) => {
                    buf.truncate(n);
                    Some((Ok(Bytes::from(buf)), Some(file)))
                }
                Err(e) => Some((Err::<Bytes, io::Error>(e), None)),
            }
        });
    let disposition =
        HeaderValue::from_str(&content_disposition(&project.name)).map_err(ApiError::internal)?;
    Ok((
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/zip"),
            ),
            (header::CONTENT_DISPOSITION, disposition),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}

/// Writes all project files (deflate) to a temporary file at `path` and returns it rewound.
/// The file is unlinked right after creation, so it disappears once the answer is sent.
fn build_zip(blobs: &dyn BlobStore, project: Uuid, path: &Path) -> io::Result<File> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let file = File::options()
        .read(true)
        .write(true)
        .create_new(true)
        .open(path)?;
    std::fs::remove_file(path)?;
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut zip = ZipWriter::new(file);
    for entry in blobs.list(project)? {
        if entry.is_dir {
            continue;
        }
        let bytes = blobs.read(project, &entry.path)?;
        zip.start_file(entry.path.as_str(), options)
            .map_err(io::Error::other)?;
        zip.write_all(&bytes)?;
    }
    let mut file = zip.finish().map_err(io::Error::other)?;
    file.flush()?;
    file.rewind()?;
    Ok(file)
}

/// `attachment` with a plain ASCII `filename` and the exact name as RFC 5987 `filename*`.
fn content_disposition(project_name: &str) -> String {
    let mut name: String = project_name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    name = name.trim().trim_matches('.').trim().to_owned();
    if name.is_empty() {
        name = "project".into();
    }
    name.push_str(".zip");
    let ascii: String = name
        .chars()
        .map(|c| if c.is_ascii() { c } else { '_' })
        .collect();
    let mut encoded = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b) {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{b:02X}"));
        }
    }
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
}

// ---------------------------------------------------------------------------------------------
// Import

fn bad_zip(e: impl std::fmt::Display) -> ApiError {
    ApiError::invalid(format!("not a valid ZIP file: {e}"))
}

fn bad_multipart(e: impl std::fmt::Display) -> ApiError {
    ApiError::invalid(format!("multipart: {e}"))
}

async fn import(
    State(st): State<AppState>,
    me: CurrentUser,
    multipart: Result<Multipart, MultipartRejection>,
) -> ApiResult<Json<api::Project>> {
    let mut multipart = multipart.map_err(|e| bad_multipart(e.body_text()))?;
    let max_upload = st.config.limits.max_upload_bytes;
    let mut name: Option<String> = None;
    let mut upload: Option<TempFile> = None;
    while let Some(mut field) = multipart.next_field().await.map_err(bad_multipart)? {
        match field.name() {
            Some("name") => {
                let bytes = read_small(&mut field, MAX_NAME_BYTES).await?;
                name = Some(
                    String::from_utf8(bytes).map_err(|_| ApiError::invalid("name: not UTF-8"))?,
                );
            }
            Some("file") => {
                let temp = TempFile(temp_path(&st, "upload"));
                save_field(&mut field, &temp.0, max_upload).await?;
                upload = Some(temp);
            }
            _ => {}
        }
    }
    let name = name.ok_or_else(|| ApiError::invalid("name: missing"))?;
    let upload = upload.ok_or_else(|| ApiError::invalid("file: missing"))?;

    let max_bytes = st.config.limits.max_project_bytes;
    let max_file = st.config.limits.max_file_bytes;
    let zip_path = upload.0.clone();
    let (archive, entries) = blocking(move || {
        let file = File::open(&zip_path)?;
        let mut archive = ZipArchive::new(file).map_err(bad_zip)?;
        let entries = plan(&mut archive, max_bytes, max_file)?;
        Ok((archive, entries))
    })
    .await?;

    let (id, name) = projects::insert_project(&st, me.user.id, &name).await?;
    match fill(&st, id, archive, entries, max_bytes).await {
        Ok((files, size, main)) => {
            sqlx::query(
                "UPDATE projects SET main_file = $2, size_bytes = $3, updated_at = now() WHERE id = $1",
            )
            .bind(id)
            .bind(main.as_deref())
            .bind(size as i64)
            .execute(&st.db)
            .await?;
            db::audit(
                &st.db,
                Some(me.user.id),
                Some(id),
                "project.imported",
                serde_json::json!({ "name": name, "files": files, "bytes": size }),
            )
            .await?;
            drop(upload);
            Ok(Json(projects::project_for(&st, id, me.user.id).await?))
        }
        Err(e) => {
            remove_project(&st, id).await;
            Err(e)
        }
    }
}

/// Reads a small text field, at most `max` bytes.
async fn read_small(field: &mut Field<'_>, max: usize) -> ApiResult<Vec<u8>> {
    let mut out = Vec::new();
    while let Some(chunk) = field.chunk().await.map_err(bad_multipart)? {
        if out.len() + chunk.len() > max {
            return Err(ApiError::invalid("name: too long"));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Streams a field into a new file at `path`, at most `max` bytes (else 413 `too_large`).
async fn save_field(field: &mut Field<'_>, path: &Path, max: u64) -> ApiResult<()> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let mut file = tokio::fs::File::create(path).await?;
    let mut total = 0u64;
    while let Some(chunk) = field.chunk().await.map_err(bad_multipart)? {
        total += chunk.len() as u64;
        if total > max {
            return Err(ApiError::new(
                ErrorCode::TooLarge,
                format!("file: larger than {max} bytes"),
            ));
        }
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    Ok(())
}

/// Checks every entry and returns the files to extract as (archive index, project path).
/// `fill` never reads more than an entry declares, so `max_file` holds for the extracted bytes.
fn plan(
    archive: &mut ZipArchive<File>,
    max_bytes: u64,
    max_file: u64,
) -> ApiResult<Vec<(usize, String)>> {
    if archive.len() > MAX_ENTRIES {
        return Err(ApiError::invalid(format!(
            "ZIP has more than {MAX_ENTRIES} entries"
        )));
    }
    let mut files: Vec<(usize, Vec<String>)> = Vec::new();
    let mut declared = 0u64;
    for index in 0..archive.len() {
        let entry = archive.by_index_raw(index).map_err(bad_zip)?;
        let raw = entry.name().map_err(bad_zip)?.into_owned();
        let bad = |why: &str| ApiError::invalid(format!("ZIP entry {raw:?}: {why}"));
        if raw.starts_with('/') || raw.contains('\\') || raw.contains('\0') {
            return Err(bad("absolute path or backslash"));
        }
        if raw.contains(':') {
            return Err(bad("drive prefix or colon"));
        }
        let segments: Vec<String> = raw
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .map(str::to_owned)
            .collect();
        if segments.iter().any(|s| s == "..") {
            return Err(bad("`..` in path"));
        }
        if entry.is_symlink() {
            return Err(bad("symbolic link"));
        }
        if entry.encrypted() {
            return Err(bad("encrypted"));
        }
        let skipped = segments.is_empty()
            || segments[0] == ".quire"
            || segments[0] == "__MACOSX"
            || segments.iter().any(|s| s == ".DS_Store");
        if entry.is_dir() || skipped {
            continue;
        }
        if entry.size() > max_file {
            return Err(bad(&format!("larger than {max_file} bytes")));
        }
        declared = declared.saturating_add(entry.size());
        if declared > max_bytes {
            return Err(ApiError::invalid(format!(
                "ZIP content larger than {max_bytes} bytes"
            )));
        }
        files.push((index, segments));
    }

    // One shared top folder (e.g. `thesis/…`) is stripped.
    let strip = match files.first() {
        Some((_, first)) => files.iter().all(|(_, s)| s.len() > 1 && s[0] == first[0]),
        None => false,
    };
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(files.len());
    for (index, segments) in files {
        let segments = if strip { &segments[1..] } else { &segments[..] };
        if segments[0] == ".quire" {
            continue;
        }
        let path = segments.join("/");
        check_path(&path)?;
        if !seen.insert(path.clone()) {
            return Err(ApiError::invalid(format!("ZIP entry {path:?}: duplicate")));
        }
        out.push((index, path));
    }
    Ok(out)
}

/// Creates the project folder and extracts the planned entries, counting the real bytes
/// (a ZIP may declare less than it holds). Returns (file count, bytes, main file).
async fn fill(
    st: &AppState,
    project: Uuid,
    mut archive: ZipArchive<File>,
    entries: Vec<(usize, String)>,
    max_bytes: u64,
) -> ApiResult<(usize, u64, Option<String>)> {
    let blobs: Arc<dyn BlobStore> = st.blobs.clone();
    blocking(move || {
        blobs.create_project(project)?;
        let mut total = 0u64;
        for (index, path) in &entries {
            let entry = archive.by_index(*index).map_err(bad_zip)?;
            let declared = entry.size();
            let budget = declared.min(max_bytes - total);
            let mut bytes = Vec::with_capacity(budget.min(1 << 20) as usize);
            entry
                .take(budget + 1)
                .read_to_end(&mut bytes)
                .map_err(bad_zip)?;
            let n = bytes.len() as u64;
            if n > declared {
                return Err(ApiError::invalid(format!(
                    "ZIP entry {path:?}: more data than declared"
                )));
            }
            if total + n > max_bytes {
                return Err(ApiError::invalid(format!(
                    "ZIP content larger than {max_bytes} bytes"
                )));
            }
            total += n;
            blobs.write(project, path, &bytes)?;
        }
        let main = if entries.iter().any(|(_, p)| p == MAIN_FILE) {
            Some(MAIN_FILE.to_owned())
        } else {
            let mut top = entries
                .iter()
                .map(|(_, p)| p)
                .filter(|p| !p.contains('/') && p.ends_with(".typ"));
            match (top.next(), top.next()) {
                (Some(only), None) => Some(only.clone()),
                _ => None,
            }
        };
        Ok((entries.len(), total, main))
    })
    .await
}

/// Removes a half-created project: row (with memberships) and folder.
async fn remove_project(st: &AppState, project: Uuid) {
    if let Err(e) = sqlx::query("DELETE FROM projects WHERE id = $1")
        .bind(project)
        .execute(&st.db)
        .await
    {
        tracing::error!("import cleanup of project {project}: {e}");
    }
    let blobs = st.blobs.clone();
    let removed = tokio::task::spawn_blocking(move || match blobs.local_dir(project) {
        Some(dir) if dir.exists() => std::fs::remove_dir_all(dir),
        Some(_) => Ok(()),
        None => match blobs.delete_project(project) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            r => r,
        },
    })
    .await;
    match removed {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::error!("import cleanup of project {project} files: {e}"),
        Err(e) => tracing::error!("import cleanup of project {project} files: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::content_disposition;

    #[test]
    fn disposition() {
        assert_eq!(
            content_disposition("Thesis"),
            "attachment; filename=\"Thesis.zip\"; filename*=UTF-8''Thesis.zip"
        );
        assert_eq!(
            content_disposition("Bär/\"x\""),
            "attachment; filename=\"B_r__x_.zip\"; filename*=UTF-8''B%C3%A4r__x_.zip"
        );
        assert_eq!(
            content_disposition(" .. "),
            "attachment; filename=\"project.zip\"; filename*=UTF-8''project.zip"
        );
    }
}
