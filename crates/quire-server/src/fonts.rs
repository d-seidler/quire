//! Extra fonts for the browser compiler from `Config::fonts_dir`: `GET /fonts` and
//! `GET /fonts/{file}`. Signed-in users only. See lib.rs "Routes, wave 2".

use axum::extract::State;
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};

use crate::api;
use crate::app::PathParam;
use crate::auth::session::CurrentUser;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

/// Style suffixes removed from a file stem to get the family (`Foo-BoldItalic` → `Foo`).
const STYLES: &[&str] = &[
    "regular",
    "bold",
    "italic",
    "bolditalic",
    "oblique",
    "boldoblique",
    "thin",
    "thinitalic",
    "extralight",
    "extralightitalic",
    "light",
    "lightitalic",
    "book",
    "medium",
    "mediumitalic",
    "semibold",
    "semibolditalic",
    "extrabold",
    "extrabolditalic",
    "black",
    "blackitalic",
    "heavy",
    "heavyitalic",
];

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/fonts", get(list))
        .route("/fonts/{file}", get(download))
}

/// The content type for a font file name, `None` for other files.
fn content_type(file: &str) -> Option<&'static str> {
    let (_, ext) = file.rsplit_once('.')?;
    match ext.to_ascii_lowercase().as_str() {
        "ttf" => Some("font/ttf"),
        "otf" => Some("font/otf"),
        "ttc" => Some("font/collection"),
        _ => None,
    }
}

/// A plain font file name: no path separators, not hidden, a font extension.
fn valid_file(file: &str) -> bool {
    !file.is_empty()
        && file.len() <= 255
        && !file.starts_with('.')
        && !file.contains(['/', '\\', '\0', ':'])
        && content_type(file).is_some()
}

/// The family of a font file: the stem without a style suffix.
pub fn family(file: &str) -> String {
    let stem = file.rsplit_once('.').map_or(file, |(s, _)| s);
    match stem.rsplit_once('-') {
        Some((family, style))
            if !family.is_empty() && STYLES.contains(&style.to_ascii_lowercase().as_str()) =>
        {
            family.to_owned()
        }
        _ => stem.to_owned(),
    }
}

/// Percent-encodes a file name for a URL path segment.
fn encode_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

async fn list(State(st): State<AppState>, _me: CurrentUser) -> ApiResult<Json<Vec<api::FontInfo>>> {
    let Some(dir) = st.config.fonts_dir.clone() else {
        return Ok(Json(Vec::new()));
    };
    let mut fonts = Vec::new();
    let mut entries = match tokio::fs::read_dir(&dir).await {
        Ok(entries) => entries,
        Err(e) => {
            tracing::warn!("fonts_dir {}: {e}", dir.display());
            return Ok(Json(Vec::new()));
        }
    };
    while let Some(entry) = entries.next_entry().await? {
        let Ok(file) = entry.file_name().into_string() else {
            continue;
        };
        if !valid_file(&file) || !entry.file_type().await?.is_file() {
            continue;
        }
        fonts.push(api::FontInfo {
            family: family(&file),
            url: format!("/api/v1/fonts/{}", encode_segment(&file)),
            file,
        });
    }
    fonts.sort_by(|a, b| a.file.cmp(&b.file));
    Ok(Json(fonts))
}

async fn download(
    State(st): State<AppState>,
    _me: CurrentUser,
    PathParam(file): PathParam<String>,
) -> ApiResult<Response> {
    if !valid_file(&file) {
        return Err(ApiError::invalid("file: not a font file name"));
    }
    let dir = st
        .config
        .fonts_dir
        .as_ref()
        .ok_or_else(ApiError::not_found)?;
    let path = dir.join(&file);
    let meta = tokio::fs::symlink_metadata(&path).await?;
    if !meta.is_file() {
        return Err(ApiError::not_found());
    }
    let bytes = tokio::fs::read(&path).await?;
    let content_type = content_type(&file).unwrap_or("application/octet-stream");
    Ok((
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(content_type)),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=86400"),
            ),
        ],
        bytes,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::{family, valid_file};

    #[test]
    fn families_and_names() {
        assert_eq!(family("LibertinusSerif-Regular.otf"), "LibertinusSerif");
        assert_eq!(family("Inter-BoldItalic.ttf"), "Inter");
        assert_eq!(family("Noto-Sans.ttf"), "Noto-Sans");
        assert_eq!(family("Plain.ttc"), "Plain");
        assert!(valid_file("A-Regular.otf"));
        assert!(!valid_file("../x.ttf"));
        assert!(!valid_file(".hidden.ttf"));
        assert!(!valid_file("x.txt"));
        assert!(!valid_file("a\\b.ttf"));
    }
}
