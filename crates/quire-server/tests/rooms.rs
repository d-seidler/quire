//! Real-time rooms over WebSocket: auth before upgrade, live editing, roles, `meta.main`,
//! the doc listener and closing on project deletion.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{Server, Ws, WsAuth, eventually};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

/// A project of `owner` (cookie client) with `main.typ` = "= Doc\n\n".
async fn setup(s: &Server) -> (common::Client, String, String) {
    let (a, cookie) = s.user_with_cookie("a@example.org", "Anna").await;
    let pid = a.project("Doc").await["id"].as_str().unwrap().to_owned();
    (a, cookie, pid)
}

fn origin(s: &Server) -> String {
    format!("http://{}", s.addr)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_members_edit_and_see_each_other() {
    let Some(s) = common::start().await else {
        return;
    };
    let (a, cookie, pid) = setup(&s).await;
    let b = s.user("b@example.org", "Bert", false).await;
    a.add_member(&pid, "b@example.org", "edit").await;
    let b_id = b.id().await;
    let b_token = b.token().await;
    let o = origin(&s);

    let url = s.ws_url(&pid, "file:main.typ");
    let mut wa = Ws::connect(&url, WsAuth::Cookie(&cookie, Some(&o)))
        .await
        .unwrap();
    let mut wb = Ws::connect(&url, WsAuth::Token(&b_token)).await.unwrap();
    assert!(wa.wait(|w| w.text() == "= Doc\n\n").await);
    assert!(wb.wait(|w| w.text() == "= Doc\n\n").await);

    wa.insert(0, "Hallo ").await;
    assert!(wb.wait(|w| w.text() == "Hallo = Doc\n\n").await);
    let len = wb.text().encode_utf16().count() as u32;
    wb.insert(len, "Ende").await;
    assert!(wa.wait(|w| w.text() == "Hallo = Doc\n\nEnde").await);

    // The file on disk follows.
    assert!(
        eventually(|| s.file(&pid, "main.typ").as_deref() == Some("Hallo = Doc\n\nEnde")).await
    );

    // The awareness user comes from the account, not from the client.
    wb.announce(
        4242,
        r##"{"user":{"name":"Fake","color":"#000000","kind":"web"},"file":"main.typ"}"##,
    )
    .await;
    assert!(
        wa.wait(|w| w.awareness.iter().any(|j| j.contains("Bert")))
            .await
    );
    let state: Value =
        serde_json::from_str(wa.awareness.iter().find(|j| j.contains("Bert")).unwrap()).unwrap();
    assert_eq!(state["user"]["name"], "Bert");
    assert_eq!(state["user"]["id"], format!("u:{b_id}"));
    assert_eq!(state["user"]["kind"], "web");
    assert_eq!(state["file"], "main.typ");
    assert!(!wa.awareness.iter().any(|j| j.contains("Fake")));
    s.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn read_member_updates_are_dropped() {
    let Some(s) = common::start().await else {
        return;
    };
    let (a, cookie, pid) = setup(&s).await;
    let r = s.user("r@example.org", "Rita", false).await;
    a.add_member(&pid, "r@example.org", "read").await;
    let r_token = r.token().await;
    let o = origin(&s);
    let url = s.ws_url(&pid, "file:main.typ");
    let mut wa = Ws::connect(&url, WsAuth::Cookie(&cookie, Some(&o)))
        .await
        .unwrap();
    let mut wr = Ws::connect(&url, WsAuth::Token(&r_token)).await.unwrap();
    assert!(wr.wait(|w| w.text() == "= Doc\n\n").await);
    assert!(wa.wait(|w| w.text() == "= Doc\n\n").await);

    wr.insert(0, "NEIN").await;
    wa.pump(Duration::from_millis(700)).await;
    assert_eq!(wa.text(), "= Doc\n\n");
    assert_eq!(s.file(&pid, "main.typ").as_deref(), Some("= Doc\n\n"));

    // Readers still follow along (their own dropped edit stays only in their local doc).
    wa.insert(0, "Ja ").await;
    assert!(wr.wait(|w| w.text().contains("Ja ")).await);
    s.stop().await;
}

#[tokio::test]
async fn auth_is_checked_before_the_upgrade() {
    let Some(s) = common::start().await else {
        return;
    };
    let (_a, cookie, pid) = setup(&s).await;
    let outsider = s.user("x@example.org", "Xaver", false).await;
    let x_token = outsider.token().await;
    let url = s.ws_url(&pid, "file:main.typ");
    let o = origin(&s);

    assert_eq!(
        Ws::connect(&url, WsAuth::Token(&x_token)).await.err(),
        Some(404)
    );
    assert_eq!(
        Ws::connect(&url, WsAuth::Token("qt_wrong")).await.err(),
        Some(401)
    );
    assert_eq!(Ws::connect(&url, WsAuth::None).await.err(), Some(401));
    assert_eq!(
        Ws::connect(&url, WsAuth::Cookie(&cookie, Some("http://evil.example")))
            .await
            .err(),
        Some(403)
    );
    assert_eq!(
        Ws::connect(&url, WsAuth::Cookie(&cookie, None)).await.err(),
        Some(403)
    );
    let missing = s.ws_url(&Uuid::new_v4().to_string(), "project");
    assert_eq!(
        Ws::connect(&missing, WsAuth::Cookie(&cookie, Some(&o)))
            .await
            .err(),
        Some(404)
    );
    for bad in [
        "file:../x.typ",
        "file:bild.png",
        "file:.quire/x.typ",
        "lobby",
    ] {
        assert_eq!(
            Ws::connect(&s.ws_url(&pid, bad), WsAuth::Cookie(&cookie, Some(&o)))
                .await
                .err(),
            Some(400),
            "{bad}"
        );
    }
    assert!(
        Ws::connect(&url, WsAuth::Cookie(&cookie, Some(&o)))
            .await
            .is_ok()
    );
    s.stop().await;
}

#[tokio::test]
async fn sockets_per_user_are_limited() {
    let Some(s) = common::start_with(|c| c.limits.max_ws_per_user = 2).await else {
        return;
    };
    let (a, _cookie, pid) = setup(&s).await;
    let token = a.token().await;
    let url = s.ws_url(&pid, "project");
    let w1 = Ws::connect(&url, WsAuth::Token(&token)).await.unwrap();
    let _w2 = Ws::connect(&url, WsAuth::Token(&token)).await.unwrap();
    assert_eq!(
        Ws::connect(&url, WsAuth::Token(&token)).await.err(),
        Some(429)
    );
    drop(w1);
    let mut ok = false;
    for _ in 0..50 {
        if Ws::connect(&url, WsAuth::Token(&token)).await.is_ok() {
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ok, "a closed socket frees its slot");
    s.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn put_file_reaches_the_live_room_and_main_reaches_meta() {
    let Some(s) = common::start().await else {
        return;
    };
    let (a, cookie, pid) = setup(&s).await;
    let o = origin(&s);
    let mut doc = Ws::connect(
        &s.ws_url(&pid, "file:main.typ"),
        WsAuth::Cookie(&cookie, Some(&o)),
    )
    .await
    .unwrap();
    let mut project = Ws::connect(
        &s.ws_url(&pid, "project"),
        WsAuth::Cookie(&cookie, Some(&o)),
    )
    .await
    .unwrap();
    assert!(doc.wait(|w| w.text() == "= Doc\n\n").await);
    assert!(project.wait(|w| w.entry("meta", "main").is_some()).await);
    assert_eq!(project.entry("meta", "main").as_deref(), Some("main.typ"));

    let (status, _) = a
        .raw(
            Method::PUT,
            &format!("/projects/{pid}/file?path=main.typ"),
            b"= Doc\n\nNeu".to_vec(),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(doc.wait(|w| w.text() == "= Doc\n\nNeu").await);
    let (status, body) = a
        .raw(
            Method::GET,
            &format!("/projects/{pid}/file?path=main.typ"),
            vec![],
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"= Doc\n\nNeu");
    assert_eq!(s.file(&pid, "main.typ").as_deref(), Some("= Doc\n\nNeu"));

    let (status, _) = a
        .raw(
            Method::PUT,
            &format!("/projects/{pid}/file?path=kapitel.typ"),
            b"= Kapitel".to_vec(),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let res = a
        .patch(
            &format!("/projects/{pid}"),
            json!({ "mainFile": "kapitel.typ" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert!(
        project
            .wait(|w| w.entry("meta", "main").as_deref() == Some("kapitel.typ"))
            .await
    );
    s.stop().await;
}

#[derive(Default)]
struct Recorder(Mutex<Vec<(Uuid, String, String)>>);

impl quire_server::rooms::DocListener for Recorder {
    fn doc_saved(&self, project: Uuid, path: &str, doc: &yrs::Doc) {
        use yrs::{GetString, Transact};
        let text = doc.get_or_insert_text("text").get_string(&doc.transact());
        self.0
            .lock()
            .unwrap()
            .push((project, path.to_owned(), text));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn listener_hears_saves_and_deleting_closes_sockets() {
    let recorder = Arc::new(Recorder::default());
    let Some(s) = common::start_with_listener(|_| {}, Some(recorder.clone())).await else {
        return;
    };
    let (a, cookie, pid) = setup(&s).await;
    let o = origin(&s);
    let mut doc = Ws::connect(
        &s.ws_url(&pid, "file:main.typ"),
        WsAuth::Cookie(&cookie, Some(&o)),
    )
    .await
    .unwrap();
    assert!(doc.wait(|w| w.text() == "= Doc\n\n").await);
    doc.insert(0, "Gespeichert ").await;
    let project = Uuid::parse_str(&pid).unwrap();
    assert!(
        eventually(|| recorder.0.lock().unwrap().iter().any(|(p, path, text)| {
            *p == project && path == "main.typ" && text.starts_with("Gespeichert ")
        }))
        .await
    );

    let res = a.delete(&format!("/projects/{pid}")).await;
    assert_eq!(res.status, StatusCode::NO_CONTENT, "{}", res.body);
    assert!(doc.wait(|w| w.closed).await, "socket closed");
    s.stop().await;
}
