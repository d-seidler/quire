//! Files over REST: read, write, mkdir, rename, trash, upload; roles, paths and size limits.

mod common;

use common::{Ws, WsAuth};
use reqwest::multipart::{Form, Part};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

fn paths(tree: &Value) -> Vec<String> {
    tree.as_array()
        .unwrap()
        .iter()
        .map(|e| e["path"].as_str().unwrap().to_owned())
        .collect()
}

async fn size_bytes(c: &common::Client, pid: &str) -> i64 {
    c.get(&format!("/projects/{pid}")).await.body["sizeBytes"]
        .as_i64()
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn read_write_and_fs_operations_with_roles() {
    let Some(s) = common::start().await else {
        return;
    };
    let a = s.user("a@example.org", "Anna", false).await;
    let r = s.user("r@example.org", "Rita", false).await;
    let x = s.user("x@example.org", "Xaver", false).await;
    let pid = a.project("Doc").await["id"].as_str().unwrap().to_owned();
    a.add_member(&pid, "r@example.org", "review").await;
    let base = format!("/projects/{pid}");

    // Read.
    let tree = a.get(&format!("{base}/files")).await;
    assert_eq!(tree.status, StatusCode::OK);
    assert_eq!(paths(&tree.body), vec!["main.typ"]);
    let (status, body) = r
        .raw(Method::GET, &format!("{base}/file?path=main.typ"), vec![])
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"= Doc\n\n");
    assert_eq!(
        x.get(&format!("{base}/files")).await.status,
        StatusCode::NOT_FOUND
    );
    let (status, _) = a
        .raw(Method::GET, &format!("{base}/file?path=fehlt.typ"), vec![])
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Path traversal and the server folder.
    for bad in [
        "../x",
        "a/../../x",
        ".quire/collab/project.ydoc",
        "/etc/passwd",
        "a//b",
    ] {
        let (status, _) = a
            .raw(
                Method::GET,
                &format!("{base}/file?path={}", bad.replace('/', "%2F")),
                vec![],
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
        let (status, _) = a
            .raw(
                Method::PUT,
                &format!("{base}/file?path={}", bad.replace('/', "%2F")),
                b"x".to_vec(),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let res = a
        .post(
            &format!("{base}/fs/rename"),
            json!({ "from": "main.typ", "to": "../x.typ" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);

    // Write: edit+ only.
    let (status, _) = r
        .raw(
            Method::PUT,
            &format!("{base}/file?path=b.typ"),
            b"b".to_vec(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = a
        .raw(
            Method::PUT,
            &format!("{base}/file?path=kapitel/b.typ"),
            b"Kapitel B".to_vec(),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(s.file(&pid, "kapitel/b.typ").as_deref(), Some("Kapitel B"));
    assert_eq!(size_bytes(&a, &pid).await, 7 + 9);

    // mkdir, rename, trash.
    let res = r
        .post(&format!("{base}/fs/mkdir"), json!({ "path": "bilder" }))
        .await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);
    let res = a
        .post(&format!("{base}/fs/mkdir"), json!({ "path": "bilder" }))
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let res = a
        .post(&format!("{base}/fs/mkdir"), json!({ "path": "bilder" }))
        .await;
    assert_eq!(res.status, StatusCode::CONFLICT);
    let res = a
        .post(
            &format!("{base}/fs/rename"),
            json!({ "from": "kapitel/b.typ", "to": "bilder/c.typ" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let res = a
        .post(
            &format!("{base}/fs/rename"),
            json!({ "from": "fehlt.typ", "to": "y.typ" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);
    let res = a
        .post(
            &format!("{base}/fs/rename"),
            json!({ "from": "main.typ", "to": "bilder/c.typ" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::CONFLICT);
    let res = a
        .post(&format!("{base}/fs/trash"), json!({ "path": "kapitel" }))
        .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let tree = a.get(&format!("{base}/files")).await;
    assert_eq!(
        paths(&tree.body),
        vec!["bilder", "bilder/c.typ", "main.typ"]
    );
    s.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fs_operations_keep_the_live_tree_current() {
    let Some(s) = common::start().await else {
        return;
    };
    let a = s.user("a@example.org", "Anna", false).await;
    let token = a.token().await;
    let pid = a.project("Doc").await["id"].as_str().unwrap().to_owned();
    let base = format!("/projects/{pid}");
    let mut project = Ws::connect(&s.ws_url(&pid, "project"), WsAuth::Token(&token))
        .await
        .unwrap();
    assert!(project.wait(|w| tree_has(w, "main.typ")).await);

    let res = a
        .post(&format!("{base}/fs/mkdir"), json!({ "path": "bilder" }))
        .await;
    assert_eq!(res.status, StatusCode::OK);
    assert!(project.wait(|w| tree_has(w, "bilder")).await);
    let res = a
        .post(
            &format!("{base}/fs/rename"),
            json!({ "from": "main.typ", "to": "bilder/haupt.typ" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::OK);
    assert!(
        project
            .wait(|w| tree_has(w, "bilder/haupt.typ") && !tree_has(w, "main.typ"))
            .await
    );
    let res = a
        .post(&format!("{base}/fs/trash"), json!({ "path": "bilder" }))
        .await;
    assert_eq!(res.status, StatusCode::OK);
    assert!(project.wait(|w| !tree_has(w, "bilder")).await);
    s.stop().await;
}

fn tree_has(w: &Ws, path: &str) -> bool {
    use yrs::{Map, Transact};
    let tree = w.doc.get_or_insert_map("tree");
    tree.get(&w.doc.transact(), path).is_some()
}

async fn upload(
    c: &common::Client,
    pid: &str,
    dir: &str,
    files: &[(&str, Vec<u8>)],
) -> common::Res {
    let mut form = Form::new().text("dir", dir.to_owned());
    for (name, data) in files {
        form = form.part(
            "file",
            Part::bytes(data.clone()).file_name(name.to_string()),
        );
    }
    c.multipart(&format!("/projects/{pid}/upload"), form).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn upload_and_size_limits() {
    let Some(s) = common::start_with(|c| {
        c.limits.max_file_bytes = 100;
        c.limits.max_upload_bytes = 150;
        c.limits.max_project_bytes = 220;
    })
    .await
    else {
        return;
    };
    let a = s.user("a@example.org", "Anna", false).await;
    let r = s.user("r@example.org", "Rita", false).await;
    let pid = a.project("Doc").await["id"].as_str().unwrap().to_owned();
    a.add_member(&pid, "r@example.org", "read").await;
    let base = format!("/projects/{pid}");

    let res = upload(
        &a,
        &pid,
        "bilder",
        &[("a.png", vec![1; 40]), ("b.png", vec![2; 50])],
    )
    .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(
        paths(&res.body),
        vec!["bilder", "bilder/a.png", "bilder/b.png", "main.typ"]
    );
    assert_eq!(s.file(&pid, "bilder/b.png").map(|t| t.len()), Some(50));
    assert_eq!(size_bytes(&a, &pid).await, 7 + 90);

    let res = upload(&r, &pid, "", &[("c.png", vec![1; 10])]).await;
    assert_eq!(res.status, StatusCode::FORBIDDEN);
    let res = upload(&a, &pid, "../x", &[("c.png", vec![1; 10])]).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    let res = upload(&a, &pid, "", &[("..", vec![1; 10])]).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);

    // Per file, per upload, per project.
    let res = upload(&a, &pid, "", &[("gross.png", vec![1; 101])]).await;
    assert_eq!(res.status, StatusCode::PAYLOAD_TOO_LARGE, "{}", res.body);
    assert_eq!(res.code(), "too_large");
    let res = upload(
        &a,
        &pid,
        "",
        &[("c.png", vec![1; 80]), ("d.png", vec![1; 80])],
    )
    .await;
    assert_eq!(res.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(s.file(&pid, "c.png"), None, "nothing written");
    let (status, _) = a
        .raw(
            Method::PUT,
            &format!("{base}/file?path=gross.bin"),
            vec![0; 101],
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    let (status, _) = a
        .raw(
            Method::PUT,
            &format!("{base}/file?path=e.bin"),
            vec![0; 100],
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = a
        .raw(Method::PUT, &format!("{base}/file?path=f.bin"), vec![0; 30])
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "project limit");
    // Overwriting counts the new size only.
    let (status, _) = a
        .raw(Method::PUT, &format!("{base}/file?path=e.bin"), vec![0; 90])
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(size_bytes(&a, &pid).await, 7 + 90 + 90);
    s.stop().await;
}
