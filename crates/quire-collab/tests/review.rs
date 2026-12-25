//! Review permissions and comment authors enforced in `file:` rooms (S-13, S-14): two real yrs
//! clients per room, one per role, with allowed and refused changes; refused changes are undone
//! for everybody.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::*;
use quire_collab::{DocObserver, HubOptions, Writers};
use serde_json::{Value, json};
use yrs::sync::{Message, SyncMessage};
use yrs::{
    Any, Assoc, IndexedSequence, Map, MapRef, ReadTxn, Text, TextRef, Transact, TransactionMut,
};

const MAIN: &str = "file:main.typ";
const START: &str = "Hallo Welt";
const REV: &str = "u:rev";
const ED: &str = "u:ed";
const AI: &str = "ai:claude";

fn user(id: &str) -> Value {
    let kind = if id.starts_with("ai:") { "ai" } else { "human" };
    json!({ "id": id, "name": id, "color": "#123456", "kind": kind })
}

fn pos(text: &TextRef, txn: &impl ReadTxn, index: u32, assoc: Assoc) -> Value {
    serde_json::to_value(text.sticky_index(txn, index, assoc).unwrap()).unwrap()
}

fn put(map: &MapRef, txn: &mut TransactionMut, key: &str, v: Value) {
    map.insert(txn, key, Any::from_json(&v.to_string()).unwrap());
}

/// Insert suggestion over `[from, to)` (as `record` of the client writes it).
fn insert_item(
    text: &TextRef,
    txn: &impl ReadTxn,
    id: &str,
    by: &str,
    from: u32,
    to: u32,
) -> Value {
    json!({
        "id": id, "kind": "insert", "author": user(by), "time": 1,
        "start": pos(text, txn, from, Assoc::After), "end": pos(text, txn, to, Assoc::Before),
    })
}

fn delete_item(
    text: &TextRef,
    txn: &impl ReadTxn,
    id: &str,
    by: &str,
    at: u32,
    removed: &str,
) -> Value {
    json!({
        "id": id, "kind": "delete", "author": user(by), "time": 1,
        "at": pos(text, txn, at, Assoc::Before), "text": removed,
    })
}

fn comment(text: &TextRef, txn: &impl ReadTxn, id: &str, by: &str, body: &str) -> Value {
    json!({
        "id": id, "kind": "comment", "author": user(by), "time": 1,
        "start": pos(text, txn, 0, Assoc::After), "end": pos(text, txn, 5, Assoc::Before),
        "text": body, "quote": "Hallo", "resolved": false,
    })
}

fn reply(id: &str, parent: &str, by: &str, body: &str) -> Value {
    json!({ "id": id, "parent": parent, "author": user(by), "time": 1, "text": body })
}

/// Runs `f` in one transaction of the client's doc and sends the update.
fn change(c: &mut Client, f: impl FnOnce(&mut TransactionMut, &TextRef, &MapRef, &MapRef)) {
    let text = c.doc.get_or_insert_text("text");
    let review = c.doc.get_or_insert_map("review");
    let replies = c.doc.get_or_insert_map("replies");
    let update = {
        let mut txn = c.doc.transact_mut();
        f(&mut txn, &text, &review, &replies);
        txn.encode_update_v1()
    };
    c.send(Message::Sync(SyncMessage::Update(update)));
}

fn get(c: &Client, map: &str, key: &str) -> Option<Value> {
    match c.entry(map, key)? {
        yrs::Out::Any(a) => serde_json::to_value(a).ok(),
        _ => None,
    }
}

/// Text and both maps as one comparable string.
fn state(c: &Client) -> String {
    let text = c.doc.get_or_insert_text("text");
    let maps = [
        ("review", c.doc.get_or_insert_map("review")),
        ("replies", c.doc.get_or_insert_map("replies")),
    ];
    let txn = c.doc.transact();
    let mut out = text.get_string(&txn);
    for (name, map) in maps {
        let mut entries: Vec<String> = map
            .iter(&txn)
            .map(|(k, v)| {
                // serde_json orders object keys; `Any::Map` does not.
                let v = match v {
                    yrs::Out::Any(a) => serde_json::to_value(a).unwrap_or_default(),
                    _ => Value::Null,
                };
                format!("{name}/{k}={v}")
            })
            .collect();
        entries.sort();
        out.push('\n');
        out.push_str(&entries.join("\n"));
    }
    out
}

