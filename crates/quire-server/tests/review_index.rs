//! Review index: threads from Yjs docs, mention/reply notifications, the threads route.

mod common;

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use common::{Client, Server};
use quire_server::events::EventHub;
use quire_server::review_index::{ReviewIndexer, excerpt};
use quire_server::rooms::DocListener;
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

fn author(id: &str, name: &str) -> Value {
    json!({ "id": id, "name": name, "color": "#123456", "kind": "human" })
}

fn put(doc: &Doc, map: &str, key: &str, v: Value) {
    let m = doc.get_or_insert_map(map);
    let mut txn = doc.transact_mut();
    m.insert(&mut txn, key, Any::from_json(&v.to_string()).unwrap());
}

fn remove(doc: &Doc, map: &str, key: &str) {
    let m = doc.get_or_insert_map(map);
    let mut txn = doc.transact_mut();
    m.remove(&mut txn, key);
}

fn comment(id: &str, by: Value, text: &str, mentions: &[&str], time: i64) -> Value {
    json!({
        "id": id, "kind": "comment", "author": by, "time": time,
        "start": { "type": null }, "end": { "type": null },
        "text": text, "quote": "the quoted words", "resolved": false, "mentions": mentions,
    })
}

fn reply(id: &str, parent: &str, by: Value, text: &str, mentions: &[&str], time: i64) -> Value {
    json!({
        "id": id, "parent": parent, "author": by, "time": time, "text": text,
        "mentions": mentions,
    })
}

struct Setup {
    s: Server,
    owner: Client,
    owner_id: String,
    bob: Client,
    bob_id: String,
    carol: Client,
    carol_id: String,
    pid: String,
    project: Uuid,
    indexer: Arc<ReviewIndexer>,
}

impl Setup {
    fn u(&self, id: &str) -> String {
        format!("u:{id}")
    }

    async fn index(&self, path: &str, doc: &Doc) {
        self.indexer
            .index_doc(self.project, path, doc)
            .await
            .unwrap();
    }
}

async fn uid(c: &Client) -> String {
    c.me().await["user"]["id"].as_str().unwrap().to_owned()
}

