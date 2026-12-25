//! Router assembly: `/api/v1` (each module's routes), `/healthz` and the web app.

use axum::extract::{DefaultBodyLimit, FromRequest, FromRequestParts, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{any, get};
use axum::{Router, middleware};
use tower::Layer;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::TraceLayer;

use crate::error::ApiError;
use crate::state::AppState;

/// Max JSON body.
pub const BODY_LIMIT: usize = 1 << 20;

// `wasm-unsafe-eval`: the browser compiler (crates/quire-wasm) is WebAssembly; it allows
// compiling Wasm only, not `eval` of JavaScript.
const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
                   img-src 'self' blob: data:; font-src 'self' data: blob:; worker-src 'self' blob:; \
                   style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; \
                   frame-ancestors 'none'";

/// `Strict-Transport-Security` when `public_url` is https (one year, this host only).
const HSTS: &str = "max-age=31536000";

/// `axum::Json` with errors in the API format.
#[derive(FromRequest)]
#[from_request(via(axum::Json), rejection(ApiError))]
pub struct JsonBody<T>(pub T);

/// `axum::extract::Path` with errors in the API format.
#[derive(FromRequestParts)]
#[from_request(via(axum::extract::Path), rejection(ApiError))]
pub struct PathParam<T>(pub T);

pub fn router(state: AppState) -> Router {
    let origins = state
        .config
        .cors_origins
        .iter()
        .filter_map(|origin| origin.parse::<HeaderValue>().ok())
        .filter(|origin| origin != "*");
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            axum::http::HeaderName::from_static(crate::auth::session::CSRF_HEADER),
        ]);
    let api = Router::new()
        .merge(crate::auth::routes())
        .merge(crate::users::routes())
        .merge(crate::projects::routes())
        .merge(crate::invites::routes())
        .merge(crate::admin::routes())
        // wave 2, server-rooms
        .merge(crate::files::routes())
        .merge(crate::rooms::routes())
        .merge(crate::history::routes())
        .merge(crate::zip::routes())
        .merge(crate::packages::routes())
        .merge(crate::fonts::routes())
        // wave 2, chat-notify
        .merge(crate::review_index::routes())
        .merge(crate::chat::routes())
        .merge(crate::notify::routes())
        .merge(crate::events::routes())
        // wave 3
        .merge(crate::metrics::routes())
        .fallback(api_not_found)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::session::resolve,
        ))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(cors);

    let web = web_router(&state.config.web_dir);

    let mut router = Router::new()
        .route("/healthz", get(healthz))
        .nest("/api/v1", api)
        .route("/api", any(api_not_found))
        .route("/api/{*rest}", any(api_not_found))
        .fallback_service(web);
    if state.config.secure_cookies() {
        // Served over HTTPS (public_url): browsers keep using HTTPS for this host.
        router = router.layer(SetResponseHeaderLayer::overriding(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static(HSTS),
        ));
    }
    router
        .layer(SetResponseHeaderLayer::overriding(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(CSP),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::REFERRER_POLICY,
            HeaderValue::from_static("same-origin"),
        ))
        .layer(
            TraceLayer::new_for_http().make_span_with(|request: &axum::http::Request<_>| {
                // WebSocket authentication can carry an access token in the query.
                tracing::debug_span!(
                    "request",
                    method = %request.method(),
                    uri = %request.uri().path(),
                    version = ?request.version(),
                )
            }),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::metrics::track,
        ))
        .with_state(state)
}

fn web_router(web_dir: &std::path::Path) -> Router {
    let index = ServeFile::new(web_dir.join("index.html"))
        .precompressed_br()
        .precompressed_gzip();
    let fallback = SetResponseHeaderLayer::overriding(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache"),
    )
    .layer(index);
    let files = ServeDir::new(web_dir)
        .precompressed_br()
        .precompressed_gzip()
        .fallback(fallback);
    Router::new()
        .fallback_service(files)
        .layer(middleware::from_fn(web_cache_headers))
}

async fn web_cache_headers(
    request: axum::extract::Request,
    next: middleware::Next,
) -> axum::response::Response {
    let asset = request.uri().path().starts_with("/assets/");
    let mut response = next.run(request).await;
    let policy = if asset && response.status().is_success() {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    response
        .headers_mut()
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static(policy));
    response
        .headers_mut()
        .append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    response
}

#[cfg(test)]
mod web_tests {
    use super::*;
    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn web_encoding_and_cache_policy() {
        let dir = tempfile::tempdir().unwrap();
        let assets = dir.path().join("assets");
        std::fs::create_dir(&assets).unwrap();
        std::fs::write(dir.path().join("index.html"), "index").unwrap();
        std::fs::write(assets.join("compiler-abc.wasm"), "raw").unwrap();
        std::fs::write(assets.join("compiler-abc.wasm.br"), "br").unwrap();
        std::fs::write(assets.join("compiler-abc.wasm.gz"), "gz").unwrap();
        let web = web_router(dir.path());
        for (path, accept, body, encoding) in [
            ("/assets/compiler-abc.wasm", "gzip, br", "br", Some("br")),
            ("/assets/compiler-abc.wasm", "gzip", "gz", Some("gzip")),
            ("/assets/compiler-abc.wasm", "identity", "raw", None),
            ("/index.html", "br", "index", None),
            ("/project/demo", "br", "index", None),
            ("/assets/missing.js", "br", "index", None),
        ] {
            let request = Request::get(path)
                .header(header::ACCEPT_ENCODING, accept)
                .body(Body::empty())
                .unwrap();
            let response = web.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let headers = response.headers();
            assert_eq!(
                headers
                    .get(header::CONTENT_ENCODING)
                    .map(|h| h.to_str().unwrap()),
                encoding
            );
            if body == "index" {
                assert_eq!(headers[header::CACHE_CONTROL], "no-cache");
            } else {
                assert_eq!(
                    headers[header::CACHE_CONTROL],
                    "public, max-age=31536000, immutable"
                );
                assert_eq!(headers[header::CONTENT_TYPE], "application/wasm");
            }
            assert_eq!(to_bytes(response.into_body(), 16).await.unwrap(), body);
        }
    }
}

