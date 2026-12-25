//! Comment authors are enforced (S-14): a forged author never reaches notifications as the
//! actor; AI messages are attributed to the account whose connection wrote them.

mod common;

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use common::{Client, Ws, WsAuth};
use quire_collab::Writers;
use quire_server::events::EventHub;
use quire_server::review_index::ReviewIndexer;
use reqwest::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;
use yrs::{Any, Doc, Map, Transact};

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn comment(id: &str, author_id: &str, name: &str, text: &str, mentions: &[&str]) -> Value {
    json!({
        "id": id, "kind": "comment",
        "author": { "id": author_id, "name": name, "color": "#123456", "kind": "human" },
        "time": now_ms(), "start": { "type": null }, "end": { "type": null },
        "text": text, "quote": "Doc", "resolved": false, "mentions": mentions,
    })
}

fn put(doc: &Doc, key: &str, v: &Value) -> Vec<u8> {
    let review = doc.get_or_insert_map("review");
    let mut txn = doc.transact_mut();
    review.insert(&mut txn, key, Any::from_json(&v.to_string()).unwrap());
    txn.encode_update_v1()
}

fn has(doc: &Doc, key: &str) -> bool {
    let review = doc.get_or_insert_map("review");
    review.get(&doc.transact(), key).is_some()
}

async fn notes(c: &Client) -> Vec<Value> {
    let res = c.get("/notifications").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    res.body
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["kind"] == "mention")
        .cloned()
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forged_comment_authors_do_not_reach_notifications() {
    let Some(s) = common::start().await else {
        return;
    };
    let olga = s.user("olga@example.org", "Olga", false).await;
    let bob = s.user("bob@example.org", "Bob", false).await;
    let dave = s.user("dave@example.org", "Dave", false).await;
    let pid = olga.project("Paper").await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    olga.add_member(&pid, "bob@example.org", "edit").await;
    olga.add_member(&pid, "dave@example.org", "review").await;
    let (olga_id, bob_id, dave_id) = (olga.id().await, bob.id().await, dave.id().await);
    let dave_u = format!("u:{dave_id}");

    let token = bob.token().await;
    let mut ws = Ws::connect(&s.ws_url(&pid, "file:main.typ"), WsAuth::Token(&token))
        .await
        .unwrap();
    assert!(
        ws.wait(|w| w.text() == "= Paper\n\n").await,
        "{}",
        ws.text()
    );

    // Bob writes "as Olga": the room refuses it, the comment never stays.
    let forged = comment(
        "c1",
        &format!("u:{olga_id}"),
        "Olga",
        "forged @Dave",
        &[&dave_u],
    );
    let update = put(&ws.doc, "c1", &forged);
    ws.send(yrs::sync::Message::Sync(yrs::sync::SyncMessage::Update(
        update,
    )))
    .await;
    assert!(ws.wait(|w| !has(&w.doc, "c1")).await, "undone");

    // His own comment and one by the AI through his connection are fine.
    let own = comment("c2", &format!("u:{bob_id}"), "Bob", "own @Dave", &[&dave_u]);
    let update = put(&ws.doc, "c2", &own);
    ws.send(yrs::sync::Message::Sync(yrs::sync::SyncMessage::Update(
        update,
    )))
    .await;
    let ai = comment("c3", "ai:claude", "Claude (KI)", "ai @Dave", &[&dave_u]);
    let update = put(&ws.doc, "c3", &ai);
    ws.send(yrs::sync::Message::Sync(yrs::sync::SyncMessage::Update(
        update,
    )))
    .await;

    let mut got = Vec::new();
    for _ in 0..100 {
        ws.pump(Duration::from_millis(50)).await;
        got = notes(&dave).await;
        if got.len() >= 2 {
            break;
        }
    }
    assert_eq!(got.len(), 2, "{got:?}");
    for n in &got {
        assert_eq!(n["actor"]["id"], bob_id.as_str(), "{n}");
        assert_ne!(n["excerpt"], "forged @Dave");
    }
    let by_ai = got.iter().find(|n| n["excerpt"] == "ai @Dave").unwrap();
    assert_eq!(by_ai["actor"]["name"], "Claude (KI) via Bob");
    let by_bob = got.iter().find(|n| n["excerpt"] == "own @Dave").unwrap();
    assert_eq!(by_bob["actor"]["name"], "Bob");
    s.stop().await;
}

#[tokio::test]
async fn the_index_takes_the_actor_from_the_writer() {
    let Some(s) = common::start().await else {
        return;
    };
    let olga = s.user("olga@example.org", "Olga", false).await;
    let bob = s.user("bob@example.org", "Bob", false).await;
    let dave = s.user("dave@example.org", "Dave", false).await;
    let pid = olga.project("Paper").await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    olga.add_member(&pid, "bob@example.org", "edit").await;
    olga.add_member(&pid, "dave@example.org", "review").await;
    let (olga_id, bob_id, dave_id) = (olga.id().await, bob.id().await, dave.id().await);
    let indexer = ReviewIndexer::new(s.db.clone(), Arc::new(EventHub::new()));

    // A comment that claims Olga but was written through Bob's connection.
    let doc = Doc::new();
    let dave_u = format!("u:{dave_id}");
    put(
        &doc,
        "c1",
        &comment(
            "c1",
            &format!("u:{olga_id}"),
            "Olga",
            "hi @Dave",
            &[&dave_u],
        ),
    );
    let mut writers = Writers::default();
    writers.items.insert("c1".into(), format!("u:{bob_id}"));
    indexer
        .index_doc_by(Uuid::parse_str(&pid).unwrap(), "main.typ", &doc, &writers)
        .await
        .unwrap();

    let got = notes(&dave).await;
    assert_eq!(got.len(), 1, "{got:?}");
    assert_ne!(got[0]["actor"]["id"], olga_id.as_str(), "forged actor");
    let res = olga.get(&format!("/projects/{pid}/threads")).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_ne!(res.body[0]["author"]["id"], olga_id.as_str());
    s.stop().await;
}
