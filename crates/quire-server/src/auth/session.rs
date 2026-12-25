//! Session cookies, bearer tokens, CSRF and the auth extractors.
//!
//! [`resolve`] runs for every `/api/v1` request: it looks up the cookie or bearer token, stores a
//! [`CurrentUser`] in the request extensions and renews sessions older than a day. The
//! extractors then decide: [`CurrentUser`] (session or token, CSRF for cookie writes),
//! [`SessionUser`] (browser session only) and [`AdminUser`].

use axum::extract::{FromRequestParts, MatchedPath, Query, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use cookie::{Cookie, SameSite};
use sqlx::PgPool;
use uuid::Uuid;

use super::{hash_token, random_token};
use crate::config::Config;
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::state::AppState;
use crate::users::UserRow;

pub const COOKIE: &str = "quire_session";
const SECURE_COOKIE: &str = "__Host-quire_session";
pub const CSRF_HEADER: &str = "x-quire-csrf";
pub const TOKEN_PREFIX: &str = "qt_";
const SESSION_DAYS: i64 = 30;

#[derive(Debug, Clone)]
pub struct Session {
    pub id_hash: String,
    pub csrf: String,
}

/// The authenticated caller. `session` is `None` for bearer-token clients.
#[derive(Debug, Clone)]
pub struct CurrentUser {
    pub user: UserRow,
    pub session: Option<Session>,
}

/// Compares two secrets in time that depends only on their lengths (not on where they differ).
pub fn same_secret(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// A caller signed in with a browser session (not a token).
pub struct SessionUser(pub CurrentUser);

/// A caller with `is_admin`.
pub struct AdminUser(pub CurrentUser);

impl FromRequestParts<AppState> for CurrentUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &AppState) -> Result<Self, Self::Rejection> {
        let Some(current) = parts.extensions.get::<CurrentUser>().cloned() else {
            return Err(ApiError::new(ErrorCode::Unauthenticated, "not signed in"));
        };
        if current.user.disabled {
            return Err(ApiError::new(ErrorCode::Disabled, "account disabled"));
        }
        if let Some(session) = &current.session {
            let safe = matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS);
            let header = parts.headers.get(CSRF_HEADER).map(|v| v.as_bytes());
            if !safe && !header.is_some_and(|h| same_secret(h, session.csrf.as_bytes())) {
                return Err(ApiError::new(
                    ErrorCode::Csrf,
                    "missing or wrong X-Quire-CSRF header",
                ));
            }
        }
        Ok(current)
    }
}

impl FromRequestParts<AppState> for SessionUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let current = CurrentUser::from_request_parts(parts, state).await?;
        if current.session.is_none() {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "needs a browser session",
            ));
        }
        Ok(Self(current))
    }
}

impl FromRequestParts<AppState> for AdminUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let current = CurrentUser::from_request_parts(parts, state).await?;
        if !current.user.is_admin {
            return Err(ApiError::new(ErrorCode::Forbidden, "admins only"));
        }
        Ok(Self(current))
    }
}

/// Creates a session; returns the cookie value and the CSRF token.
pub async fn create(
    db: &PgPool,
    user: Uuid,
    user_agent: Option<&str>,
) -> ApiResult<(String, String)> {
    let value = random_token();
    let csrf = random_token();
    sqlx::query(
        "INSERT INTO sessions (id_hash, user_id, csrf, user_agent, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))",
    )
    .bind(hash_token(&value))
    .bind(user)
    .bind(&csrf)
    .bind(user_agent.map(|s| s.chars().take(300).collect::<String>()))
    .bind(SESSION_DAYS as i32)
    .execute(db)
    .await?;
    Ok((value, csrf))
}

fn cookie_name(config: &Config) -> &'static str {
    if config.secure_cookies() {
        SECURE_COOKIE
    } else {
        COOKIE
    }
}

/// `Set-Cookie` value for a session.
pub fn cookie(config: &Config, value: &str) -> HeaderValue {
    let c = Cookie::build((cookie_name(config), value.to_owned()))
        .http_only(true)
        .same_site(SameSite::Lax)
        .path("/")
        .secure(config.secure_cookies())
        .max_age(time::Duration::days(SESSION_DAYS))
        .build();
    HeaderValue::from_str(&c.to_string()).expect("cookie is ASCII")
}