async fn api_not_found() -> ApiError {
    ApiError::not_found()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    use super::*;
    use crate::{
        config::Config, events::EventHub, metrics::Metrics, rooms::Rooms, storage::DiskBlobStore,
    };

    fn test_app(db: sqlx::PgPool, config: Config) -> Router {
        let config = Arc::new(config);
        let blobs = Arc::new(DiskBlobStore::new(&config.data_dir));
        router(AppState {
            db,
            rooms: Arc::new(Rooms::new(config.clone(), blobs.clone(), None)),
            config,
            blobs,
            events: Arc::new(EventHub::new()),
            metrics: Arc::new(Metrics::new()),
        })
    }

    #[tokio::test]
    async fn desktop_api_cors_preflight() {
        let config = Config::default();
        let db = sqlx::PgPool::connect_lazy(&config.database_url).unwrap();
        let app = test_app(db, config);
        for origin in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://foreign.example",
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::OPTIONS)
                        .uri("/api/v1/auth/me")
                        .header(header::ORIGIN, origin)
                        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "PATCH")
                        .header(
                            header::ACCESS_CONTROL_REQUEST_HEADERS,
                            "authorization,content-type",
                        )
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let headers = response.headers();
            if origin == "https://foreign.example" {
                assert!(!headers.contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
                continue;
            }
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], origin);
            assert!(!headers.contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS));
            assert!(
                headers[header::ACCESS_CONTROL_ALLOW_METHODS]
                    .to_str()
                    .unwrap()
                    .contains("PATCH")
            );
            assert!(
                headers[header::ACCESS_CONTROL_ALLOW_HEADERS]
                    .to_str()
                    .unwrap()
                    .contains("authorization")
            );
        }
    }

    #[tokio::test]
    async fn hsts_only_for_https_public_url() {
        for (public_url, hsts) in [
            ("https://box.example", Some(HSTS)),
            ("http://127.0.0.1:39500", None),
        ] {
            let web = tempfile::tempdir().unwrap();
            let config = Config {
                public_url: public_url.into(),
                web_dir: web.path().into(),
                ..Config::default()
            };
            let db = sqlx::PgPool::connect_lazy(&config.database_url).unwrap();
            let response = test_app(db, config)
                .oneshot(Request::get("/missing").body(Body::empty()).unwrap())
                .await
                .unwrap();
            let headers = response.headers();
            assert_eq!(
                headers
                    .get(header::STRICT_TRANSPORT_SECURITY)
                    .map(|v| v.to_str().unwrap()),
                hsts,
                "{public_url}"
            );
            assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
            assert!(headers.contains_key(header::CONTENT_SECURITY_POLICY));
        }
    }

    #[sqlx::test(migrations = "./migrations")]
    #[ignore = "requires PostgreSQL and a listening socket"]
    async fn desktop_origin_upgrades_token_authenticated_room(db: sqlx::PgPool) {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;

        let data = tempfile::tempdir().unwrap();
        let config = Config {
            data_dir: data.path().into(),
            ..Config::default()
        };
        let mut conn = db.acquire().await.unwrap();
        let user = crate::users::insert(&mut conn, "editor@example.org", "Editor", "", false)
            .await
            .unwrap();
        let token = "qt_desktop_test";
        sqlx::query(
            "INSERT INTO access_tokens (id, user_id, name, token_hash) VALUES ($1, $2, $3, $4)",
        )
        .bind(uuid::Uuid::new_v4())
        .bind(user.id)
        .bind("Desktop")
        .bind(crate::auth::hash_token(token))
        .execute(&mut *conn)
        .await
        .unwrap();
        drop(conn);

        let app = test_app(db, config);
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/projects")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"name":"Desktop project"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), BODY_LIMIT)
            .await
            .unwrap();
        let project: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let id = project["id"].as_str().unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        for origin in Config::default().cors_origins {
            let mut request =
                format!("ws://{addr}/api/v1/projects/{id}/ws/project?access_token={token}")
                    .into_client_request()
                    .unwrap();
            request
                .headers_mut()
                .insert(header::ORIGIN, origin.parse().unwrap());
            let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
            socket.close(None).await.unwrap();
        }
        task.abort();
    }
}

async fn healthz(State(st): State<AppState>) -> impl IntoResponse {
    match sqlx::query("SELECT 1").execute(&st.db).await {
        Ok(_) => (StatusCode::OK, "ok"),
        Err(e) => {
            tracing::warn!("health check: {e}");
            (StatusCode::SERVICE_UNAVAILABLE, "database unavailable")
        }
    }
}
