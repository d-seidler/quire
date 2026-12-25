//! Imports through the same plan used by the CLI and reads the project over the hosted API.

mod common;

use std::fs;
use std::sync::Arc;

use common::{Ws, WsAuth};
use quire_server::import::Plan;
use quire_server::storage::DiskBlobStore;
use reqwest::{Method, StatusCode};
use serde_json::json;
use yrs::{Any, Doc, Map, ReadTxn, StateVector, Text, Transact};

#[tokio::test]
async fn imports_files_room_reviews_and_history() {
    let Some(server) = common::start().await else {
        return;
    };
    let owner = server.user("owner@example.org", "Owner", false).await;
    let owner_id = owner.me().await["user"]["id"].as_str().unwrap().to_owned();
    let source = tempfile::tempdir().unwrap();
    let root = source.path();
    let collab = root.join(".quire/collab/chapters");
    fs::create_dir_all(&collab).unwrap();
    fs::create_dir(root.join("chapters")).unwrap();
    fs::write(root.join("chapters/paper.typ"), "= First\n").unwrap();
    let history = quire_collab::History::open(root, &root.join(".quire/history.git")).unwrap();
    let first = history
        .snapshot("First", &["Local author".into()])
        .unwrap()
        .unwrap();
    let text = "= Imported paper\n";
    fs::write(root.join("chapters/paper.typ"), text).unwrap();
    fs::write(root.join("asset.bin"), [0, 1, 255]).unwrap();
    let second = history
        .snapshot("Second", &["Local author".into()])
        .unwrap()
        .unwrap();
    let doc = Doc::new();
    let ytext = doc.get_or_insert_text("text");
    let review = doc.get_or_insert_map("review");
    let now = quire_server::db::ms(time::OffsetDateTime::now_utc());
    {
        let mut txn = doc.transact_mut();
        ytext.insert(&mut txn, 0, "= Earlier room text\n");
        review.insert(
            &mut txn,
            "imported-comment",
            Any::from_json(
                &json!({
                    "kind": "comment",
                    "author": { "id": "local", "name": "Local author", "color": "#123456" },
                    "text": "Check the title",
                    "quote": "Imported paper",
                    "time": now,
                    "mentions": [format!("u:{owner_id}")],
                })
                .to_string(),
            )
            .unwrap(),
        );
        review.insert(
            &mut txn,
            "imported-suggestion",
            Any::from_json(r#"{"kind":"suggestion","text":"Revised title"}"#).unwrap(),
        );
    }
    let state = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    fs::write(collab.join("paper.typ.ydoc"), &state).unwrap();
    let limits = &server.config.limits;
    let store = Arc::new(DiskBlobStore::new(server.data.path()));
    let plan = Plan::scan(root, Some("Imported"), None, limits).unwrap();
    let (id, _) = plan
        .execute(&server.db, store, "OWNER@example.org", limits)
        .await
        .unwrap();
    assert_eq!(
        fs::read(server.data.path().join(format!(
            "projects/{id}/.quire/collab/chapters/paper.typ.ydoc"
        )))
        .unwrap(),
        state,
    );
    let project = format!("/projects/{id}");
    let response = owner.get(&project).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body["name"], "Imported");
    assert_eq!(response.body["mainFile"], "chapters/paper.typ");
    for (path, expected) in [
        ("chapters/paper.typ", text.as_bytes()),
        ("asset.bin", &[0, 1, 255]),
    ] {
        let (status, body) = owner
            .raw(Method::GET, &format!("{project}/file?path={path}"), vec![])
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, expected);
    }

    // The threads route already knows about the comment before the room opens.
    let response = owner.get(&format!("{project}/threads")).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body[0]["id"], "imported-comment");
    assert_eq!(response.body[0]["text"], "Check the title");
    assert_eq!(response.body[0]["author"]["name"], "Local author");
    assert_eq!(
        response.body[0]["author"]["id"],
        uuid::Uuid::nil().to_string()
    );
    assert_eq!(owner.get("/notifications").await.body, json!([]));

    let token = owner.token().await;
    let mut room = Ws::connect(
        &server.ws_url(&id.to_string(), "file:chapters/paper.typ"),
        WsAuth::Token(&token),
    )
    .await
    .unwrap();
    assert!(room.wait(|room| room.text() == text).await);

    let response = owner.get(&format!("{project}/history")).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body[0]["rev"], second.rev);
    assert_eq!(response.body[1]["rev"], first.rev);
    let audit: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE project_id = $1 AND action = 'project.import'",
    )
    .bind(id)
    .fetch_one(&server.db)
    .await
    .unwrap();
    assert_eq!(audit, 1);
    drop(room);
    server.stop().await;
}

#[tokio::test]
async fn rejects_unknown_owner_and_exhausted_quota() {
    let Some(server) = common::start_with(|config| config.limits.max_projects_per_user = 1).await
    else {
        return;
    };
    let owner = server.user("owner@example.org", "Owner", false).await;
    let source = tempfile::tempdir().unwrap();
    fs::write(source.path().join("main.typ"), "= Paper").unwrap();
    let limits = &server.config.limits;
    let store = Arc::new(DiskBlobStore::new(server.data.path()));
    let plan = || Plan::scan(source.path(), Some("Paper"), None, limits).unwrap();
    let error = plan()
        .execute(&server.db, store.clone(), "missing@example.org", limits)
        .await
        .unwrap_err();
    assert!(error.contains("owner account not found"));
    owner.project("Existing").await;
    let error = plan()
        .execute(&server.db, store, "owner@example.org", limits)
        .await
        .unwrap_err();
    assert!(error.contains("project limit reached"));
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM projects")
        .fetch_one(&server.db)
        .await
        .unwrap();
    assert_eq!(count, 1);
    server.stop().await;
}