/// `Set-Cookie` value that removes the session cookie.
pub fn clear_cookie(config: &Config) -> HeaderValue {
    let c = Cookie::build((cookie_name(config), ""))
        .http_only(true)
        .same_site(SameSite::Lax)
        .path("/")
        .secure(config.secure_cookies())
        .max_age(time::Duration::ZERO)
        .build();
    HeaderValue::from_str(&c.to_string()).expect("cookie is ASCII")
}

fn cookie_value(config: &Config, headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(Cookie::split_parse)
        .filter_map(Result::ok)
        .find(|c| c.name() == cookie_name(config))
        .map(|c| c.value().to_owned())
        .filter(|v| !v.is_empty())
}

pub(crate) fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| token.trim())
}

#[derive(serde::Deserialize)]
struct WsQuery {
    access_token: Option<String>,
}

#[derive(sqlx::FromRow)]
struct SessionRow {
    #[sqlx(flatten)]
    user: UserRow,
    csrf: String,
    stale: bool,
}

/// Looks up the caller. Returns the cookie value to send again when the session was renewed.
async fn lookup_session(
    db: &PgPool,
    config: &Config,
    headers: &HeaderMap,
) -> ApiResult<Option<(CurrentUser, Option<String>)>> {
    let Some(value) = cookie_value(config, headers) else {
        return Ok(None);
    };
    let id_hash = hash_token(&value);
    let row: Option<SessionRow> = sqlx::query_as(
        "SELECT u.*, s.csrf, s.last_seen < now() - interval '1 day' AS stale
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id_hash = $1 AND s.expires_at > now()",
    )
    .bind(&id_hash)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let renew = if row.stale {
        sqlx::query(
            "UPDATE sessions SET last_seen = now(), expires_at = now() + make_interval(days => $2)
             WHERE id_hash = $1",
        )
        .bind(&id_hash)
        .bind(SESSION_DAYS as i32)
        .execute(db)
        .await?;
        Some(value)
    } else {
        None
    };
    let current = CurrentUser {
        user: row.user,
        session: Some(Session {
            id_hash,
            csrf: row.csrf,
        }),
    };
    Ok(Some((current, renew)))
}

async fn lookup_token(db: &PgPool, token: &str) -> ApiResult<Option<UserRow>> {
    if !token.starts_with(TOKEN_PREFIX) {
        return Ok(None);
    }
    let hash = hash_token(token);
    // Drop an expired token on use. The update only sees unexpired tokens.
    let user = sqlx::query_as(
        "WITH expired AS (
             DELETE FROM access_tokens WHERE token_hash = $1 AND expires_at <= now()
         )
         UPDATE access_tokens t SET last_used = now() FROM users u
         WHERE t.token_hash = $1 AND t.expires_at > now() AND u.id = t.user_id
         RETURNING u.*",
    )
    .bind(hash)
    .fetch_optional(db)
    .await?;
    Ok(user)
}

