//! Project chat: post, list, paging, limits and permissions.

mod common;

use reqwest::StatusCode;
use serde_json::json;

#[tokio::test]
async fn chat_post_list_and_permissions() {
    let Some(s) = common::start().await else {
        return;
    };
    let owner = s.user("owner@example.org", "Olga", false).await;
    let reader = s.user("reader@example.org", "Rita", false).await;
    let reviewer = s.user("rev@example.org", "Rob", false).await;
    let stranger = s.user("x@example.org", "Xavier", false).await;
    let pid = owner.project("Paper").await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    for (email, role) in [
        ("reader@example.org", "read"),
        ("rev@example.org", "review"),
    ] {
        let res = owner
            .post(
                &format!("/projects/{pid}/members"),
                json!({ "email": email, "role": role }),
            )
            .await;
        assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    }
    let chat = format!("/projects/{pid}/chat");

    let res = owner.post(&chat, json!({ "body": "  Hello all \n" })).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["body"], "Hello all");
    assert_eq!(res.body["projectId"], pid.as_str());
    assert_eq!(res.body["author"]["name"], "Olga");
    assert!(res.body["createdAt"].as_i64().unwrap() > 0);
    let res = reviewer.post(&chat, json!({ "body": "Hi" })).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);

    // read cannot post, strangers see nothing.
    let res = reader.post(&chat, json!({ "body": "Me too" })).await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);
    let res = stranger.post(&chat, json!({ "body": "Me too" })).await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);
    let res = stranger.get(&chat).await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);

    // Length checks.
    let res = owner.post(&chat, json!({ "body": "   " })).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    let res = owner.post(&chat, json!({ "body": "ä".repeat(4001) })).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    let res = owner.post(&chat, json!({ "body": "ä".repeat(4000) })).await;
    assert_eq!(res.status, StatusCode::OK);

    // Oldest → newest.
    let res = reader.get(&chat).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let list = res.body.as_array().unwrap();
    assert_eq!(list.len(), 3);
    assert_eq!(list[0]["body"], "Hello all");
    assert_eq!(list[1]["body"], "Hi");
    assert_eq!(list[1]["author"]["name"], "Rob");

    // Paging: the newest `limit` messages before `before`.
    for i in 0..5 {
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
        owner.post(&chat, json!({ "body": format!("m{i}") })).await;
    }
    let res = owner.get(&format!("{chat}?limit=2")).await;
    let page: Vec<&str> = res
        .body
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["body"].as_str().unwrap())
        .collect();
    assert_eq!(page, ["m3", "m4"]);
    let oldest = res.body[0]["createdAt"].as_i64().unwrap();
    let res = owner.get(&format!("{chat}?limit=2&before={oldest}")).await;
    let page: Vec<&str> = res
        .body
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["body"].as_str().unwrap())
        .collect();
    assert_eq!(page, ["m1", "m2"]);
    let res = owner.get(&format!("{chat}?limit=0")).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    let res = owner.get(&format!("{chat}?before=abc")).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    let res = owner.get(&format!("{chat}?limit=1000")).await;
    assert_eq!(res.body.as_array().unwrap().len(), 8);
    s.stop().await;
}
