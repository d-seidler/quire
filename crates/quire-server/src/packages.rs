//! Typst Universe packages for the browser compiler: `GET /packages/preview/{name}/{version}`,
//! a caching proxy for `<package_upstream>/preview/<name>-<version>.tar.gz`. Signed-in users
//! only, so the server is not an open proxy. See lib.rs "Routes, wave 2".

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use parking_lot::Mutex;
use uuid::Uuid;

use crate::app::PathParam;
use crate::auth::session::CurrentUser;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

/// Largest package accepted from upstream.
pub const MAX_PACKAGE_BYTES: u64 = 50 << 20;
/// How long an upstream 404 is remembered.
const MISS_TTL: Duration = Duration::from_secs(600);
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

pub fn routes() -> Router<AppState> {
    Router::new().route("/packages/preview/{name}/{version}", get(package))
}

/// Upstream URLs that answered 404, with the time of the answer.
static MISSES: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);
/// One lock per cache file, so concurrent requests for the same package fetch once.
static LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(Default::default);
static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .user_agent(concat!("quire-server/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("HTTP client")
});

/// `[a-z0-9-]{1,64}`.
pub fn valid_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// `\d{1,4}\.\d{1,4}\.\d{1,4}`.
pub fn valid_version(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| (1..=4).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
}

async fn package(
    State(st): State<AppState>,
    _me: CurrentUser,
    PathParam((name, version)): PathParam<(String, String)>,
) -> ApiResult<Response> {
    if !valid_name(&name) {
        return Err(ApiError::invalid("name: [a-z0-9-], 1 to 64 characters"));
    }
    if !valid_version(&version) {
        return Err(ApiError::invalid("version: expected x.y.z"));
    }
    let file_name = format!("{name}-{version}.tar.gz");
    let path = st
        .config
        .data_dir
        .join("packages")
        .join("preview")
        .join(&file_name);
    let url = format!(
        "{}/preview/{file_name}",
        st.config.package_upstream.trim_end_matches('/')
    );

    let bytes = match tokio::fs::read(&path).await {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let lock = LOCKS.lock().entry(path.clone()).or_default().clone();
            let _guard = lock.lock().await;
            // Another request may have fetched it while we waited.
            match tokio::fs::read(&path).await {
                Ok(bytes) => bytes,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    let bytes = fetch(&url).await?;
                    store(&path, &bytes).await?;
                    bytes
                }
                Err(e) => return Err(e.into()),
            }
        }
        Err(e) => return Err(e.into()),
    };
    Ok((
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/gzip"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            ),
        ],
        bytes,
    )
        .into_response())
}

/// Downloads a package; 404 `not_found` for upstream 404 (remembered for [`MISS_TTL`]).
async fn fetch(url: &str) -> ApiResult<Vec<u8>> {
    {
        let mut misses = MISSES.lock();
        misses.retain(|_, at| at.elapsed() < MISS_TTL);
        if misses.contains_key(url) {
            return Err(ApiError::not_found());
        }
    }
    let mut res = HTTP
        .get(url)
        .send()
        .await
        .map_err(|e| ApiError::internal(format!("package upstream {url}: {e}")))?;
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        MISSES.lock().insert(url.to_owned(), Instant::now());
        return Err(ApiError::not_found());
    }
    if !res.status().is_success() {
        return Err(ApiError::internal(format!(
            "package upstream {url}: status {}",
            res.status()
        )));
    }
    if res.content_length().is_some_and(|n| n > MAX_PACKAGE_BYTES) {
        return Err(ApiError::internal(format!(
            "package upstream {url}: larger than {MAX_PACKAGE_BYTES} bytes"
        )));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|e| ApiError::internal(format!("package upstream {url}: {e}")))?
    {
        if (bytes.len() + chunk.len()) as u64 > MAX_PACKAGE_BYTES {
            return Err(ApiError::internal(format!(
                "package upstream {url}: larger than {MAX_PACKAGE_BYTES} bytes"
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Writes the cache file atomically (temp file + rename).
async fn store(path: &Path, bytes: &[u8]) -> ApiResult<()> {
    let dir = path
        .parent()
        .ok_or_else(|| ApiError::internal("cache path"))?;
    tokio::fs::create_dir_all(dir).await?;
    let tmp = dir.join(format!(".{}.tmp", Uuid::new_v4().simple()));
    let written = async {
        tokio::fs::write(&tmp, bytes).await?;
        tokio::fs::rename(&tmp, path).await
    }
    .await;
    if let Err(e) = written {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{valid_name, valid_version};

    #[test]
    fn names_and_versions() {
        assert!(valid_name("cetz"));
        assert!(valid_name("tablex-2"));
        assert!(!valid_name(""));
        assert!(!valid_name("Cetz"));
        assert!(!valid_name("a_b"));
        assert!(!valid_name("../x"));
        assert!(!valid_name(&"a".repeat(65)));
        assert!(valid_version("0.2.10"));
        assert!(!valid_version("1.2"));
        assert!(!valid_version("1.2.3.4"));
        assert!(!valid_version("1.2.x"));
        assert!(!valid_version("1.2.12345"));
        assert!(!valid_version("1..2"));
    }
}