/// Owner and bob (member, `review`); carol has an account but is no member.
async fn setup() -> Option<Setup> {
    let s = common::start().await?;
    let owner = s.user("owner@example.org", "Olga Owner", false).await;
    let bob = s.user("bob@example.org", "Bob", false).await;
    let carol = s.user("carol@example.org", "Carol", false).await;
    let p = owner.project("Paper").await;
    let pid = p["id"].as_str().unwrap().to_owned();
    let res = owner
        .post(
            &format!("/projects/{pid}/members"),
            json!({ "email": "bob@example.org", "role": "review" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let indexer = ReviewIndexer::new(s.db.clone(), Arc::new(EventHub::new()));
    Some(Setup {
        owner_id: uid(&owner).await,
        bob_id: uid(&bob).await,
        carol_id: uid(&carol).await,
        project: Uuid::parse_str(&pid).unwrap(),
        s,
        owner,
        bob,
        carol,
        pid,
        indexer,
    })
}

/// Comment and reply notifications of `c` (not `shared`).
async fn review_notes(c: &Client) -> Vec<Value> {
    let res = c.get("/notifications").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    res.body
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["kind"] != "shared")
        .cloned()
        .collect()
}

#[tokio::test]
async fn mention_notifies_members_only_once() {
    let Some(t) = setup().await else { return };
    let doc = Doc::new();
    let text = "Please check this @Bob @Carol @Olga";
    put(
        &doc,
        "review",
        "c1",
        comment(
            "c1",
            author(&t.u(&t.owner_id), "Olga Owner"),
            text,
            &[
                &t.u(&t.bob_id),
                &t.u(&t.carol_id),
                &t.u(&t.owner_id),
                "ai:claude",
            ],
            now_ms(),
        ),
    );
    t.index("main.typ", &doc).await;

    let bob = review_notes(&t.bob).await;
    assert_eq!(bob.len(), 1, "{bob:?}");
    let n = &bob[0];
    assert_eq!(n["kind"], "mention");
    assert_eq!(n["path"], "main.typ");
    assert_eq!(n["threadId"], "c1");
    assert_eq!(n["excerpt"], text);
    assert_eq!(n["projectId"], t.pid.as_str());
    assert_eq!(n["projectName"], "Paper");
    assert_eq!(n["actor"]["id"], t.owner_id.as_str());
    assert!(n["readAt"].is_null());
    assert!(review_notes(&t.carol).await.is_empty(), "non-member");
    assert!(review_notes(&t.owner).await.is_empty(), "author");

    // Saving the same doc again (and with an edited text) creates nothing new.
    t.index("main.typ", &doc).await;
    put(
        &doc,
        "review",
        "c1",
        comment(
            "c1",
            author(&t.u(&t.owner_id), "Olga Owner"),
            "edited @Bob",
            &[&t.u(&t.bob_id)],
            now_ms(),
        ),
    );
    t.index("main.typ", &doc).await;
    assert_eq!(review_notes(&t.bob).await.len(), 1);
    t.s.stop().await;
}

#[tokio::test]
async fn replies_notify_thread_author_and_earlier_repliers() {
    let Some(t) = setup().await else { return };
    let dave = t.s.user("dave@example.org", "Dave", false).await;
    let dave_id = uid(&dave).await;
    t.owner
        .post(
            &format!("/projects/{}/members", t.pid),
            json!({ "email": "dave@example.org", "role": "edit" }),
        )
        .await;
    let now = now_ms();
    let doc = Doc::new();
    let olga = author(&t.u(&t.owner_id), "Olga Owner");
    let bob = author(&t.u(&t.bob_id), "Bob");
    put(
        &doc,
        "review",
        "c1",
        comment("c1", olga.clone(), "Hm?", &[], now - 3000),
    );
    t.index("main.typ", &doc).await;

    put(
        &doc,
        "replies",
        "r1",
        reply("r1", "c1", bob.clone(), "Agreed", &[], now - 2000),
    );
    t.index("main.typ", &doc).await;
    let owner = review_notes(&t.owner).await;
    assert_eq!(owner.len(), 1, "{owner:?}");
    assert_eq!(owner[0]["kind"], "reply");
    assert_eq!(owner[0]["threadId"], "c1");
    assert_eq!(owner[0]["excerpt"], "Agreed");
    assert_eq!(owner[0]["actor"]["id"], t.bob_id.as_str());
    assert!(review_notes(&t.bob).await.is_empty());

    // Dave replies and mentions Olga: Olga gets a mention (not also a reply), Bob a reply.
    put(
        &doc,
        "replies",
        "r2",
        reply(
            "r2",
            "c1",
            author(&format!("u:{dave_id}"), "Dave"),
            "@Olga see Bob",
            &[&t.u(&t.owner_id)],
            now - 1000,
        ),
    );
    // A reply by the AI to the same thread notifies the participants, without actor.
    put(
        &doc,
        "replies",
        "r3",
        reply(
            "r3",
            "c1",
            author("ai:claude", "Claude (KI)"),
            "Done.",
            &[],
            now,
        ),
    );
    t.index("main.typ", &doc).await;
    let owner = review_notes(&t.owner).await;
    let kinds: Vec<(&str, &str)> = owner
        .iter()
        .map(|n| (n["kind"].as_str().unwrap(), n["excerpt"].as_str().unwrap()))
        .collect();
    assert!(kinds.contains(&("mention", "@Olga see Bob")), "{kinds:?}");
    assert!(!kinds.contains(&("reply", "@Olga see Bob")), "{kinds:?}");
    assert!(kinds.contains(&("reply", "Done.")), "{kinds:?}");
    assert_eq!(owner.len(), 3, "{kinds:?}");
    let bob_notes = review_notes(&t.bob).await;
    assert_eq!(bob_notes.len(), 2, "{bob_notes:?}");
    assert!(bob_notes.iter().all(|n| n["kind"] == "reply"));
    let ai = bob_notes.iter().find(|n| n["excerpt"] == "Done.").unwrap();
    assert!(ai["actor"].is_null());
    let dave_notes = review_notes(&dave).await;
    assert_eq!(dave_notes.len(), 1, "AI reply after Dave's: {dave_notes:?}");

    // Again: no duplicates.
    t.index("main.typ", &doc).await;
    assert_eq!(review_notes(&t.owner).await.len(), 3);
    assert_eq!(review_notes(&t.bob).await.len(), 2);
    t.s.stop().await;
}

#[tokio::test]
async fn old_messages_on_first_index_do_not_notify() {
    let Some(t) = setup().await else { return };
    let old = now_ms() - 60 * 60 * 1000;
    let doc = Doc::new();
    put(
        &doc,
        "review",
        "c1",
        comment(
            "c1",
            author(&t.u(&t.owner_id), "Olga Owner"),
            "@Bob old",
            &[&t.u(&t.bob_id)],
            old,
        ),
    );
    put(
        &doc,
        "replies",
        "r1",
        reply(
            "r1",
            "c1",
            author(&t.u(&t.bob_id), "Bob"),
            "old reply",
            &[],
            old + 1,
        ),
    );
    t.index("main.typ", &doc).await;
    assert!(review_notes(&t.bob).await.is_empty());
    assert!(review_notes(&t.owner).await.is_empty());
    let res = t.owner.get(&format!("/projects/{}/threads", t.pid)).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body.as_array().unwrap().len(), 1);
    assert_eq!(res.body[0]["replyCount"], 1);
    t.s.stop().await;
}

#[tokio::test]
async fn threads_route_filters_and_follows_the_doc() {
    let Some(t) = setup().await else { return };
    let now = now_ms();
    let olga = author(&t.u(&t.owner_id), "Olga Owner");
    let main = Doc::new();
    put(
        &main,
        "review",
        "open1",
        comment("open1", olga.clone(), "first", &[], now - 5000),
    );
    let mut resolved = comment("done1", olga.clone(), "second", &[], now - 4000);
    resolved["resolved"] = json!(true);
    resolved["resolvedAt"] = json!(now - 100);
    resolved["resolvedBy"] = author(&t.u(&t.bob_id), "Bob");
    put(&main, "review", "done1", resolved);
    // Not a comment: ignored.
    put(
        &main,
        "review",
        "ins1",
        json!({ "id": "ins1", "kind": "insert", "author": olga, "time": now, "start": null, "end": null }),
    );
    put(
        &main,
        "replies",
        "r1",
        reply("r1", "open1", olga.clone(), "more", &[], now - 50),
    );
    // Orphan reply: ignored.
    put(
        &main,
        "replies",
        "r9",
        reply("r9", "gone", olga.clone(), "x", &[], now),
    );
    t.index("main.typ", &main).await;
    let chapter = Doc::new();
    put(
        &chapter,
        "review",
        "ai1",
        comment(
            "ai1",
            author("ai:claude", "Claude (KI)"),
            "AI note",
            &[],
            now - 3000,
        ),
    );
    t.index("ch/one.typ", &chapter).await;

    let list = |q: &'static str| {
        let c = t.bob.clone();
        let pid = t.pid.clone();
        async move {
            let res = c.get(&format!("/projects/{pid}/threads{q}")).await;
            assert_eq!(res.status, StatusCode::OK, "{}", res.body);
            res.body
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        }
    };
    // Newest activity first; default is open.
    assert_eq!(list("").await, ["open1", "ai1"]);
    assert_eq!(list("?status=open").await, ["open1", "ai1"]);
    assert_eq!(list("?status=resolved").await, ["done1"]);
    assert_eq!(list("?status=all").await, ["open1", "done1", "ai1"]);
    assert_eq!(list("?status=all&path=main.typ").await, ["open1", "done1"]);
    assert_eq!(list("?path=ch/one.typ").await, ["ai1"]);
    let bad = t
        .bob
        .get(&format!("/projects/{}/threads?status=x", t.pid))
        .await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);

    let res = t
        .bob
        .get(&format!("/projects/{}/threads?status=all", t.pid))
        .await;
    let all = res.body.as_array().unwrap();
    let done = &all[1];
    assert_eq!(done["resolvedAt"], now - 100);
    assert_eq!(done["resolvedBy"]["id"], t.bob_id.as_str());
    assert_eq!(done["author"]["name"], "Olga Owner");
    assert_eq!(done["author"]["email"], "owner@example.org");
    assert_eq!(done["quote"], "the quoted words");
    assert_eq!(done["text"], "second");
    let open = &all[0];
    assert_eq!(open["replyCount"], 1);
    assert_eq!(open["lastActivity"], now - 50);
    assert_eq!(open["createdAt"], now - 5000);
    assert!(open["resolvedBy"].is_null());
    let ai = &all[2];
    assert_eq!(ai["author"]["id"], Uuid::nil().to_string());
    assert_eq!(ai["author"]["name"], "Claude (KI)");

    // Removing items from the doc removes them from the index (only for that file).
    remove(&main, "review", "done1");
    remove(&main, "replies", "r1");
    t.index("main.typ", &main).await;
    assert_eq!(list("?status=all").await, ["ai1", "open1"]);
    let res = t
        .bob
        .get(&format!("/projects/{}/threads?path=main.typ", t.pid))
        .await;
    assert_eq!(res.body[0]["replyCount"], 0);

    // Non-members get 404.
    let res = t.carol.get(&format!("/projects/{}/threads", t.pid)).await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);
    t.s.stop().await;
}

#[tokio::test]
async fn doc_saved_indexes_in_the_background() {
    let Some(t) = setup().await else { return };
    let doc = Doc::new();
    put(
        &doc,
        "review",
        "c1",
        comment(
            "c1",
            author(&t.u(&t.owner_id), "Olga Owner"),
            "background",
            &[],
            now_ms(),
        ),
    );
    t.indexer.doc_saved(t.project, "main.typ", &doc);
    let mut found = false;
    for _ in 0..50 {
        let res = t.owner.get(&format!("/projects/{}/threads", t.pid)).await;
        if res.body.as_array().is_some_and(|a| a.len() == 1) {
            found = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(found);
    t.s.stop().await;
}

#[test]
fn excerpts_are_short() {
    assert_eq!(excerpt("  a\n b  "), "a b");
    let long = "x".repeat(300);
    let e = excerpt(&long);
    assert_eq!(e.chars().count(), 140);
    assert!(e.ends_with('…'));
}
