//! The Typst package cache, against a fake upstream.

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::Router;
use axum::extract::{Path, State};
use axum::http::StatusCode as AxumStatus;
use axum::routing::get;
use reqwest::StatusCode;

const TARBALL: &[u8] = b"\x1f\x8b fake tarball bytes";

/// Serves `/preview/demo-1.2.3.tar.gz` and counts every request.
async fn fake_upstream() -> (String, Arc<AtomicUsize>) {
    let hits = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/preview/{file}",
            get(
                |State(hits): State<Arc<AtomicUsize>>, Path(file): Path<String>| async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    if file == "demo-1.2.3.tar.gz" {
                        Ok(TARBALL.to_vec())
                    } else {
                        Err(AxumStatus::NOT_FOUND)
                    }
                },
            ),
        )
        .with_state(hits.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}"), hits)
}

#[tokio::test]
async fn fetches_once_and_caches() {
    let (upstream, hits) = fake_upstream().await;
    let Some(server) = common::start_with(|c| c.package_upstream = format!("{upstream}/")).await
    else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;

    let (status, headers, body) = alice.get_bytes("/packages/preview/demo/1.2.3").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, TARBALL);
    assert_eq!(headers["content-type"], "application/gzip");
    assert_eq!(
        headers["cache-control"],
        "public, max-age=31536000, immutable"
    );
    assert!(
        server
            .data
            .path()
            .join("packages/preview/demo-1.2.3.tar.gz")
            .is_file()
    );

    let (status, _, body) = alice.get_bytes("/packages/preview/demo/1.2.3").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, TARBALL);
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // Upstream 404 → 404, and the miss is remembered.
    let res = alice.get("/packages/preview/missing/0.1.0").await;
    assert_eq!(res.status, StatusCode::NOT_FOUND, "{}", res.body);
    assert_eq!(res.code(), "not_found");
    let res = alice.get("/packages/preview/missing/0.1.0").await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    // Invalid names and versions.
    for path in [
        "/packages/preview/Demo/1.2.3",
        "/packages/preview/de_mo/1.2.3",
        "/packages/preview/demo/1.2",
        "/packages/preview/demo/1.2.3.4",
        "/packages/preview/demo/1.2.12345",
        "/packages/preview/..%2F..%2Fx/1.2.3",
    ] {
        let res = alice.get(path).await;
        assert_eq!(res.status, StatusCode::BAD_REQUEST, "{path}: {}", res.body);
        assert_eq!(res.code(), "invalid", "{path}");
    }
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    // Anonymous callers.
    let res = server.client().get("/packages/preview/demo/1.2.3").await;
    assert_eq!(res.status, StatusCode::UNAUTHORIZED);
    server.stop().await;
}

#[tokio::test]
async fn concurrent_requests_fetch_once() {
    let (upstream, hits) = fake_upstream().await;
    let Some(server) = common::start_with(|c| c.package_upstream = upstream).await else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;
    let requests = (0..8).map(|_| {
        let c = alice.clone();
        async move { c.get_bytes("/packages/preview/demo/1.2.3").await }
    });
    for (status, _, body) in futures_util::future::join_all(requests).await {
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, TARBALL);
    }
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    server.stop().await;
}
