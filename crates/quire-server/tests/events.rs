//! Server-Sent Events: chat, notifications, project changes and removal.

mod common;

use std::time::Duration;

use common::{Client, Server};
use reqwest::StatusCode;
use serde_json::{Value, json};

/// A raw SSE stream read with reqwest.
struct Stream {
    res: reqwest::Response,
    buf: String,
}

impl Stream {
    /// Next event (name, data) other than keep-alive comments; `None` when the stream ended.
    async fn next(&mut self) -> Option<(String, Value)> {
        loop {
            if let Some(end) = self.buf.find("\n\n") {
                let block: String = self.buf.drain(..end + 2).collect();
                let mut name = String::new();
                let mut data = String::new();
                for line in block.lines() {
                    if let Some(v) = line.strip_prefix("event:") {
                        name = v.trim().to_owned();
                    } else if let Some(v) = line.strip_prefix("data:") {
                        data.push_str(v.trim_start());
                    }
                }
                if name.is_empty() {
                    continue;
                }
                return Some((name, serde_json::from_str(&data).unwrap()));
            }
            let chunk = tokio::time::timeout(Duration::from_secs(5), self.res.chunk())
                .await
                .expect("event within 5 s")
                .unwrap()?;
            self.buf.push_str(std::str::from_utf8(&chunk).unwrap());
        }
    }

    /// Next event named `name`, skipping others.
    async fn expect(&mut self, name: &str) -> Value {
        loop {
            let (n, data) = self.next().await.expect("stream open");
            if n == name {
                return data;
            }
        }
    }
}

async fn token(c: &Client) -> String {
    let res = c.post("/auth/tokens", json!({ "name": "sse" })).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    res.body["token"].as_str().unwrap().to_owned()
}

async fn open(s: &Server, token: &str, query: &str) -> reqwest::Response {
    reqwest::Client::new()
        .get(s.url(&format!("/api/v1/events{query}")))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
}

async fn stream(s: &Server, token: &str, query: &str) -> Stream {
    let res = open(s, token, query).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(
        res.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/event-stream")
    );
    Stream {
        res,
        buf: String::new(),
    }
}

#[tokio::test]
async fn streams_deliver_chat_notifications_and_removal() {
    let Some(s) = common::start().await else {
        return;
    };
    let owner = s.user("owner@example.org", "Olga", false).await;
    let bob = s.user("bob@example.org", "Bob", false).await;
    let carol = s.user("carol@example.org", "Carol", false).await;
    let bob_id = bob.me().await["user"]["id"].as_str().unwrap().to_owned();
    let pid = owner.project("Paper").await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let bob_token = token(&bob).await;
    let carol_token = token(&carol).await;

    // Not signed in: 401; not a member: 404; bad id: 400.
    let res = reqwest::get(s.url("/api/v1/events")).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        open(&s, &bob_token, &format!("?project={pid}"))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        open(&s, &bob_token, "?project=nope").await.status(),
        StatusCode::BAD_REQUEST
    );

    // A user stream receives notifications (here: shared).
    let mut bob_user = stream(&s, &bob_token, "").await;
    let res = owner
        .post(
            &format!("/projects/{pid}/members"),
            json!({ "email": "bob@example.org", "role": "review" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK);
    let n = bob_user.expect("notification").await;
    assert_eq!(n["kind"], "shared");
    assert_eq!(n["role"], "review");
    assert_eq!(n["projectId"], pid.as_str());

    // A project stream receives chat messages and project changes.
    let mut bob_project = stream(&s, &bob_token, &format!("?project={pid}")).await;
    let res = owner
        .post(&format!("/projects/{pid}/chat"), json!({ "body": "Hello" }))
        .await;
    assert_eq!(res.status, StatusCode::OK);
    let m = bob_project.expect("chat").await;
    assert_eq!(m["body"], "Hello");
    assert_eq!(m["author"]["name"], "Olga");
    let res = owner
        .patch(&format!("/projects/{pid}"), json!({ "name": "Paper 2" }))
        .await;
    assert_eq!(res.status, StatusCode::OK);
    let p = bob_project.expect("project").await;
    assert_eq!(p["name"], "Paper 2");
    assert_eq!(p["members"].as_array().unwrap().len(), 2);

    // Carol is added: her user stream gets `shared`, bob's project stream the new member list.
    let mut carol_user = stream(&s, &carol_token, "").await;
    owner
        .post(
            &format!("/projects/{pid}/members"),
            json!({ "email": "carol@example.org", "role": "read" }),
        )
        .await;
    assert_eq!(carol_user.expect("notification").await["kind"], "shared");
    let p = bob_project.expect("project").await;
    assert_eq!(p["members"].as_array().unwrap().len(), 3);
    // Chat never reaches streams without `project`.
    let mut carol_project = stream(&s, &carol_token, &format!("?project={pid}")).await;
    owner
        .post(
            &format!("/projects/{pid}/chat"),
            json!({ "body": "Second" }),
        )
        .await;
    assert_eq!(carol_project.expect("chat").await["body"], "Second");

    // Removing bob: `removed` on his streams; the project stream ends after it.
    let res = owner
        .delete(&format!("/projects/{pid}/members/{bob_id}"))
        .await;
    assert_eq!(res.status, StatusCode::NO_CONTENT);
    let r = bob_user.expect("removed").await;
    assert_eq!(r["projectId"], pid.as_str());
    assert_eq!(
        bob_project.expect("removed").await["projectId"],
        pid.as_str()
    );
    assert!(bob_project.next().await.is_none(), "stream ends");
    let p = carol_project.expect("project").await;
    assert_eq!(p["members"].as_array().unwrap().len(), 2);
    s.stop().await;
}