use yrs::GetString;

/// Pumps both clients until they hold the same state and `cond` holds for `a` (max 5 s).
fn converge(a: &mut Client, b: &mut Client, cond: impl Fn(&Client) -> bool) -> bool {
    for _ in 0..250 {
        a.pump(Duration::from_millis(10));
        b.pump(Duration::from_millis(10));
        if state(a) == state(b) && cond(a) {
            return true;
        }
    }
    false
}

fn pair(addr: std::net::SocketAddr, a: (&str, &str), b: (&str, &str)) -> (Client, Client) {
    let mut x = Client::connect_as(addr, MAIN, a.0, a.1).unwrap();
    let mut y = Client::connect_as(addr, MAIN, b.0, b.1).unwrap();
    assert!(x.wait(|c| c.text() == START));
    assert!(y.wait(|c| c.text() == START));
    (x, y)
}

#[test]
fn reviewer_suggests_and_withdraws() {
    let dir = project(&[("main.typ", START)]);
    let root = root_of(&dir);
    let server = start(&root);
    let (mut rev, mut ed) = pair(server.addr(), ("review", REV), ("edit", ED));

    // The browser sends the text change and the item describing it as two updates: the text is
    // held back until the item arrives.
    change(&mut rev, |txn, text, _, _| text.insert(txn, 5, " schöne"));
    ed.pump(Duration::from_millis(300));
    assert_eq!(ed.text(), START, "held until described");
    change(&mut rev, |txn, text, review, _| {
        let item = insert_item(text, txn, "i1", REV, 5, 12);
        put(review, txn, "i1", item);
    });
    assert!(ed.wait(|c| c.text() == "Hallo schöne Welt" && get(c, "review", "i1").is_some()));

    // Delete suggestion: the removed text is recorded by an own delete item.
    change(&mut rev, |txn, text, _, _| text.remove_range(txn, 13, 4));
    change(&mut rev, |txn, text, review, _| {
        let item = delete_item(text, txn, "d1", REV, 13, "Welt");
        put(review, txn, "d1", item);
    });
    assert!(ed.wait(|c| c.text() == "Hallo schöne " && get(c, "review", "d1").is_some()));

    // An AI suggestion made through the reviewer's connection, in one update.
    change(&mut rev, |txn, text, review, _| {
        text.insert(txn, 13, "!");
        let item = insert_item(text, txn, "a1", AI, 13, 14);
        put(review, txn, "a1", item);
    });
    assert!(ed.wait(|c| c.text() == "Hallo schöne !" && get(c, "review", "a1").is_some()));

    // Shrinking an own suggestion needs no item.
    change(&mut rev, |txn, text, _, _| text.remove_range(txn, 9, 1));
    assert!(ed.wait(|c| c.text() == "Hallo schne !"));

    // Rejecting own suggestions: the inserted text goes, the deleted text comes back.
    change(&mut rev, |txn, text, review, _| {
        text.remove_range(txn, 5, 6);
        review.remove(txn, "i1");
    });
    assert!(ed.wait(|c| c.text() == "Hallo !" && get(c, "review", "i1").is_none()));
    change(&mut rev, |txn, text, review, _| {
        text.insert(txn, 6, "Welt");
        review.remove(txn, "d1");
    });
    assert!(ed.wait(|c| c.text() == "Hallo Welt!" && get(c, "review", "d1").is_none()));

    assert!(converge(&mut rev, &mut ed, |c| c.text() == "Hallo Welt!"));
    assert_eq!(
        server.hub.live_text("main.typ").as_deref(),
        Some("Hallo Welt!")
    );
    assert!(eventually(|| read(&root, "main.typ") == "Hallo Welt!"));
}

