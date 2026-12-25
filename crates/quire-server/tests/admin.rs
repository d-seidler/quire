//! Admin user management, account invites, health and the web app.

mod common;

use reqwest::StatusCode;
use serde_json::json;

#[tokio::test]
async fn admin_list_disable_cannot_demote_self() {
    let Some(s) = common::start().await else {
        return;
    };
    let admin = s.user("admin@example.org", "Admin", true).await;
    let a = s.user("a@example.org", "A", false).await;
    a.project("P").await;
    let admin_id = admin.me().await["user"]["id"].as_str().unwrap().to_owned();
    let a_id = a.me().await["user"]["id"].as_str().unwrap().to_owned();

    assert_eq!(a.get("/admin/users").await.code(), "forbidden");
    let list = admin.get("/admin/users").await;
    assert_eq!(list.status, StatusCode::OK, "{}", list.body);
    let users = list.body.as_array().unwrap();
    assert_eq!(users.len(), 2);
    let entry = users.iter().find(|u| u["id"] == a_id.as_str()).unwrap();
    assert_eq!(entry["projectCount"], 1);
    assert_eq!(entry["disabled"], false);
    assert!(entry["createdAt"].is_i64());

    let res = admin
        .patch(
            &format!("/admin/users/{admin_id}"),
            json!({ "isAdmin": false }),
        )
        .await;
    assert_eq!(res.status, StatusCode::CONFLICT);
    let res = admin
        .patch(
            &format!("/admin/users/{admin_id}"),
            json!({ "disabled": true }),
        )
        .await;
    assert_eq!(res.status, StatusCode::CONFLICT);

    let res = admin
        .patch(
            &format!("/admin/users/{a_id}"),
            json!({ "isAdmin": true, "name": "A2" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["isAdmin"], true);
    assert_eq!(res.body["name"], "A2");
    let res = admin
        .patch(&format!("/admin/users/{a_id}"), json!({ "disabled": true }))
        .await;
    assert_eq!(res.body["disabled"], true);
    // Disabling ends the sessions.
    assert_eq!(a.get("/auth/me").await.code(), "unauthenticated");
    let fake = uuid::Uuid::new_v4();
    assert_eq!(
        admin
            .patch(&format!("/admin/users/{fake}"), json!({ "name": "x" }))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    let n: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE action = 'admin.user_updated'")
            .fetch_one(&s.db)
            .await
            .unwrap();
    assert_eq!(n, 2);
    s.stop().await;
}

#[tokio::test]
async fn admin_account_invites() {
    let Some(s) = common::start().await else {
        return;
    };
    let admin = s.user("admin@example.org", "Admin", true).await;
    let res = admin
        .post(
            "/admin/account-invites",
            json!({ "email": "new@example.org", "expiresInDays": 2 }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let link = res.body["link"].as_str().unwrap().to_owned();
    assert!(link.contains("/invite/account/"));
    assert_eq!(res.body["makeAdmin"], false);
    let id = res.body["id"].as_str().unwrap().to_owned();

    let list = admin.get("/admin/account-invites").await;
    assert_eq!(list.body.as_array().unwrap().len(), 1);
    assert!(list.body[0]["link"].is_null());

    let res = admin
        .post("/admin/account-invites", json!({ "expiresInDays": 0 }))
        .await;
    assert_eq!(res.code(), "invalid");

    assert_eq!(
        admin
            .delete(&format!("/admin/account-invites/{id}"))
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        admin
            .get("/admin/account-invites")
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let res = s
        .client()
        .register(&common::token_of(&link), "new@example.org", "N")
        .await;
    assert_eq!(res.code(), "registration_closed");
    s.stop().await;
}

#[tokio::test]
async fn healthz_static_fallback_and_api_404() {
    let Some(s) = common::start().await else {
        return;
    };
    let http = reqwest::Client::new();

    let res = http.get(s.url("/healthz")).send().await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()["x-content-type-options"], "nosniff");
    assert_eq!(res.headers()["referrer-policy"], "same-origin");
    assert!(
        res.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("frame-ancestors 'none'")
    );
    assert_eq!(res.text().await.unwrap(), "ok");

    for path in ["/projects", "/invite/abc", "/"] {
        let res = http.get(s.url(path)).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{path}");
        assert!(
            res.text().await.unwrap().contains("<title>Quire</title>"),
            "{path}"
        );
    }
    let res = http.get(s.url("/app.js")).send().await.unwrap();
    assert_eq!(res.text().await.unwrap(), "console.log(1)");

    for path in ["/api/v1/nope", "/api/v2/x", "/api"] {
        let res = http.get(s.url(path)).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND, "{path}");
        assert!(res.headers().contains_key("content-security-policy"));
        let body: serde_json::Value = res.json().await.unwrap();
        assert_eq!(body["error"]["code"], "not_found", "{path}");
    }

    // Malformed JSON and oversized bodies answer in the API format.
    let c = s.client();
    let res = http
        .post(s.url("/api/v1/auth/login"))
        .header("content-type", "application/json")
        .body("{nope")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let body: serde_json::Value = res.json().await.unwrap();
    assert_eq!(body["error"]["code"], "invalid");
    // Over 1 MiB: 413, unless the server closes the socket before the client finished sending.
    let big = json!({ "email": "x".repeat(2 << 20), "password": "x" }).to_string();
    let sent = http
        .post(s.url("/api/v1/auth/login"))
        .header("content-type", "application/json")
        .body(big)
        .send()
        .await;
    if let Ok(res) = sent {
        assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let body: serde_json::Value = res.json().await.unwrap();
        assert_eq!(body["error"]["code"], "too_large");
    }
    assert_eq!(c.get("/auth/me").await.code(), "unauthenticated");
    s.stop().await;
}
