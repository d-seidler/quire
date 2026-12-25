//! Sign-in, registration, sessions, CSRF and access tokens.

mod common;

use common::{PASSWORD, token_of};
use reqwest::StatusCode;
use serde_json::json;

#[tokio::test]
async fn create_admin_link_register_me() {
    let Some(s) = common::start().await else {
        return;
    };
    let link = s.account_link(Some("Admin@Example.org"), true).await;
    assert!(
        link.starts_with(&format!("{}/invite/account/", s.config.public_url)),
        "{link}"
    );
    let token = token_of(&link);

    let c = s.client();
    let info = c.get(&format!("/auth/account-invites/{token}")).await;
    assert_eq!(info.status, StatusCode::OK);
    assert_eq!(info.body["email"], "Admin@Example.org");

    let res = c.register(&token, " admin@example.org ", "Ada").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert!(res.body["csrf"].as_str().unwrap().len() > 20);
    let cookie = res.headers.get("set-cookie").unwrap().to_str().unwrap();
    assert!(cookie.starts_with("quire_session="), "{cookie}");
    assert!(
        cookie.contains("HttpOnly") && cookie.contains("SameSite=Lax") && cookie.contains("Path=/")
    );
    assert!(!cookie.contains("Secure"));

    let me = c.me().await;
    assert_eq!(me["user"]["email"], "admin@example.org");
    assert_eq!(me["user"]["name"], "Ada");
    assert_eq!(me["user"]["isAdmin"], true);
    assert_eq!(me["user"]["locale"], "de");
    assert!(me["user"]["color"].as_str().unwrap().starts_with('#'));

    // The invite is used up.
    assert_eq!(
        c.get(&format!("/auth/account-invites/{token}"))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    let again = s
        .client()
        .register(&token, "other@example.org", "Bob")
        .await;
    assert_eq!(again.code(), "registration_closed");

    // Audit log.
    let n: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE action = 'account.created'")
            .fetch_one(&s.db)
            .await
            .unwrap();
    assert_eq!(n, 1);

    // Profile update.
    let res = c
        .patch(
            "/auth/me",
            json!({ "name": "Ada L.", "locale": "en", "color": "#112233" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["name"], "Ada L.");
    assert_eq!(res.body["locale"], "en");
    assert_eq!(
        c.patch("/auth/me", json!({ "color": "blue" })).await.code(),
        "invalid"
    );
    s.stop().await;
}

#[tokio::test]
async fn unauthenticated_and_logout() {
    let Some(s) = common::start().await else {
        return;
    };
    let anon = s.client();
    let res = anon.get("/auth/me").await;
    assert_eq!(res.status, StatusCode::UNAUTHORIZED);
    assert_eq!(res.code(), "unauthenticated");

    let c = s.user("a@example.org", "A", false).await;
    let res = c.post("/auth/logout", json!({})).await;
    assert_eq!(res.status, StatusCode::NO_CONTENT);
    assert_eq!(c.get("/auth/me").await.code(), "unauthenticated");
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions")
        .fetch_one(&s.db)
        .await
        .unwrap();
    assert_eq!(n, 0);
    s.stop().await;
}

#[tokio::test]
async fn session_renewed_after_a_day() {
    let Some(s) = common::start().await else {
        return;
    };
    let c = s.user("a@example.org", "A", false).await;
    let res = c.get("/auth/me").await;
    assert!(res.headers.get("set-cookie").is_none());
    sqlx::query("UPDATE sessions SET last_seen = now() - interval '2 days', expires_at = now() + interval '1 day'")
        .execute(&s.db)
        .await
        .unwrap();
    let res = c.get("/auth/me").await;
    let cookie = res
        .headers
        .get("set-cookie")
        .expect("renewed cookie")
        .to_str()
        .unwrap();
    assert!(
        cookie.starts_with("quire_session=") && cookie.contains("Max-Age=2592000"),
        "{cookie}"
    );
    let fresh: bool =
        sqlx::query_scalar("SELECT expires_at > now() + interval '29 days' FROM sessions")
            .fetch_one(&s.db)
            .await
            .unwrap();
    assert!(fresh);
    s.stop().await;
}

#[tokio::test]
async fn login_wrong_and_right() {
    let Some(s) = common::start().await else {
        return;
    };
    s.user("a@example.org", "A", false).await;
    let c = s.client();
    let wrong = c.login("a@example.org", "wrong password").await;
    assert_eq!(wrong.status, StatusCode::UNAUTHORIZED);
    assert_eq!(wrong.code(), "bad_credentials");
    let unknown = c.login("nobody@example.org", PASSWORD).await;
    assert_eq!(unknown.code(), "bad_credentials");
    let ok = c.login("A@Example.org", PASSWORD).await;
    assert_eq!(ok.status, StatusCode::OK, "{}", ok.body);
    assert_eq!(ok.body["user"]["email"], "a@example.org");
    assert_eq!(c.me().await["user"]["name"], "A");
    s.stop().await;
}

#[tokio::test]
async fn rate_limit_after_five_failures() {
    let Some(s) = common::start().await else {
        return;
    };
    s.user("a@example.org", "A", false).await;
    let c = s.client();
    for _ in 0..5 {
        assert_eq!(
            c.login("a@example.org", "wrong password").await.code(),
            "bad_credentials"
        );
    }
    let res = c.login("a@example.org", PASSWORD).await;
    assert_eq!(res.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(res.code(), "rate_limited");
    // Another email from the same IP still works (IP limit is 30).
    s.user("b@example.org", "B", false).await;
    assert_eq!(
        c.login("b@example.org", PASSWORD).await.status,
        StatusCode::OK
    );
    s.stop().await;
}

#[tokio::test]
async fn csrf_required_for_cookie_writes() {
    let Some(s) = common::start().await else {
        return;
    };
    let c = s.user("a@example.org", "A", false).await;
    let good = c.me().await["csrf"].as_str().unwrap().to_owned();
    c.set_csrf(None);
    let res = c.post("/projects", json!({ "name": "X" })).await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);
    assert_eq!(res.code(), "csrf");
    c.set_csrf(Some("wrong".into()));
    assert_eq!(
        c.post("/projects", json!({ "name": "X" })).await.code(),
        "csrf"
    );
    // GET needs none.
    assert_eq!(c.get("/projects").await.status, StatusCode::OK);
    c.set_csrf(Some(good));
    assert_eq!(
        c.post("/projects", json!({ "name": "X" })).await.status,
        StatusCode::OK
    );
    s.stop().await;
}

#[tokio::test]
async fn bearer_token_without_csrf_until_revoked() {
    let Some(s) = common::start().await else {
        return;
    };
    let c = s.user("a@example.org", "A", false).await;
    let res = c.post("/auth/tokens", json!({ "name": "Laptop" })).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let token = res.body["token"].as_str().unwrap().to_owned();
    let id = res.body["id"].as_str().unwrap().to_owned();
    assert!(token.starts_with("qt_"));

    let app = c.with_bearer(&token);
    let me = app.me().await;
    assert_eq!(me["user"]["email"], "a@example.org");
    assert_eq!(me["csrf"], "");
    assert_eq!(
        app.post("/projects", json!({ "name": "Via token" }))
            .await
            .status,
        StatusCode::OK
    );
    // Token management needs a session.
    assert_eq!(app.get("/auth/tokens").await.code(), "forbidden");

    let list = c.get("/auth/tokens").await;
    assert_eq!(list.body.as_array().unwrap().len(), 1);
    assert!(list.body[0]["lastUsed"].is_i64());
    assert!(list.body[0].get("token").is_none());

    assert_eq!(
        c.delete(&format!("/auth/tokens/{id}")).await.status,
        StatusCode::NO_CONTENT
    );
    // A revoked token answers like an expired one.
    assert_eq!(app.get("/auth/me").await.code(), "unauthorized");
    assert_eq!(
        c.delete(&format!("/auth/tokens/{id}")).await.status,
        StatusCode::NOT_FOUND
    );
    s.stop().await;
}

#[tokio::test]
async fn disabled_user_is_rejected() {
    let Some(s) = common::start().await else {
        return;
    };
    let admin = s.user("admin@example.org", "Admin", true).await;
    let c = s.user("a@example.org", "A", false).await;
    let token = c.post("/auth/tokens", json!({ "name": "t" })).await.body["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = c.me().await["user"]["id"].as_str().unwrap().to_owned();

    let res = admin
        .patch(&format!("/admin/users/{id}"), json!({ "disabled": true }))
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["disabled"], true);

    // Disabling revokes the user's tokens.
    let res = c.with_bearer(&token).get("/auth/me").await;
    assert_eq!(res.status, StatusCode::UNAUTHORIZED);
    assert_eq!(res.code(), "unauthorized");
    let res = s.client().login("a@example.org", PASSWORD).await;
    assert_eq!(res.code(), "disabled");
    s.stop().await;
}

#[tokio::test]
async fn change_password_ends_other_sessions() {
    let Some(s) = common::start().await else {
        return;
    };
    let c = s.user("a@example.org", "A", false).await;
    let other = s.client();
    assert_eq!(
        other.login("a@example.org", PASSWORD).await.status,
        StatusCode::OK
    );

    let res = c
        .post(
            "/auth/password",
            json!({ "current": "nope nope nope", "new": "another long password" }),
        )
        .await;
    assert_eq!(res.code(), "bad_credentials");
    let res = c
        .post(
            "/auth/password",
            json!({ "current": PASSWORD, "new": "short" }),
        )
        .await;
    assert_eq!(res.code(), "invalid");
    let res = c
        .post(
            "/auth/password",
            json!({ "current": PASSWORD, "new": "another long password" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::NO_CONTENT, "{}", res.body);

    assert_eq!(c.get("/auth/me").await.status, StatusCode::OK);
    assert_eq!(other.get("/auth/me").await.code(), "unauthenticated");
    assert_eq!(
        s.client()
            .login("a@example.org", "another long password")
            .await
            .status,
        StatusCode::OK
    );
    s.stop().await;
}

#[tokio::test]
async fn account_invite_with_fixed_email_rejects_other_email() {
    let Some(s) = common::start().await else {
        return;
    };
    let link = s.account_link(Some("fixed@example.org"), false).await;
    let c = s.client();
    let res = c.register(&token_of(&link), "other@example.org", "O").await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);
    assert_eq!(res.code(), "registration_closed");
    let res = c.register(&token_of(&link), "FIXED@example.org", "F").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["user"]["isAdmin"], false);
    s.stop().await;
}

#[tokio::test]
async fn registration_closed_without_invite() {
    let Some(s) = common::start().await else {
        return;
    };
    let c = s.client();
    let body = json!({ "email": "a@example.org", "name": "A", "password": PASSWORD });
    let res = c.post("/auth/register", body.clone()).await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);
    assert_eq!(res.code(), "registration_closed");
    let res = c.post("/auth/register", json!({ "inviteToken": "bogus", "email": "a@example.org", "name": "A", "password": PASSWORD })).await;
    assert_eq!(res.code(), "registration_closed");
    s.stop().await;
}

#[tokio::test]
async fn open_registration_and_duplicates() {
    let Some(s) =
        common::start_with(|c| c.registration = quire_server::config::Registration::Open).await
    else {
        return;
    };
    let c = s.client();
    let body = json!({ "email": "a@example.org", "name": "A", "password": PASSWORD });
    assert_eq!(c.post("/auth/register", body).await.status, StatusCode::OK);
    let dup = json!({ "email": "A@EXAMPLE.org", "name": "A2", "password": PASSWORD });
    // An existing email gets the generic answer (no account enumeration, S-17).
    let res = s.client().post("/auth/register", dup).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    assert_eq!(res.code(), "invalid");
    let bad = json!({ "email": "b@example.org", "name": "", "password": PASSWORD });
    assert_eq!(
        s.client().post("/auth/register", bad).await.code(),
        "invalid"
    );
    let short = json!({ "email": "b@example.org", "name": "B", "password": "123" });
    assert_eq!(
        s.client().post("/auth/register", short).await.code(),
        "invalid"
    );
    let noat = json!({ "email": "b.example.org", "name": "B", "password": PASSWORD });
    assert_eq!(
        s.client().post("/auth/register", noat).await.code(),
        "invalid"
    );
    s.stop().await;
}

#[tokio::test]
async fn token_login_for_the_desktop_app() {
    let Some(s) = common::start().await else {
        return;
    };
    s.user("a@example.org", "A", false).await;
    let c = s.client();
    let body = json!({ "email": "A@example.org", "password": PASSWORD, "name": "Desktop – mac" });
    let res = c.post("/auth/token-login", body).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let token = res.body["token"].as_str().unwrap().to_owned();
    assert!(token.starts_with("qt_"));
    assert_eq!(res.body["name"], "Desktop – mac");
    let days = (res.body["expiresAt"].as_i64().unwrap() - res.body["createdAt"].as_i64().unwrap())
        / 86_400_000;
    assert_eq!(days, 365);
    // No session: the token is the only result.
    assert!(res.headers.get("set-cookie").is_none());
    let me = c.with_bearer(&token).me().await;
    assert_eq!(me["user"]["email"], "a@example.org");

    let wrong = json!({ "email": "a@example.org", "password": "wrong password!", "name": "x" });
    assert_eq!(
        s.client().post("/auth/token-login", wrong).await.code(),
        "bad_credentials"
    );
    let bad_days =
        json!({ "email": "a@example.org", "password": PASSWORD, "name": "x", "expiresInDays": 7 });
    assert_eq!(
        s.client().post("/auth/token-login", bad_days).await.code(),
        "invalid"
    );
    s.stop().await;
}