#[test]
fn reviewer_refusals_are_undone_for_everybody() {
    let dir = project(&[("main.typ", START)]);
    let root = root_of(&dir);
    let server = start(&root);
    let (mut rev, mut ed) = pair(server.addr(), ("review", REV), ("edit", ED));
    // The editor's own suggestion "X".
    change(&mut ed, |txn, text, review, _| {
        text.insert(txn, 0, "X");
        let item = insert_item(text, txn, "e1", ED, 0, 1);
        put(review, txn, "e1", item);
    });
    let base = "XHallo Welt";
    assert!(rev.wait(|c| c.text() == base && get(c, "review", "e1").is_some()));
    let unchanged = |c: &Client| c.text() == base && get(c, "review", "e1").is_some();

    // A plain insert that nothing describes: never broadcast, undone after the hold limit.
    change(&mut rev, |txn, text, _, _| text.insert(txn, 11, " NEIN"));
    ed.pump(Duration::from_millis(500));
    assert_eq!(ed.text(), base);
    assert!(rev.wait(|c| c.text() == base), "undone: {}", rev.text());
    assert!(converge(&mut rev, &mut ed, unchanged));

    // A plain delete followed by something else (a comment): both undone at once.
    change(&mut rev, |txn, text, _, _| text.remove_range(txn, 7, 4));
    change(&mut rev, |txn, text, review, _| {
        let c = comment(text, txn, "c1", REV, "ok?");
        put(review, txn, "c1", c);
    });
    assert!(converge(&mut rev, &mut ed, |c| unchanged(c)
        && get(c, "review", "c1").is_none()));

    // A delete item that records other text than was removed.
    change(&mut rev, |txn, text, review, _| {
        text.remove_range(txn, 1, 5);
        let item = delete_item(text, txn, "d1", REV, 1, "Hxllo");
        put(review, txn, "d1", item);
    });
    assert!(converge(&mut rev, &mut ed, |c| unchanged(c)
        && get(c, "review", "d1").is_none()));

    // Accepting or rejecting the editor's suggestion.
    change(&mut rev, |txn, _, review, _| {
        review.remove(txn, "e1");
    });
    assert!(converge(&mut rev, &mut ed, unchanged));
    change(&mut rev, |txn, text, review, _| {
        text.remove_range(txn, 0, 1);
        review.remove(txn, "e1");
    });
    assert!(converge(&mut rev, &mut ed, unchanged));

    // Rewriting the editor's item.
    change(&mut rev, |txn, text, review, _| {
        let item = insert_item(text, txn, "e1", REV, 0, 1);
        put(review, txn, "e1", item);
    });
    assert!(converge(&mut rev, &mut ed, |c| {
        unchanged(c) && get(c, "review", "e1").unwrap()["author"]["id"] == ED
    }));

    // An own insert item stretched over existing text (rejecting it would delete that text).
    change(&mut rev, |txn, text, review, _| {
        let item = insert_item(text, txn, "i2", REV, 1, 6);
        put(review, txn, "i2", item);
    });
    assert!(converge(&mut rev, &mut ed, |c| unchanged(c)
        && get(c, "review", "i2").is_none()));

    // Accepting an own suggestion.
    change(&mut rev, |txn, text, review, _| {
        text.insert(txn, 11, "!");
        let item = insert_item(text, txn, "i3", REV, 11, 12);
        put(review, txn, "i3", item);
    });
    assert!(ed.wait(|c| c.text() == "XHallo Welt!"));
    change(&mut rev, |txn, _, review, _| {
        review.remove(txn, "i3");
    });
    assert!(converge(&mut rev, &mut ed, |c| get(c, "review", "i3").is_some()));
    assert_eq!(
        server.hub.live_text("main.typ").as_deref(),
        Some("XHallo Welt!")
    );
}

