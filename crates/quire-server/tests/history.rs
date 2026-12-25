//! Project history: snapshot, list, version, diff, file, label, note, restore, roles, authors.

mod common;

use common::{Ws, WsAuth};
use reqwest::{Method, StatusCode};
use serde_json::json;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn snapshot_list_diff_restore() {
    let Some(s) = common::start().await else {
        return;
    };
    let a = s.user("a@example.org", "Anna", false).await;
    let r = s.user("r@example.org", "Rita", false).await;
    let v = s.user("v@example.org", "Vera", false).await;
    let x = s.user("x@example.org", "Xaver", false).await;
    let token = a.token().await;
    let pid = a.project("Doc").await["id"].as_str().unwrap().to_owned();
    a.add_member(&pid, "r@example.org", "read").await;
    a.add_member(&pid, "v@example.org", "review").await;
    let h = format!("/projects/{pid}/history");

    assert_eq!(x.get(&h).await.status, StatusCode::NOT_FOUND);
    let res = r.get(&h).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body, json!([]));

    // Anna edits live; her name becomes the author.
    let mut doc = Ws::connect(&s.ws_url(&pid, "file:main.typ"), WsAuth::Token(&token))
        .await
        .unwrap();
    assert!(doc.wait(|w| w.text() == "= Doc\n\n").await);
    doc.insert(7, "Eins").await;
    assert!(doc.wait(|w| w.text() == "= Doc\n\nEins").await);
    doc.pump(std::time::Duration::from_millis(200)).await;

    let res = v
        .post(
            &format!("{h}/note"),
            json!({ "author": "Fake", "text": "Gelesen" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let res = r
        .post(&format!("{h}/note"), json!({ "author": "", "text": "x" }))
        .await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);
    let res = v
        .post(&format!("{h}/snapshot"), json!({ "message": "nein" }))
        .await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);

    let res = a
        .post(&format!("{h}/snapshot"), json!({ "message": "Erste" }))
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let first = res.body["rev"].as_str().unwrap().to_owned();
    let authors: Vec<&str> = res.body["authors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a.as_str().unwrap())
        .collect();
    assert!(authors.contains(&"Anna"), "{authors:?}");
    assert!(authors.contains(&"Vera"), "{authors:?}");
    assert!(!authors.contains(&"Fake"), "{authors:?}");
    let message = res.body["message"].as_str().unwrap();
    assert!(
        message.contains("Erste") && message.contains("Gelesen"),
        "{message}"
    );

    // Change again, then compare with "now".
    doc.insert(0, "Zwei ").await;
    assert!(doc.wait(|w| w.text() == "Zwei = Doc\n\nEins").await);
    let res = r.get(&format!("{h}/diff?from={first}&path=main.typ")).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body[0]["path"], "main.typ");
    assert_eq!(res.body[0]["oldText"], "= Doc\n\nEins");
    assert_eq!(res.body[0]["newText"], "Zwei = Doc\n\nEins");

    let res = r.get(&format!("{h}/version?rev={first}")).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let (status, body) = r
        .raw(
            Method::GET,
            &format!("{h}/file?rev={first}&path=main.typ"),
            vec![],
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"= Doc\n\nEins");
    let (status, _) = r
        .raw(
            Method::GET,
            &format!("{h}/file?rev={first}&path=fehlt.typ"),
            vec![],
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Labels.
    let res = a
        .post(
            &format!("{h}/label"),
            json!({ "rev": first, "name": "Abgabe" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let res = r.get(&h).await;
    assert_eq!(res.body[0]["labels"], json!(["Abgabe"]));
    let res = a
        .post(
            &format!("{h}/unlabel"),
            json!({ "rev": first, "name": "Abgabe" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK);

    // Restore: snapshot of the current state, then the old text, live in the room.
    let res = r
        .post(
            &format!("{h}/restore"),
            json!({ "rev": first, "path": "main.typ" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);
    let res = a
        .post(
            &format!("{h}/restore"),
            json!({ "rev": first, "path": "main.typ" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert!(res.body["rev"].is_string(), "{}", res.body);
    assert!(doc.wait(|w| w.text() == "= Doc\n\nEins").await);
    assert_eq!(s.file(&pid, "main.typ").as_deref(), Some("= Doc\n\nEins"));
    let res = r.get(&h).await;
    assert_eq!(res.body.as_array().unwrap().len(), 2);
    s.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn automatic_snapshot_after_quiet() {
    let Some(s) = common::start_with(|c| c.history_idle_secs = 1).await else {
        return;
    };
    let a = s.user("a@example.org", "Anna", false).await;
    let token = a.token().await;
    let pid = a.project("Doc").await["id"].as_str().unwrap().to_owned();
    let mut doc = Ws::connect(&s.ws_url(&pid, "file:main.typ"), WsAuth::Token(&token))
        .await
        .unwrap();
    assert!(doc.wait(|w| w.text() == "= Doc\n\n").await);
    doc.insert(0, "Auto ").await;
    let mut versions = serde_json::Value::Null;
    for _ in 0..40 {
        doc.pump(std::time::Duration::from_millis(100)).await;
        versions = a.get(&format!("/projects/{pid}/history")).await.body;
        if versions.as_array().is_some_and(|v| !v.is_empty()) {
            break;
        }
    }
    assert_eq!(versions[0]["authors"], json!(["Anna"]), "{versions}");
    s.stop().await;
}
