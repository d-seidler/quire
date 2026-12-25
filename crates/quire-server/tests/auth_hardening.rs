mod common;

use common::{PASSWORD, Ws, WsAuth};
use quire_server::auth::{hash_token, limits::MAX_PER_IP};
use quire_server::config::Registration;
use reqwest::StatusCode;
use serde_json::json;

#[tokio::test]
async fn token_expiry_last_use_and_admin_scope() {
    let Some(s) = common::start().await else {
        return;
    };
    let admin = s.user("admin@example.org", "Admin", true).await;
    let project = admin.project("Desktop").await;
    let id = project["id"].as_str().unwrap();
    let created = admin
        .post("/auth/tokens", json!({"name":"Desktop","expiresInDays":30}))
        .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.body);
    let expires = created.body["expiresAt"].as_i64().unwrap();
    let created_at = created.body["createdAt"].as_i64().unwrap();
    assert!((expires - created_at - 30 * 86_400_000).abs() <= 3_600_000);
    assert!(created.body["lastUsed"].is_null());
    let token = created.body["token"].as_str().unwrap();
    let bearer = admin.with_bearer(token);
    let res = bearer.get("/auth/me").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);

    let tokens = admin.get("/auth/tokens").await;
    assert_eq!(tokens.body[0]["expiresAt"], expires);
    assert!(tokens.body[0]["lastUsed"].as_i64().unwrap() >= created_at);
    assert!(tokens.body[0].get("token").is_none());
    assert_eq!(admin.get("/admin/users").await.status, StatusCode::OK);
    let rejected = bearer.get("/admin/users").await;
    assert_eq!(rejected.status, StatusCode::FORBIDDEN);
    assert_eq!(rejected.code(), "forbidden");
    assert_eq!(
        rejected.body["error"]["message"],
        "admin routes need a browser session"
    );

    let url = s.ws_url(id, "project");
    let ws = Ws::connect(&url, WsAuth::Token(token)).await.unwrap();
    drop(ws);
    sqlx::query(
        "UPDATE access_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = $1",
    )
    .bind(hash_token(token))
    .execute(&s.db)
    .await
    .unwrap();
    assert!(matches!(
        Ws::connect(&url, WsAuth::Token(token)).await,
        Err(401)
    ));
    let expired = bearer.get("/auth/me").await;
    let unknown = admin.with_bearer("qt_unknown").get("/auth/me").await;
    assert_eq!(expired.status, StatusCode::UNAUTHORIZED);
    assert_eq!(expired.code(), "unauthorized");
    assert_eq!(expired.body, unknown.body);
    assert!(
        admin
            .get("/auth/tokens")
            .await
            .body
            .as_array()
            .unwrap()
            .is_empty()
    );
    s.stop().await;
}

#[tokio::test]
async fn password_change_revokes_every_token() {
    let Some(s) = common::start().await else {
        return;
    };
    let user = s.user("user@example.org", "User", false).await;
    let tokens = [user.token().await, user.token().await];
    let changed = user
        .post(
            "/auth/password",
            json!({"current": PASSWORD, "new": "alternate long password"}),
        )
        .await;
    assert_eq!(changed.status, StatusCode::NO_CONTENT, "{}", changed.body);
    assert!(
        user.get("/auth/tokens")
            .await
            .body
            .as_array()
            .unwrap()
            .is_empty()
    );
    for token in tokens {
        assert_eq!(
            user.with_bearer(&token).get("/auth/me").await.code(),
            "unauthorized"
        );
    }
    s.stop().await;
}

#[tokio::test]
async fn disabling_and_demoting_revoke_tokens() {
    let Some(s) = common::start().await else {
        return;
    };
    let admin = s.user("admin@example.org", "Admin", true).await;
    let other = s.user("other@example.org", "Other", true).await;
    let path = format!("/admin/users/{}", other.id().await);
    let before_demotion = other.token().await;
    assert_eq!(
        admin.patch(&path, json!({"isAdmin":false})).await.status,
        StatusCode::OK
    );
    assert_eq!(
        other
            .with_bearer(&before_demotion)
            .get("/auth/me")
            .await
            .code(),
        "unauthorized"
    );
    let before_disabling = other.token().await;
    assert_eq!(
        admin.patch(&path, json!({"disabled":true})).await.status,
        StatusCode::OK
    );
    assert_eq!(
        other
            .with_bearer(&before_disabling)
            .get("/auth/me")
            .await
            .code(),
        "unauthorized"
    );
    assert_eq!(
        admin.patch(&path, json!({"disabled":false})).await.status,
        StatusCode::OK
    );
    assert_eq!(
        other
            .with_bearer(&before_disabling)
            .get("/auth/me")
            .await
            .code(),
        "unauthorized"
    );
    s.stop().await;
}

