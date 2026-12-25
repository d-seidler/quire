//! ZIP export and import.

mod common;

use std::collections::BTreeMap;
use std::io::{Cursor, Read, Write};

use reqwest::StatusCode;
use reqwest::multipart::{Form, Part};
use serde_json::Value;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

fn options() -> SimpleFileOptions {
    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)
}

/// A ZIP with the given files.
fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in files {
        zip.start_file(*name, options()).unwrap();
        zip.write_all(bytes).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// All files of a ZIP by name.
fn unzip(bytes: &[u8]) -> BTreeMap<String, Vec<u8>> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
    let mut out = BTreeMap::new();
    for i in 0..archive.len() {
        let mut f = archive.by_index(i).unwrap();
        if f.is_dir() {
            continue;
        }
        let mut data = Vec::new();
        f.read_to_end(&mut data).unwrap();
        out.insert(f.name().unwrap().into_owned(), data);
    }
    out
}

async fn import(c: &common::Client, name: &str, zip: Vec<u8>) -> common::Res {
    let form = Form::new().text("name", name.to_owned()).part(
        "file",
        Part::bytes(zip)
            .file_name("project.zip")
            .mime_str("application/zip")
            .unwrap(),
    );
    c.post_multipart("/projects/import", form).await
}

async fn project_count(server: &common::Server) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM projects")
        .fetch_one(&server.db)
        .await
        .unwrap()
}

/// Project folders on disk.
fn folders(server: &common::Server) -> usize {
    std::fs::read_dir(server.data.path().join("projects"))
        .map(|d| d.count())
        .unwrap_or(0)
}

#[tokio::test]
async fn round_trip_keeps_files() {
    let Some(server) = common::start().await else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;
    let binary: Vec<u8> = (0..=255u8).cycle().take(70_000).collect();
    let files: Vec<(&str, &[u8])> = vec![
        ("main.typ", b"= Hello\n#include \"kapitel/a.typ\"\n"),
        ("kapitel/a.typ", "Grüße".as_bytes()),
        ("bilder/logo.bin", &binary),
        ("leer.txt", b""),
    ];
    let res = import(&alice, "Thesis Bär", zip_of(&files)).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["name"], "Thesis Bär");
    assert_eq!(res.body["mainFile"], "main.typ");
    assert_eq!(res.body["role"], "owner");
    let expected_size: usize = files.iter().map(|(_, b)| b.len()).sum();
    assert_eq!(res.body["sizeBytes"], expected_size as i64);
    let id = res.body["id"].as_str().unwrap().to_owned();
    // `.quire/` never leaves the server.
    let dir = server.data.path().join("projects").join(&id);
    std::fs::create_dir_all(dir.join(".quire")).unwrap();
    std::fs::write(dir.join(".quire/state"), b"secret").unwrap();

    let (status, headers, body) = alice.get_bytes(&format!("/projects/{id}/zip")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "application/zip");
    let disposition = headers["content-disposition"].to_str().unwrap();
    assert!(
        disposition.contains("filename*=UTF-8''Thesis%20B%C3%A4r.zip"),
        "{disposition}"
    );
    let exported = unzip(&body);
    let expected: BTreeMap<String, Vec<u8>> = files
        .iter()
        .map(|(n, b)| (n.to_string(), b.to_vec()))
        .collect();
    assert_eq!(exported, expected);

    // Import the export again.
    let res = import(&alice, "Copy", body).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let copy = res.body["id"].as_str().unwrap().to_owned();
    let (_, _, again) = alice.get_bytes(&format!("/projects/{copy}/zip")).await;
    assert_eq!(unzip(&again), expected);

    let audit: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE action = 'project.imported'")
            .fetch_one(&server.db)
            .await
            .unwrap();
    assert_eq!(audit, 2);

    // Non-members get 404, anonymous 401.
    let bob = server.user("bob@example.com", "Bob", false).await;
    let (status, _, _) = bob.get_bytes(&format!("/projects/{id}/zip")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = server
        .client()
        .get_bytes(&format!("/projects/{id}/zip"))
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    server.stop().await;
}

#[tokio::test]
async fn import_strips_top_folder_and_skips_junk() {
    let Some(server) = common::start().await else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;
    let zip = zip_of(&[
        ("thesis/doc.typ", b"= Doc"),
        ("thesis/parts/b.typ", b"b"),
        ("thesis/.DS_Store", b"junk"),
        ("thesis/.quire/state", b"junk"),
        ("__MACOSX/thesis/._doc.typ", b"junk"),
    ]);
    let res = import(&alice, "Stripped", zip).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["mainFile"], "doc.typ");
    let id = res.body["id"].as_str().unwrap();
    let (_, _, body) = alice.get_bytes(&format!("/projects/{id}/zip")).await;
    let names: Vec<String> = unzip(&body).into_keys().collect();
    assert_eq!(names, vec!["doc.typ", "parts/b.typ"]);

    // Two top-level .typ files: no main file.
    let res = import(&alice, "Two", zip_of(&[("a.typ", b"a"), ("b.typ", b"b")])).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(res.body["mainFile"], Value::Null);
    server.stop().await;
}

