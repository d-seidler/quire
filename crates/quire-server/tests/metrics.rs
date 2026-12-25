//! `GET /api/v1/metrics`: access rule (admin browser session or the configured `metrics_token`),
//! request counters and the WebSocket gauge.

mod common;

use std::time::Duration;

use common::{Server, Ws, WsAuth};
use reqwest::StatusCode;

const SECRET: &str = "scrape-secret";

/// A server with `metrics_token` set, so the tests can scrape.
async fn start() -> Option<Server> {
    common::start_with(|c| c.metrics_token = Some(SECRET.into())).await
}

/// The value of one sample line (`name{labels} value`) of an exposition.
fn sample(text: &str, name: &str) -> Option<f64> {
    text.lines()
        .find_map(|l| l.strip_prefix(name)?.strip_prefix(' ')?.trim().parse().ok())
}

/// `GET /api/v1/metrics` without session, optionally with a bearer token and `X-Forwarded-For`.
async fn scrape(s: &Server, bearer: Option<&str>, forwarded: bool) -> (StatusCode, String) {
    let mut req = reqwest::Client::new().get(s.url("/api/v1/metrics"));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    if forwarded {
        req = req.header("X-Forwarded-For", "203.0.113.7");
    }
    let res = req.send().await.unwrap();
    let status = res.status();
    (status, res.text().await.unwrap())
}

async fn metrics_text(s: &Server) -> String {
    let (status, text) = scrape(s, Some(SECRET), false).await;
    assert_eq!(status, StatusCode::OK, "{text}");
    text
}

#[tokio::test]
async fn metrics_token_or_admin_session_only() {
    let Some(s) = start().await else {
        return;
    };
    // Loopback is no longer trusted: without credentials the route does not exist.
    let (status, text) = scrape(&s, None, false).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{text}");

    let (status, text) = scrape(&s, Some(SECRET), true).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        text.contains("# TYPE quire_http_requests_total counter"),
        "{text}"
    );
    assert!(text.contains("quire_build_info{version="), "{text}");
    assert!(sample(&text, "quire_db_pool_size").is_some(), "{text}");
    let (status, _) = scrape(&s, Some("wrong"), false).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Personal access tokens do not count, not even an admin's.
    let user = s.user("u@example.org", "User", false).await.token().await;
    let (status, _) = scrape(&s, Some(&user), true).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let admin = s.user("a@example.org", "Admin", true).await;
    let (status, _) = scrape(&s, Some(&admin.token().await), true).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // An admin's browser session does.
    assert_eq!(admin.get("/metrics").await.status, StatusCode::OK);
    let user = s.user("v@example.org", "User", false).await;
    assert_eq!(user.get("/metrics").await.status, StatusCode::NOT_FOUND);
    s.stop().await;
}

#[tokio::test]
async fn counters_move_after_requests() {
    let Some(s) = start().await else {
        return;
    };
    let before = metrics_text(&s).await;
    let c = s.client();
    for _ in 0..3 {
        assert_eq!(c.get("/nope").await.status, StatusCode::NOT_FOUND);
    }
    let ok = reqwest::get(s.url("/healthz")).await.unwrap();
    assert_eq!(ok.status(), StatusCode::OK);
    let after = metrics_text(&s).await;

    let count = |t: &str, class: &str| {
        sample(
            t,
            &format!("quire_http_requests_total{{class=\"{class}\"}}"),
        )
        .unwrap()
    };
    assert_eq!(count(&after, "4xx") - count(&before, "4xx"), 3.0);
    // healthz and the first scrape (counted when it finished).
    assert_eq!(count(&after, "2xx") - count(&before, "2xx"), 2.0);
    let total = |t: &str| sample(t, "quire_http_request_duration_seconds_count").unwrap();
    assert_eq!(total(&after) - total(&before), 5.0);
    let inf = sample(
        &after,
        "quire_http_request_duration_seconds_bucket{le=\"+Inf\"}",
    );
    assert_eq!(inf, Some(total(&after)));
    s.stop().await;
}

/// Polls the gauge until it equals `want` (max 5 s).
async fn wait_gauge(s: &Server, name: &str, want: f64) -> bool {
    for _ in 0..250 {
        if sample(&metrics_text(s).await, name) == Some(want) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ws_gauge_goes_up_and_down() {
    let Some(s) = start().await else {
        return;
    };
    let a = s.user("a@example.org", "Anna", false).await;
    let pid = a.project("Doc").await["id"].as_str().unwrap().to_owned();
    let token = a.token().await;
    assert!(wait_gauge(&s, "quire_ws_connections", 0.0).await);

    let url = s.ws_url(&pid, "file:main.typ");
    let mut w1 = Ws::connect(&url, WsAuth::Token(&token)).await.unwrap();
    let mut w2 = Ws::connect(&s.ws_url(&pid, "project"), WsAuth::Token(&token))
        .await
        .unwrap();
    assert!(w1.wait(|w| w.text() == "= Doc\n\n").await);
    w2.pump(Duration::from_millis(50)).await;
    assert!(wait_gauge(&s, "quire_ws_connections", 2.0).await);
    assert!(wait_gauge(&s, "quire_projects_loaded", 1.0).await);

    drop(w1);
    assert!(wait_gauge(&s, "quire_ws_connections", 1.0).await);
    drop(w2);
    assert!(wait_gauge(&s, "quire_ws_connections", 0.0).await);
    s.stop().await;
}