#[tokio::test]
async fn register_limits_success_and_invalid_attempts_by_ip() {
    let Some(s) = common::start_with(|c| c.registration = Registration::Open).await else {
        return;
    };
    let client = reqwest::Client::new();
    let url = s.url("/api/v1/auth/register");
    let success = client
        .post(&url)
        .header("X-Forwarded-For", "203.0.113.1")
        .json(&json!({"email":"a@example.org","name":"A","password":PASSWORD}))
        .send()
        .await
        .unwrap();
    assert_eq!(success.status(), StatusCode::OK);
    for _ in 1..MAX_PER_IP {
        let invalid = client
            .post(&url)
            .header("X-Forwarded-For", "203.0.113.1")
            .header("Content-Type", "application/json")
            .body("{")
            .send()
            .await
            .unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    }
    let body = json!({"email":"b@example.org","name":"B","password":PASSWORD});
    let blocked = client
        .post(&url)
        .header("X-Forwarded-For", "203.0.113.1")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        blocked.json::<serde_json::Value>().await.unwrap()["error"]["code"],
        "rate_limited"
    );
    assert_eq!(
        client
            .post(&url)
            .header("X-Forwarded-For", "203.0.113.2")
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let client = s.client();
    assert_eq!(
        client.login("a@example.org", PASSWORD).await.status,
        StatusCode::OK
    );
    s.stop().await;
}

#[tokio::test]
async fn register_duplicates_match_invalid_email_unless_invite_is_bound() {
    let Some(s) = common::start_with(|c| c.registration = Registration::Open).await else {
        return;
    };
    s.user("a@example.org", "A", false).await;
    let client = s.client();
    let invalid = client.register("", "invalid-email", "A").await;
    let duplicate = client.register("", "A@example.org", "A").await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    assert_eq!(duplicate.status, invalid.status);
    assert_eq!(duplicate.body, invalid.body);
    let unbound = common::token_of(&s.account_link(None, false).await);
    assert_eq!(
        client.register(&unbound, "a@example.org", "A").await.body,
        invalid.body
    );
    // Mint a bound invite while leaving the registered account in place.
    sqlx::query("UPDATE account_invites SET email = 'a@example.org' WHERE token_hash = $1")
        .bind(hash_token(&unbound))
        .execute(&s.db)
        .await
        .unwrap();
    let bound = client.register(&unbound, "a@example.org", "A").await;
    assert_eq!(bound.status, StatusCode::CONFLICT);
    assert_eq!(bound.code(), "conflict");
    s.stop().await;
}

#[tokio::test]
async fn unknown_member_limit_is_per_actor_across_projects_and_expires() {
    let Some(s) = common::start().await else {
        return;
    };
    let actor = s.user("a@example.org", "A", false).await;
    let other = s.user("b@example.org", "B", false).await;
    let first = format!(
        "/projects/{}/members",
        actor.project("First").await["id"].as_str().unwrap()
    );
    let second = format!(
        "/projects/{}/members",
        actor.project("Second").await["id"].as_str().unwrap()
    );
    let other_project = format!(
        "/projects/{}/members",
        other.project("Other").await["id"].as_str().unwrap()
    );
    let unknown = json!({"email":"missing@example.org","role":"read"});
    for _ in 0..20 {
        assert_eq!(
            actor.post(&first, unknown.clone()).await.status,
            StatusCode::NOT_FOUND
        );
    }
    let blocked = actor.post(&second, unknown.clone()).await;
    assert_eq!(blocked.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(blocked.code(), "rate_limited");
    assert_eq!(
        actor
            .post(&second, json!({"email":"b@example.org","role":"read"}))
            .await
            .status,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        other.post(&other_project, unknown.clone()).await.status,
        StatusCode::NOT_FOUND
    );
    sqlx::query("UPDATE member_lookup_failures SET at = now() - interval '1 hour'")
        .execute(&s.db)
        .await
        .unwrap();
    assert_eq!(
        actor.post(&second, unknown).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        actor
            .post(&second, json!({"email":"b@example.org","role":"read"}))
            .await
            .status,
        StatusCode::OK
    );
    s.stop().await;
}

#[tokio::test]
async fn metrics_requires_a_scrape_token_or_admin_session() {
    let Some(s) = common::start_with(|c| c.metrics_token = Some("qt_metrics_secret".into())).await
    else {
        return;
    };
    let anon = s.client();
    assert_eq!(anon.get("/metrics").await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        anon.with_bearer("qt_wrong").get("/metrics").await.status,
        StatusCode::NOT_FOUND
    );
    let scrape = anon.with_bearer("qt_metrics_secret").get("/metrics").await;
    assert_eq!(scrape.status, StatusCode::OK);
    assert!(
        scrape
            .body
            .as_str()
            .unwrap()
            .contains("quire_http_requests_total")
    );
    let admin = s.user("admin@example.org", "Admin", true).await;
    let user = s.user("user@example.org", "User", false).await;
    assert_eq!(user.get("/metrics").await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        admin
            .with_bearer(&admin.token().await)
            .get("/metrics")
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(admin.get("/metrics").await.status, StatusCode::OK);
    s.stop().await;
}