#[test]
fn reviewer_comments_and_replies() {
    let dir = project(&[("main.typ", START)]);
    let root = root_of(&dir);
    let server = start(&root);
    let (mut rev, mut ed) = pair(server.addr(), ("review", REV), ("edit", ED));
    change(&mut ed, |txn, text, review, _| {
        let c = comment(text, txn, "ce", ED, "Editor");
        put(review, txn, "ce", c);
    });
    assert!(rev.wait(|c| get(c, "review", "ce").is_some()));

    // Own comment: add and edit.
    change(&mut rev, |txn, text, review, _| {
        let c = comment(text, txn, "cr", REV, "Reviewer");
        put(review, txn, "cr", c);
    });
    assert!(ed.wait(|c| get(c, "review", "cr").is_some()));
    let mut cr = get(&rev, "review", "cr").unwrap();
    cr["text"] = "Reviewer, edited".into();
    cr["edited"] = 2.into();
    change(&mut rev, |txn, _, review, _| {
        put(review, txn, "cr", cr.clone())
    });
    assert!(ed.wait(|c| get(c, "review", "cr").unwrap()["text"] == "Reviewer, edited"));

    // Refused: a comment as someone else, editing someone else's comment.
    change(&mut rev, |txn, text, review, _| {
        let c = comment(text, txn, "forged", ED, "not me");
        put(review, txn, "forged", c);
    });
    assert!(converge(&mut rev, &mut ed, |c| get(c, "review", "forged").is_none()));
    let mut ce = get(&rev, "review", "ce").unwrap();
    ce["text"] = "changed by the reviewer".into();
    change(&mut rev, |txn, _, review, _| {
        put(review, txn, "ce", ce.clone())
    });
    assert!(converge(&mut rev, &mut ed, |c| {
        get(c, "review", "ce").unwrap()["text"] == "Editor"
    }));

    // Resolving any comment as oneself; reopening; not as someone else.
    let mut ce = get(&rev, "review", "ce").unwrap();
    ce["resolved"] = true.into();
    ce["resolvedBy"] = user(REV);
    ce["resolvedAt"] = 3.into();
    change(&mut rev, |txn, _, review, _| {
        put(review, txn, "ce", ce.clone())
    });
    assert!(ed.wait(|c| get(c, "review", "ce").unwrap()["resolved"] == true));
    let mut open = get(&rev, "review", "ce").unwrap();
    open["resolved"] = false.into();
    let fields = open.as_object_mut().unwrap();
    fields.remove("resolvedBy");
    fields.remove("resolvedAt");
    change(&mut rev, |txn, _, review, _| {
        put(review, txn, "ce", open.clone())
    });
    assert!(ed.wait(|c| get(c, "review", "ce").unwrap()["resolved"] == false));
    let mut ce = get(&rev, "review", "ce").unwrap();
    ce["resolved"] = true.into();
    ce["resolvedBy"] = user(ED);
    change(&mut rev, |txn, _, review, _| {
        put(review, txn, "ce", ce.clone())
    });
    assert!(converge(&mut rev, &mut ed, |c| {
        get(c, "review", "ce").unwrap()["resolved"] == false
    }));

    // Replies: own ones; not as someone else, not editing or deleting someone else's.
    change(&mut ed, |txn, _, _, replies| {
        put(replies, txn, "re", reply("re", "cr", ED, "Hm"))
    });
    change(&mut rev, |txn, _, _, replies| {
        put(replies, txn, "rr", reply("rr", "ce", REV, "Ja"))
    });
    assert!(converge(&mut rev, &mut ed, |c| {
        get(c, "replies", "re").is_some() && get(c, "replies", "rr").is_some()
    }));
    change(&mut rev, |txn, _, _, replies| {
        put(replies, txn, "rf", reply("rf", "ce", ED, "x"))
    });
    change(&mut rev, |txn, _, _, replies| {
        put(replies, txn, "re", reply("re", "cr", ED, "Hmm"))
    });
    change(&mut rev, |txn, _, _, replies| {
        replies.remove(txn, "rr");
    });
    assert!(converge(&mut rev, &mut ed, |c| {
        get(c, "replies", "rf").is_none()
            && get(c, "replies", "re").unwrap()["text"] == "Hm"
            && get(c, "replies", "rr").is_none()
    }));
    change(&mut rev, |txn, _, _, replies| {
        replies.remove(txn, "re");
    });
    assert!(converge(&mut rev, &mut ed, |c| get(c, "replies", "re").is_some()));

    // Deleting someone else's comment: refused; the own thread with all its replies: allowed.
    change(&mut rev, |txn, _, review, _| {
        review.remove(txn, "ce");
    });
    assert!(converge(&mut rev, &mut ed, |c| get(c, "review", "ce").is_some()));
    change(&mut rev, |txn, _, review, replies| {
        review.remove(txn, "cr");
        replies.remove(txn, "re");
    });
    assert!(converge(&mut rev, &mut ed, |c| {
        get(c, "review", "cr").is_none() && get(c, "replies", "re").is_none()
    }));
    assert_eq!(server.hub.live_text("main.typ").as_deref(), Some(START));
}

#[derive(Default)]
struct Saved(Mutex<Option<Writers>>);

impl DocObserver for Saved {
    fn doc_saved(&self, _path: &str, _doc: &yrs::Doc) {}

    fn doc_saved_by(&self, _path: &str, _doc: &yrs::Doc, writers: &Writers) {
        *self.0.lock().unwrap() = Some(writers.clone());
    }
}

