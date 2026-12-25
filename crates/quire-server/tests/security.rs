//! Regressions of the security review (`docs/security-review.md`): live connections follow role
//! changes and disabled accounts, rooms for missing files, WebSocket message size, event stream
//! limit and password-change attempts.

mod common;

use std::time::Duration;

use common::{Server, Ws, WsAuth};
use reqwest::StatusCode;
use serde_json::json;

/// A project of Anna with `main.typ`, and Bert as a member with `role` (token client).
async fn project_with_member(s: &Server, role: &str) -> (common::Client, String, String, String) {
    let a = s.user("a@example.org", "Anna", true).await;
    let pid = a.project("Doc").await["id"].as_str().unwrap().to_owned();
    let b = s.user("b@example.org", "Bert", false).await;
    a.add_member(&pid, "b@example.org", role).await;
    let b_id = b.id().await;
    let b_token = b.token().await;
    (a, pid, b_id, b_token)
}

async fn closed(ws: &mut Ws) -> bool {
    ws.pump(Duration::from_secs(3)).await;
    ws.closed
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn role_change_closes_live_sockets() {
    let Some(s) = common::start().await else {
        return;
    };
    let (a, pid, b_id, b_token) = project_with_member(&s, "edit").await;
    let url = s.ws_url(&pid, "file:main.typ");
    let mut wb = Ws::connect(&url, WsAuth::Token(&b_token)).await.unwrap();
    assert!(wb.wait(|w| w.text() == "= Doc\n\n").await);

    let res = a
        .put(
            &format!("/projects/{pid}/members/{b_id}"),
            json!({ "role": "read" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert!(
        closed(&mut wb).await,
        "the edit socket must not outlive the role"
    );

    // Reconnected as a reader, writes are dropped.
    let mut wb = Ws::connect(&url, WsAuth::Token(&b_token)).await.unwrap();
    assert!(wb.wait(|w| w.text() == "= Doc\n\n").await);
    wb.insert(0, "NEIN").await;
    wb.pump(Duration::from_millis(700)).await;
    assert_eq!(s.file(&pid, "main.typ").as_deref(), Some("= Doc\n\n"));
    s.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disabling_an_account_ends_its_sockets_and_streams() {
    let Some(s) = common::start().await else {
        return;
    };
    let (a, pid, b_id, b_token) = project_with_member(&s, "edit").await;
    let mut wb = Ws::connect(&s.ws_url(&pid, "file:main.typ"), WsAuth::Token(&b_token))
        .await
        .unwrap();
    assert!(wb.wait(|w| w.text() == "= Doc\n\n").await);
    let mut events = reqwest::Client::new()
        .get(s.url(&format!("/api/v1/events?project={pid}")))
        .bearer_auth(&b_token)
        .send()
        .await
        .unwrap();
    assert_eq!(events.status(), StatusCode::OK);

    let res = a
        .patch(&format!("/admin/users/{b_id}"), json!({ "disabled": true }))
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert!(
        closed(&mut wb).await,
        "the socket of a disabled account stays open"
    );
    let ended = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(_chunk) = events.chunk().await.unwrap() {}
    })
    .await;
    assert!(
        ended.is_ok(),
        "the event stream of a disabled account stays open"
    );
    s.stop().await;
}

#[tokio::test]
async fn only_editors_open_rooms_for_missing_files() {
    let Some(s) = common::start().await else {
        return;
    };
    let (a, pid, _b_id, b_token) = project_with_member(&s, "review").await;
    let missing = s.ws_url(&pid, "file:neu.typ");
    assert_eq!(
        Ws::connect(&missing, WsAuth::Token(&b_token)).await.err(),
        Some(404)
    );
    assert!(
        Ws::connect(&s.ws_url(&pid, "file:main.typ"), WsAuth::Token(&b_token))
            .await
            .is_ok()
    );
    let a_token = a.token().await;
    assert!(Ws::connect(&missing, WsAuth::Token(&a_token)).await.is_ok());
    s.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oversized_websocket_messages_close_the_connection() {
    let Some(s) = common::start().await else {
        return;
    };
    let (_a, pid, _b_id, b_token) = project_with_member(&s, "edit").await;
    let mut wb = Ws::connect(&s.ws_url(&pid, "file:main.typ"), WsAuth::Token(&b_token))
        .await
        .unwrap();
    assert!(wb.wait(|w| w.text() == "= Doc\n\n").await);
    // A valid update, only too large.
    let big = "a".repeat(quire_server::rooms::MAX_MESSAGE_BYTES + 1);
    wb.insert(0, &big).await;
    assert!(closed(&mut wb).await);
    assert_eq!(s.file(&pid, "main.typ").as_deref(), Some("= Doc\n\n"));
    s.stop().await;
}

#[tokio::test]
async fn event_streams_per_user_are_limited() {
    let Some(s) = common::start().await else {
        return;
    };
    let a = s.user("a@example.org", "Anna", false).await;
    let token = a.token().await;
    let http = reqwest::Client::new();
    let open = || http.get(s.url("/api/v1/events")).bearer_auth(&token).send();
    let mut streams = Vec::new();
    for _ in 0..quire_server::events::MAX_STREAMS_PER_USER {
        let res = open().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        streams.push(res);
    }
    assert_eq!(
        open().await.unwrap().status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    drop(streams.pop());
    let mut ok = false;
    for _ in 0..50 {
        if open().await.unwrap().status() == StatusCode::OK {
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ok, "a closed stream frees its slot");
    s.stop().await;
}

#[tokio::test]
async fn password_change_attempts_are_limited() {
    let Some(s) = common::start().await else {
        return;
    };
    let a = s.user("a@example.org", "Anna", false).await;
    for _ in 0..quire_server::auth::limits::MAX_PER_EMAIL {
        let res = a
            .post(
                "/auth/password",
                json!({ "current": "wrong password", "new": "a new long password" }),
            )
            .await;
        assert_eq!(res.status, StatusCode::UNAUTHORIZED, "{}", res.body);
    }
    let res = a
        .post(
            "/auth/password",
            json!({ "current": common::PASSWORD, "new": "a new long password" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::TOO_MANY_REQUESTS, "{}", res.body);
    assert_eq!(res.code(), "rate_limited");
    s.stop().await;
}
