//! `GET /api/v1/metrics`: Prometheus text exposition format 0.0.4, written by hand.
//!
//! Access requires an admin browser session or the configured metrics bearer token.
//!
//! Counters live in [`Metrics`] (atomics, updated by the [`track`] middleware); gauges are read
//! from [`crate::rooms::Rooms`], [`crate::events::EventHub`] and the database pool on each
//! scrape.

use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;

use crate::auth::session::{CurrentUser, bearer, same_secret};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

/// Upper bounds (seconds) of the request duration histogram; `+Inf` comes on top.
pub const BUCKETS: [f64; 11] = [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0,
];

const CLASSES: [&str; 4] = ["2xx", "3xx", "4xx", "5xx"];

/// Process-wide counters of HTTP requests.
pub struct Metrics {
    started: Instant,
    start_unix: f64,
    /// Requests per status class (1xx counts as 2xx: WebSocket upgrades).
    requests: [AtomicU64; 4],
    /// Requests per histogram bucket (not cumulative); the last entry is `+Inf`.
    buckets: [AtomicU64; BUCKETS.len() + 1],
    duration_micros: AtomicU64,
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

impl Metrics {
    pub fn new() -> Self {
        Self {
            started: Instant::now(),
            start_unix: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0.0, |d| d.as_secs_f64()),
            requests: Default::default(),
            buckets: Default::default(),
            duration_micros: AtomicU64::new(0),
        }
    }

    /// Counts one finished request.
    pub fn observe(&self, status: u16, seconds: f64) {
        let class = match status {
            300..=399 => 1,
            400..=499 => 2,
            500.. => 3,
            _ => 0,
        };
        self.requests[class].fetch_add(1, Ordering::Relaxed);
        let bucket = BUCKETS
            .iter()
            .position(|b| seconds <= *b)
            .unwrap_or(BUCKETS.len());
        self.buckets[bucket].fetch_add(1, Ordering::Relaxed);
        self.duration_micros
            .fetch_add((seconds * 1e6) as u64, Ordering::Relaxed);
    }
}

/// Middleware: counts every request by status class and duration (time to the response head).
pub async fn track(State(st): State<AppState>, req: Request, next: Next) -> Response {
    let start = Instant::now();
    let res = next.run(req).await;
    st.metrics
        .observe(res.status().as_u16(), start.elapsed().as_secs_f64());
    res
}

pub fn routes() -> Router<AppState> {
    Router::new().route("/metrics", get(metrics))
}

fn authorized(
    current: Option<&CurrentUser>,
    configured: Option<&str>,
    headers: &HeaderMap,
) -> bool {
    current.is_some_and(|c| c.session.is_some() && c.user.is_admin && !c.user.disabled)
        || configured
            .filter(|secret| !secret.is_empty())
            .zip(bearer(headers))
            .is_some_and(|(secret, supplied)| same_secret(secret.as_bytes(), supplied.as_bytes()))
}

async fn metrics(
    State(st): State<AppState>,
    headers: HeaderMap,
    current: Option<axum::Extension<CurrentUser>>,
) -> ApiResult<Response> {
    if !authorized(
        current.as_deref(),
        st.config.metrics_token.as_deref(),
        &headers,
    ) {
        return Err(ApiError::not_found());
    }
    let body = render(&st);
    Ok((
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; version=0.0.4; charset=utf-8"),
        )],
        body,
    )
        .into_response())
}

fn gauge(out: &mut String, name: &str, help: &str, value: impl std::fmt::Display) {
    let _ = writeln!(
        out,
        "# HELP {name} {help}\n# TYPE {name} gauge\n{name} {value}"
    );
}