async fn assert_rejected(server: &common::Server, c: &common::Client, zip: Vec<u8>, what: &str) {
    let before = (project_count(server).await, folders(server));
    let res = import(c, "Bad", zip).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST, "{what}: {}", res.body);
    assert_eq!(res.code(), "invalid", "{what}");
    assert_eq!(
        (project_count(server).await, folders(server)),
        before,
        "{what}: project left behind"
    );
}

#[tokio::test]
async fn import_rejects_bad_archives() {
    let Some(server) = common::start_with(|c| c.limits.max_project_bytes = 1 << 20).await else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;

    assert_rejected(&server, &alice, b"not a zip at all".to_vec(), "not a zip").await;
    assert_rejected(
        &server,
        &alice,
        zip_of(&[("main.typ", b"ok"), ("../evil.typ", b"x")]),
        "zip slip",
    )
    .await;
    assert_rejected(
        &server,
        &alice,
        zip_of(&[("main.typ", b"ok"), ("/etc/evil", b"x")]),
        "absolute path",
    )
    .await;
    assert_rejected(
        &server,
        &alice,
        zip_of(&[("main.typ", b"ok"), ("a\\..\\evil", b"x")]),
        "backslash",
    )
    .await;
    assert_rejected(
        &server,
        &alice,
        zip_of(&[("main.typ", b"ok"), ("C:/evil", b"x")]),
        "drive prefix",
    )
    .await;

    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file("main.typ", options()).unwrap();
    zip.write_all(b"ok").unwrap();
    zip.add_symlink("link", "/etc/passwd", options()).unwrap();
    assert_rejected(
        &server,
        &alice,
        zip.finish().unwrap().into_inner(),
        "symlink",
    )
    .await;

    // Zip bomb: 4 MB of zeros compress to a few KB, the limit is 1 MB.
    let zeros = vec![0u8; 4 << 20];
    let bomb = zip_of(&[("main.typ", b"ok"), ("zeros.bin", &zeros)]);
    assert!(bomb.len() < 64 << 10);
    assert_rejected(&server, &alice, bomb, "zip bomb").await;

    // Zip bomb that lies about its size: patch the declared sizes of the big entry to 10 bytes.
    let lying = lie_about_sizes(zip_of(&[("zeros.bin", &zeros)]), 10);
    assert_rejected(&server, &alice, lying, "lying zip bomb").await;

    // Too many entries.
    let names: Vec<String> = (0..10_001).map(|i| format!("f{i}.txt")).collect();
    let many: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), &b""[..])).collect();
    assert_rejected(&server, &alice, zip_of(&many), "too many entries").await;

    assert_eq!(project_count(&server).await, 0);
    assert_eq!(folders(&server), 0);
    server.stop().await;
}

/// Overwrites the uncompressed size in every local and central header with `size`.
fn lie_about_sizes(mut zip: Vec<u8>, size: u32) -> Vec<u8> {
    let mut i = 0;
    while i + 4 <= zip.len() {
        let sig = &zip[i..i + 4];
        let offset = if sig == b"PK\x03\x04" {
            Some(22)
        } else if sig == b"PK\x01\x02" {
            Some(24)
        } else {
            None
        };
        if let Some(off) = offset {
            zip[i + off..i + off + 4].copy_from_slice(&size.to_le_bytes());
        }
        i += 1;
    }
    zip
}

#[tokio::test]
async fn import_respects_project_limit() {
    let Some(server) = common::start_with(|c| c.limits.max_projects_per_user = 1).await else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;
    alice.project("First").await;
    let res = import(&alice, "Second", zip_of(&[("main.typ", b"x")])).await;
    assert_eq!(res.status, StatusCode::FORBIDDEN, "{}", res.body);
    assert_eq!(project_count(&server).await, 1);
    assert_eq!(folders(&server), 1);

    // Missing fields and anonymous callers.
    let form = Form::new().text("name", "No file");
    let res = alice.post_multipart("/projects/import", form).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST, "{}", res.body);
    let res = import(&server.client(), "Anon", zip_of(&[("main.typ", b"x")])).await;
    assert_eq!(res.status, StatusCode::UNAUTHORIZED, "{}", res.body);
    server.stop().await;
}

#[tokio::test]
async fn import_rejects_too_large_upload() {
    let Some(server) = common::start_with(|c| c.limits.max_upload_bytes = 1000).await else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;
    let mut x = 0x1234_5678u32;
    let noise: Vec<u8> = (0..5000)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            x as u8
        })
        .collect();
    let res = import(&alice, "Big", zip_of(&[("main.typ", &noise)])).await;
    assert_eq!(res.status, StatusCode::PAYLOAD_TOO_LARGE, "{}", res.body);
    assert_eq!(project_count(&server).await, 0);
    server.stop().await;
}

#[tokio::test]
async fn import_respects_the_file_limit() {
    let Some(server) = common::start_with(|c| c.limits.max_file_bytes = 1000).await else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;
    // Compresses to a few bytes, but one entry is over the per-file limit.
    let big = vec![b'a'; 1001];
    let res = import(
        &alice,
        "Big file",
        zip_of(&[("main.typ", b"ok"), ("big.txt", &big)]),
    )
    .await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST, "{}", res.body);
    assert_eq!(project_count(&server).await, 0);
    assert_eq!(folders(&server), 0);
    let res = import(&alice, "Small", zip_of(&[("main.typ", &big[..1000])])).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    server.stop().await;
}