/// Middleware: resolves the caller (see module docs).
pub async fn resolve(State(state): State<AppState>, mut req: Request, next: Next) -> Response {
    let metrics = req.uri().path() == "/metrics";
    let ws_token = req
        .extensions()
        .get::<MatchedPath>()
        .filter(|path| path.as_str().ends_with("/projects/{id}/ws/{room}"))
        .and_then(|_| Query::<WsQuery>::try_from_uri(req.uri()).ok())
        .and_then(|query| query.0.access_token.filter(|token| !token.is_empty()));
    let token = ws_token.as_deref().or_else(|| {
        (!metrics)
            .then(|| bearer(req.headers()))
            .flatten()
            .filter(|token| token.starts_with(TOKEN_PREFIX))
    });
    let lookup = if let Some(token) = token {
        match lookup_token(&state.db, token).await {
            Ok(Some(user)) => {
                if req.uri().path().starts_with("/admin/") {
                    return ApiError::new(
                        ErrorCode::Forbidden,
                        "admin routes need a browser session",
                    )
                    .into_response();
                }
                if ws_token.is_some() {
                    // The WebSocket handler uses CurrentUser when the credential query is absent.
                    *req.uri_mut() = req.uri().path().parse().expect("valid request path");
                }
                Ok(Some((
                    CurrentUser {
                        user,
                        session: None,
                    },
                    None,
                )))
            }
            Ok(None) => {
                return (
                    StatusCode::UNAUTHORIZED,
                    axum::Json(serde_json::json!({
                        "error": { "code": "unauthorized", "message": "bad access token" }
                    })),
                )
                    .into_response();
            }
            Err(error) => Err(error),
        }
    } else {
        lookup_session(&state.db, &state.config, req.headers()).await
    };
    let renew = match lookup {
        Ok(Some((current, renew))) => {
            req.extensions_mut().insert(current);
            renew
        }
        Ok(None) => None,
        Err(e) => return e.into_response(),
    };
    let mut res = next.run(req).await;
    if let Some(value) = renew {
        let sets_cookie = res.headers().get_all(header::SET_COOKIE).iter().any(|v| {
            v.to_str().is_ok_and(|v| {
                v.split_once('=')
                    .is_some_and(|(name, _)| name == cookie_name(&state.config))
            })
        });
        if !sets_cookie {
            res.headers_mut()
                .append(header::SET_COOKIE, cookie(&state.config, &value));
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::body::{Body, to_bytes};
    use tower::ServiceExt;

    use super::*;

    #[test]
    fn session_cookie_uses_only_the_configured_name() {
        let http = Config::default();
        let https = Config {
            public_url: "https://quire.example".into(),
            ..Config::default()
        };
        for (config, name) in [(&http, COOKIE), (&https, SECURE_COOKIE)] {
            for value in [cookie(config, "value"), clear_cookie(config)] {
                let cookie = Cookie::parse(value.to_str().unwrap()).unwrap();
                assert_eq!(cookie.name(), name);
                assert_eq!(cookie.path(), Some("/"));
                assert_eq!(cookie.secure().unwrap_or(false), config.secure_cookies());
                assert_eq!(cookie.domain(), None);
            }
        }
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("quire_session=plain"),
        );
        assert_eq!(cookie_value(&http, &headers).as_deref(), Some("plain"));
        assert_eq!(cookie_value(&https, &headers), None);
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("__Host-quire_session=secure"),
        );
        assert_eq!(cookie_value(&https, &headers).as_deref(), Some("secure"));
        assert_eq!(cookie_value(&http, &headers), None);
    }

    #[tokio::test]
    async fn nested_router_resolves_websocket_and_metrics_credentials() {
        let config = Arc::new(Config {
            metrics_token: Some("qt_metrics".into()),
            ..Config::default()
        });
        let blobs = Arc::new(crate::storage::DiskBlobStore::new(&config.data_dir));
        let router = crate::app::router(AppState {
            db: PgPool::connect_lazy(&config.database_url).unwrap(),
            rooms: Arc::new(crate::rooms::Rooms::new(
                config.clone(),
                blobs.clone(),
                None,
            )),
            events: Arc::new(crate::events::EventHub::new()),
            metrics: Arc::new(crate::metrics::Metrics::new()),
            config,
            blobs,
        });
        let websocket = Request::builder()
            .uri("/api/v1/projects/00000000-0000-0000-0000-000000000000/ws/project?access_token=invalid")
            .body(Body::empty())
            .unwrap();
        let response = router.clone().oneshot(websocket).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let body = to_bytes(response.into_body(), 1024).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"]["code"], "unauthorized");

        let metrics = Request::builder()
            .uri("/api/v1/metrics")
            .header(header::AUTHORIZATION, "Bearer qt_metrics")
            .body(Body::empty())
            .unwrap();
        let response = router.oneshot(metrics).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[test]
    fn secrets_compare_by_value() {
        assert!(same_secret(b"abc", b"abc"));
        assert!(!same_secret(b"abc", b"abd"));
        assert!(!same_secret(b"abc", b"ab"));
        assert!(!same_secret(b"", b"a"));
        assert!(same_secret(b"", b""));
    }
}
