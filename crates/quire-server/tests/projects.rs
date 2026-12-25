//! Projects, members and project invites.

mod common;

use reqwest::StatusCode;
use serde_json::{Value, json};

fn id(v: &Value) -> String {
    v["id"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn create_list_rename_delete() {
    let Some(s) = common::start().await else {
        return;
    };
    let c = s.user("a@example.org", "A", false).await;
    let p = c.project("  Thesis  ").await;
    let pid = id(&p);
    assert_eq!(p["name"], "Thesis");
    assert_eq!(p["role"], "owner");
    assert_eq!(p["mainFile"], "main.typ");
    assert_eq!(p["owner"]["email"], "a@example.org");
    assert_eq!(p["members"].as_array().unwrap().len(), 1);
    let main = s.data.path().join("projects").join(&pid).join("main.typ");
    assert_eq!(std::fs::read_to_string(&main).unwrap(), "= Thesis\n\n");

    let second = c.project("Paper").await;
    let list = c.get("/projects").await.body;
    let names: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["Paper", "Thesis"]);

    let res = c
        .patch(
            &format!("/projects/{pid}"),
            json!({ "name": "Dissertation" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["name"], "Dissertation");
    assert!(res.body["updatedAt"].as_i64() >= p["updatedAt"].as_i64());
    let list = c.get("/projects").await.body;
    assert_eq!(list[0]["name"], "Dissertation");
    assert_eq!(
        c.patch(
            &format!("/projects/{pid}"),
            json!({ "mainFile": "../x.typ" })
        )
        .await
        .code(),
        "invalid"
    );
    assert_eq!(
        c.patch(&format!("/projects/{pid}"), json!({ "name": "" }))
            .await
            .code(),
        "invalid"
    );
    assert_eq!(
        c.post("/projects", json!({ "name": "x".repeat(201) }))
            .await
            .code(),
        "invalid"
    );

    let res = c.delete(&format!("/projects/{pid}")).await;
    assert_eq!(res.status, StatusCode::NO_CONTENT);
    assert!(!main.exists());
    assert_eq!(
        std::fs::read_dir(s.data.path().join("trash"))
            .unwrap()
            .count(),
        1
    );
    assert_eq!(
        c.get(&format!("/projects/{pid}")).await.status,
        StatusCode::NOT_FOUND
    );
    let list = c.get("/projects").await.body;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["id"], second["id"]);
    let n: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE action = 'project.deleted'")
            .fetch_one(&s.db)
            .await
            .unwrap();
    assert_eq!(n, 1);
    assert_eq!(c.get("/projects/not-a-uuid").await.code(), "invalid");
    s.stop().await;
}

#[tokio::test]
async fn project_limit() {
    let Some(s) = common::start_with(|c| c.limits.max_projects_per_user = 1).await else {
        return;
    };
    let c = s.user("a@example.org", "A", false).await;
    let p = c.project("One").await;
    let res = c.post("/projects", json!({ "name": "Two" })).await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);
    assert_eq!(res.code(), "forbidden");
    c.delete(&format!("/projects/{}", id(&p))).await;
    c.project("Two").await;
    s.stop().await;
}

#[tokio::test]
async fn members_roles_and_ownership() {
    let Some(s) = common::start().await else {
        return;
    };
    let a = s.user("a@example.org", "A", false).await;
    let b = s.user("b@example.org", "B", false).await;
    let outsider = s.user("c@example.org", "C", false).await;
    let pid = id(&a.project("Shared").await);
    let b_id = b.me().await["user"]["id"].as_str().unwrap().to_owned();
    let a_id = a.me().await["user"]["id"].as_str().unwrap().to_owned();

    // Non-members get 404.
    assert_eq!(
        b.get(&format!("/projects/{pid}")).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        outsider
            .patch(&format!("/projects/{pid}"), json!({ "name": "x" }))
            .await
            .code(),
        "not_found"
    );

    // Add by email.
    let res = a
        .post(
            &format!("/projects/{pid}/members"),
            json!({ "email": "B@example.org", "role": "read" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["role"], "read");
    assert_eq!(res.body["user"]["id"], b_id.as_str());
    let again = a
        .post(
            &format!("/projects/{pid}/members"),
            json!({ "email": "b@example.org", "role": "edit" }),
        )
        .await;
    assert_eq!(again.code(), "conflict");
    let nobody = a
        .post(
            &format!("/projects/{pid}/members"),
            json!({ "email": "x@example.org", "role": "edit" }),
        )
        .await;
    assert_eq!(nobody.status, StatusCode::NOT_FOUND);
    assert_eq!(
        b.get(&format!("/projects/{pid}")).await.body["role"],
        "read"
    );

    // Read cannot edit; non-owner cannot manage members.
    assert_eq!(
        b.patch(&format!("/projects/{pid}"), json!({ "mainFile": "a.typ" }))
            .await
            .code(),
        "forbidden"
    );
    let res = b
        .put(
            &format!("/projects/{pid}/members/{b_id}"),
            json!({ "role": "edit" }),
        )
        .await;
    assert_eq!(res.code(), "forbidden");

    // Role change.
    let res = a
        .put(
            &format!("/projects/{pid}/members/{b_id}"),
            json!({ "role": "edit" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["role"], "edit");
    assert_eq!(
        b.patch(&format!("/projects/{pid}"), json!({ "mainFile": "b.typ" }))
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        b.patch(&format!("/projects/{pid}"), json!({ "name": "Mine" }))
            .await
            .code(),
        "forbidden"
    );
    let c_id = outsider.me().await["user"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let res = a
        .put(
            &format!("/projects/{pid}/members/{c_id}"),
            json!({ "role": "edit" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);

    // Owner cannot leave.
    let res = a.delete(&format!("/projects/{pid}/members/{a_id}")).await;
    assert_eq!(res.status, StatusCode::CONFLICT);

    // Ownership transfer.
    let res = a
        .put(
            &format!("/projects/{pid}/members/{b_id}"),
            json!({ "role": "owner" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["role"], "owner");
    let p = b.get(&format!("/projects/{pid}")).await.body;
    assert_eq!(p["role"], "owner");
    assert_eq!(p["owner"]["id"], b_id.as_str());
    assert_eq!(
        a.get(&format!("/projects/{pid}")).await.body["role"],
        "edit"
    );
    assert_eq!(
        a.delete(&format!("/projects/{pid}")).await.code(),
        "forbidden"
    );
    let n: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE action = 'ownership.transferred'")
            .fetch_one(&s.db)
            .await
            .unwrap();
    assert_eq!(n, 1);

    // The new owner cannot leave; the old one can.
    assert_eq!(
        b.delete(&format!("/projects/{pid}/members/{b_id}"))
            .await
            .code(),
        "conflict"
    );
    assert_eq!(
        a.delete(&format!("/projects/{pid}/members/{a_id}"))
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        a.get(&format!("/projects/{pid}")).await.status,
        StatusCode::NOT_FOUND
    );
    s.stop().await;
}

#[tokio::test]
async fn invites_accept_roles_max_uses_expiry() {
    let Some(s) = common::start().await else {
        return;
    };
    let a = s.user("a@example.org", "A", false).await;
    let b = s.user("b@example.org", "B", false).await;
    let c = s.user("c@example.org", "C", false).await;
    let pid = id(&a.project("Shared").await);

    assert_eq!(
        b.post(
            &format!("/projects/{pid}/invites"),
            json!({ "role": "read" })
        )
        .await
        .status,
        StatusCode::NOT_FOUND
    );
    let owner = a
        .post(
            &format!("/projects/{pid}/invites"),
            json!({ "role": "owner" }),
        )
        .await;
    assert_eq!(owner.code(), "invalid");

    let res = a
        .post(
            &format!("/projects/{pid}/invites"),
            json!({ "role": "review", "maxUses": 1 }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let link = res.body["link"].as_str().unwrap().to_owned();
    assert!(link.starts_with(&format!("{}/invite/", s.config.public_url)));
    let token = common::token_of(&link);

    let info = b.get(&format!("/invites/{token}")).await;
    assert_eq!(info.status, StatusCode::OK, "{}", info.body);
    assert_eq!(info.body["projectName"], "Shared");
    assert_eq!(info.body["role"], "review");
    assert_eq!(info.body["invitedBy"]["email"], "a@example.org");
    assert_eq!(
        s.client().get(&format!("/invites/{token}")).await.code(),
        "unauthenticated"
    );

    let res = b.post(&format!("/invites/{token}/accept"), json!({})).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["role"], "review");
    assert_eq!(res.body["id"], pid.as_str());

    // Used up.
    let res = c.post(&format!("/invites/{token}/accept"), json!({})).await;
    assert_eq!(res.status, StatusCode::GONE);
    assert_eq!(res.code(), "expired");

    // A member keeps the higher role.
    let res = a
        .post(
            &format!("/projects/{pid}/invites"),
            json!({ "role": "read" }),
        )
        .await;
    let token = common::token_of(res.body["link"].as_str().unwrap());
    assert_eq!(
        b.post(&format!("/invites/{token}/accept"), json!({}))
            .await
            .body["role"],
        "review"
    );
    assert_eq!(
        a.post(&format!("/invites/{token}/accept"), json!({}))
            .await
            .body["role"],
        "owner"
    );
    let res = a
        .post(
            &format!("/projects/{pid}/invites"),
            json!({ "role": "edit" }),
        )
        .await;
    let token = common::token_of(res.body["link"].as_str().unwrap());
    assert_eq!(
        b.post(&format!("/invites/{token}/accept"), json!({}))
            .await
            .body["role"],
        "edit"
    );

    // Expiry.
    let res = a
        .post(
            &format!("/projects/{pid}/invites"),
            json!({ "role": "read" }),
        )
        .await;
    let token = common::token_of(res.body["link"].as_str().unwrap());
    let invite_id = res.body["id"].as_str().unwrap().to_owned();
    sqlx::query(
        "UPDATE project_invites SET expires_at = now() - interval '1 minute' WHERE id = $1::uuid",
    )
    .bind(&invite_id)
    .execute(&s.db)
    .await
    .unwrap();
    assert_eq!(c.get(&format!("/invites/{token}")).await.code(), "expired");
    assert_eq!(
        c.post(&format!("/invites/{token}/accept"), json!({}))
            .await
            .code(),
        "expired"
    );

    // List and revoke.
    let list = a.get(&format!("/projects/{pid}/invites")).await;
    assert_eq!(list.body.as_array().unwrap().len(), 4);
    assert!(list.body[0]["link"].is_null());
    assert_eq!(
        a.delete(&format!("/projects/{pid}/invites/{invite_id}"))
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        c.get(&format!("/invites/{token}")).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        c.get("/invites/unknown").await.status,
        StatusCode::NOT_FOUND
    );

    // Email-bound invite.
    let res = a
        .post(
            &format!("/projects/{pid}/invites"),
            json!({ "role": "read", "email": "x@example.org" }),
        )
        .await;
    let token = common::token_of(res.body["link"].as_str().unwrap());
    assert_eq!(
        c.post(&format!("/invites/{token}/accept"), json!({}))
            .await
            .code(),
        "forbidden"
    );
    s.stop().await;
}