fn render(st: &AppState) -> String {
    let m = &st.metrics;
    let mut out = String::with_capacity(4096);

    out.push_str(
        "# HELP quire_http_requests_total HTTP requests by status class.\n\
         # TYPE quire_http_requests_total counter\n",
    );
    for (class, n) in CLASSES.iter().zip(&m.requests) {
        let _ = writeln!(
            out,
            "quire_http_requests_total{{class=\"{class}\"}} {}",
            n.load(Ordering::Relaxed)
        );
    }

    out.push_str(
        "# HELP quire_http_request_duration_seconds Time until the response head.\n\
         # TYPE quire_http_request_duration_seconds histogram\n",
    );
    let mut cumulative = 0;
    for (i, n) in m.buckets.iter().enumerate() {
        cumulative += n.load(Ordering::Relaxed);
        let le = BUCKETS.get(i).map_or("+Inf".to_owned(), |b| b.to_string());
        let _ = writeln!(
            out,
            "quire_http_request_duration_seconds_bucket{{le=\"{le}\"}} {cumulative}"
        );
    }
    let sum = m.duration_micros.load(Ordering::Relaxed) as f64 / 1e6;
    let _ = writeln!(out, "quire_http_request_duration_seconds_sum {sum}");
    let _ = writeln!(
        out,
        "quire_http_request_duration_seconds_count {cumulative}"
    );

    gauge(
        &mut out,
        "quire_ws_connections",
        "Open WebSocket connections to rooms.",
        st.rooms.open_sockets(),
    );
    gauge(
        &mut out,
        "quire_projects_loaded",
        "Projects with a loaded room hub.",
        st.rooms.projects_loaded(),
    );
    gauge(
        &mut out,
        "quire_sse_streams",
        "Open Server-Sent Events streams.",
        st.events.streams(),
    );
    gauge(
        &mut out,
        "quire_db_pool_size",
        "Database connections in the pool.",
        st.db.size(),
    );
    gauge(
        &mut out,
        "quire_db_pool_idle",
        "Idle database connections in the pool.",
        st.db.num_idle(),
    );
    if let Some(rss) = resident_bytes() {
        gauge(
            &mut out,
            "quire_process_resident_bytes",
            "Resident memory of the server process.",
            rss,
        );
    }
    gauge(
        &mut out,
        "quire_process_start_time_seconds",
        "Start time of the process (Unix seconds).",
        m.start_unix,
    );
    gauge(
        &mut out,
        "quire_uptime_seconds",
        "Seconds since the process started.",
        m.started.elapsed().as_secs(),
    );
    let _ = writeln!(
        out,
        "# HELP quire_build_info Build information.\n# TYPE quire_build_info gauge\n\
         quire_build_info{{version=\"{}\"}} 1",
        env!("CARGO_PKG_VERSION")
    );
    out
}

/// Resident set size from `/proc/self/statm` (Linux only).
#[cfg(target_os = "linux")]
fn resident_bytes() -> Option<u64> {
    let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
    let pages: u64 = statm.split_whitespace().nth(1)?.parse().ok()?;
    Some(pages * 4096)
}

#[cfg(not(target_os = "linux"))]
fn resident_bytes() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metrics_require_admin_session_or_configured_bearer() {
        let mut headers = HeaderMap::new();
        let secret = Some("scrape-secret");
        assert!(!authorized(None, secret, &headers));
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer scrape-secret"),
        );
        assert!(authorized(None, secret, &headers));
        assert!(!authorized(None, None, &headers));
        assert!(!authorized(None, Some("wrong-secret"), &headers));
        headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer "));
        assert!(!authorized(None, Some(""), &headers));
        let mut current = CurrentUser {
            user: crate::users::UserRow {
                id: uuid::Uuid::nil(),
                email: String::new(),
                name: String::new(),
                color: String::new(),
                locale: "en".into(),
                password_hash: None,
                is_admin: true,
                disabled: false,
                created_at: time::OffsetDateTime::UNIX_EPOCH,
            },
            session: None,
        };
        assert!(!authorized(Some(&current), None, &headers));
        current.session = Some(crate::auth::session::Session {
            id_hash: String::new(),
            csrf: String::new(),
        });
        assert!(authorized(Some(&current), None, &headers));
        current.user.disabled = true;
        assert!(!authorized(Some(&current), None, &headers));
    }

    #[test]
    fn observe_fills_classes_and_buckets() {
        let m = Metrics::new();
        m.observe(200, 0.001);
        m.observe(101, 0.02);
        m.observe(404, 0.3);
        m.observe(503, 60.0);
        let classes: Vec<u64> = m
            .requests
            .iter()
            .map(|n| n.load(Ordering::Relaxed))
            .collect();
        assert_eq!(classes, [2, 0, 1, 1]);
        assert_eq!(m.buckets[0].load(Ordering::Relaxed), 1);
        assert_eq!(m.buckets[2].load(Ordering::Relaxed), 1);
        assert_eq!(m.buckets[6].load(Ordering::Relaxed), 1);
        assert_eq!(m.buckets[BUCKETS.len()].load(Ordering::Relaxed), 1);
    }
}
