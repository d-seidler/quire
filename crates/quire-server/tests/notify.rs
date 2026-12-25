//! Notifications: `shared` on member add, role change and invite accept; listing and marking.

mod common;

use reqwest::StatusCode;
use serde_json::{Value, json};

fn kinds(v: &Value) -> Vec<(String, String)> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|n| {
            (
                n["kind"].as_str().unwrap().to_owned(),
                n["role"].as_str().unwrap_or("").to_owned(),
            )
        })
        .collect()
}

#[tokio::test]
async fn shared_notifications_and_read_state() {
    let Some(s) = common::start().await else {
        return;
    };
    let owner = s.user("owner@example.org", "Olga", false).await;
    let bob = s.user("bob@example.org", "Bob", false).await;
    let owner_id = owner.me().await["user"]["id"].as_str().unwrap().to_owned();
    let bob_id = bob.me().await["user"]["id"].as_str().unwrap().to_owned();
    let pid = owner.project("Paper").await["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let res = owner
        .post(
            &format!("/projects/{pid}/members"),
            json!({ "email": "bob@example.org", "role": "read" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK);
    let res = owner
        .put(
            &format!("/projects/{pid}/members/{bob_id}"),
            json!({ "role": "edit" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK);

    let res = bob.get("/notifications").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(
        kinds(&res.body),
        [
            ("shared".into(), "edit".into()),
            ("shared".into(), "read".into())
        ]
    );
    let n = &res.body[0];
    assert_eq!(n["projectId"], pid.as_str());
    assert_eq!(n["projectName"], "Paper");
    assert_eq!(n["actor"]["id"], owner_id.as_str());
    assert!(
        owner
            .get("/notifications")
            .await
            .body
            .as_array()
            .unwrap()
            .is_empty()
    );

    // Mark one read, then all.
    let first = n["id"].as_str().unwrap().to_owned();
    let res = bob
        .post("/notifications/read", json!({ "ids": [first] }))
        .await;
    assert_eq!(res.status, StatusCode::NO_CONTENT);
    let unread = bob.get("/notifications?unread=true").await;
    assert_eq!(unread.body.as_array().unwrap().len(), 1);
    let all = bob.get("/notifications").await;
    assert!(all.body[0]["readAt"].as_i64().is_some());
    // Others cannot mark bob's notifications.
    let other = all.body[1]["id"].as_str().unwrap().to_owned();
    owner
        .post("/notifications/read", json!({ "ids": [other] }))
        .await;
    assert_eq!(
        bob.get("/notifications?unread=true")
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let res = bob
        .post("/notifications/read", json!({ "all": true }))
        .await;
    assert_eq!(res.status, StatusCode::NO_CONTENT);
    assert!(
        bob.get("/notifications?unread=true")
            .await
            .body
            .as_array()
            .unwrap()
            .is_empty()
    );
    let res = bob.get("/notifications?limit=1").await;
    assert_eq!(res.body.as_array().unwrap().len(), 1);
    let res = bob.get("/notifications?limit=x").await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);

    // After leaving the project its notifications are hidden.
    let res = bob
        .delete(&format!("/projects/{pid}/members/{bob_id}"))
        .await;
    assert_eq!(res.status, StatusCode::NO_CONTENT);
    assert!(
        bob.get("/notifications")
            .await
            .body
            .as_array()
            .unwrap()
            .is_empty()
    );
    s.stop().await;
}

#[tokio::test]
async fn invite_accept_creates_shared_notification() {
    let Some(s) = common::start().await else {
        return;
    };
    let owner = s.user("owner@example.org", "Olga", false).await;
    let bob = s.user("bob@example.org", "Bob", false).await;
    let owner_id = owner.me().await["user"]["id"].as_str().unwrap().to_owned();
    let pid = owner.project("Paper").await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let invite = owner
        .post(
            &format!("/projects/{pid}/invites"),
            json!({ "role": "review" }),
        )
        .await;
    assert_eq!(invite.status, StatusCode::OK, "{}", invite.body);
    let token = common::token_of(invite.body["link"].as_str().unwrap());
    let res = bob
        .post(&format!("/invites/{token}/accept"), json!({}))
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);

    let res = bob.get("/notifications").await;
    assert_eq!(kinds(&res.body), [("shared".into(), "review".into())]);
    assert_eq!(res.body[0]["actor"]["id"], owner_id.as_str());

    // Accepting again with the same role tells nothing new.
    let res = bob
        .post(&format!("/invites/{token}/accept"), json!({}))
        .await;
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(
        bob.get("/notifications")
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        1
    );
    s.stop().await;
}