#[test]
fn editors_keep_authors() {
    let dir = project(&[("main.typ", START)]);
    let root = root_of(&dir);
    let saved = Arc::new(Saved::default());
    let server = common::RunningHub::start(HubOptions {
        save_delay: Duration::from_millis(50),
        observer: Some(saved.clone()),
        ..HubOptions::new(&root)
    });
    let (mut rev, mut ed) = pair(server.addr(), ("review", REV), ("edit", ED));
    change(&mut rev, |txn, text, review, _| {
        text.insert(txn, 10, "!");
        let item = insert_item(text, txn, "r1", REV, 10, 11);
        put(review, txn, "r1", item);
        let c = comment(text, txn, "rc", REV, "Reviewer");
        put(review, txn, "rc", c);
    });
    assert!(ed.wait(|c| get(c, "review", "r1").is_some() && get(c, "review", "rc").is_some()));

    // Plain text edits are fine.
    change(&mut ed, |txn, text, _, _| text.insert(txn, 0, ">"));
    assert!(rev.wait(|c| c.text() == ">Hallo Welt!"));

    // Refused: a comment as the reviewer, editing the reviewer's comment text.
    change(&mut ed, |txn, text, review, _| {
        let c = comment(text, txn, "forged", REV, "as rev");
        put(review, txn, "forged", c);
    });
    let mut rc = get(&ed, "review", "rc").unwrap();
    rc["text"] = "edited by the editor".into();
    change(&mut ed, |txn, _, review, _| {
        put(review, txn, "rc", rc.clone())
    });
    assert!(converge(&mut ed, &mut rev, |c| {
        get(c, "review", "forged").is_none()
            && get(c, "review", "rc").unwrap()["text"] == "Reviewer"
    }));

    // Allowed: resolving, an AI comment through the editor, suggestion positions, accepting,
    // deleting the reviewer's thread.
    let mut rc = get(&ed, "review", "rc").unwrap();
    rc["resolved"] = true.into();
    rc["resolvedBy"] = user(ED);
    change(&mut ed, |txn, _, review, _| {
        put(review, txn, "rc", rc.clone())
    });
    change(&mut ed, |txn, text, review, _| {
        let c = comment(text, txn, "ac", AI, "Claude");
        put(review, txn, "ac", c);
    });
    let mut r1 = get(&ed, "review", "r1").unwrap();
    change(&mut ed, |txn, text, review, _| {
        r1["start"] = pos(text, txn, 10, Assoc::After);
        put(review, txn, "r1", r1.clone());
    });
    assert!(converge(&mut ed, &mut rev, |c| {
        get(c, "review", "rc").unwrap()["resolved"] == true && get(c, "review", "ac").is_some()
    }));
    assert!(eventually(|| {
        saved.0.lock().unwrap().as_ref().is_some_and(|w| {
            w.items.get("ac").map(String::as_str) == Some(ED)
                && w.items.get("rc").map(String::as_str) == Some(REV)
                && w.resolved.get("rc").map(String::as_str) == Some(ED)
        })
    }));
    change(&mut ed, |txn, _, review, _| {
        review.remove(txn, "r1");
        review.remove(txn, "rc");
    });
    assert!(converge(&mut ed, &mut rev, |c| {
        get(c, "review", "r1").is_none() && get(c, "review", "rc").is_none()
    }));
    assert_eq!(
        server.hub.live_text("main.typ").as_deref(),
        Some(">Hallo Welt!")
    );
}

#[test]
fn readers_and_the_project_room() {
    let dir = project(&[("main.typ", START)]);
    let root = root_of(&dir);
    let server = start(&root);
    let (mut reader, mut ed) = pair(server.addr(), ("read", "u:read"), ("edit", ED));
    change(&mut reader, |txn, text, _, _| text.insert(txn, 0, "NEIN"));
    ed.pump(Duration::from_millis(300));
    assert_eq!(ed.text(), START);

    // Reviewers do not write the project room's `meta`; editors do.
    let mut rev = Client::connect_as(server.addr(), "project", "review", REV).unwrap();
    let mut owner = Client::connect_as(server.addr(), "project", "edit", ED).unwrap();
    rev.pump(Duration::from_millis(200));
    owner.pump(Duration::from_millis(200));
    rev.set_entry("meta", "main", "main.typ");
    owner.pump(Duration::from_millis(300));
    assert!(owner.entry("meta", "main").is_none());
    owner.set_entry("meta", "trackChanges", "x");
    assert!(rev.wait(|c| c.entry("meta", "trackChanges").is_some()));
}
