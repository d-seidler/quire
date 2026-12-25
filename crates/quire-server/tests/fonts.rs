//! Extra fonts from `fonts_dir`.

mod common;

use reqwest::StatusCode;
use serde_json::json;

#[tokio::test]
async fn lists_and_serves_fonts() {
    let fonts = tempfile::tempdir().unwrap();
    std::fs::write(fonts.path().join("Libertinus-Regular.otf"), b"otf bytes").unwrap();
    std::fs::write(fonts.path().join("Libertinus-Bold.otf"), b"bold").unwrap();
    std::fs::write(fonts.path().join("Plain.ttf"), b"ttf bytes").unwrap();
    std::fs::write(fonts.path().join("readme.txt"), b"not a font").unwrap();
    std::fs::create_dir(fonts.path().join("sub.ttf")).unwrap();
    std::fs::write(fonts.path().join("sub.ttf/Hidden.ttf"), b"x").unwrap();
    // Outside the fonts folder.
    let secret = fonts.path().parent().unwrap().join("secret.ttf");
    let dir = fonts.path().to_path_buf();
    let Some(server) = common::start_with(|c| c.fonts_dir = Some(dir)).await else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;

    let res = alice.get("/fonts").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert_eq!(
        res.body,
        json!([
            { "family": "Libertinus", "file": "Libertinus-Bold.otf", "url": "/api/v1/fonts/Libertinus-Bold.otf" },
            { "family": "Libertinus", "file": "Libertinus-Regular.otf", "url": "/api/v1/fonts/Libertinus-Regular.otf" },
            { "family": "Plain", "file": "Plain.ttf", "url": "/api/v1/fonts/Plain.ttf" },
        ])
    );

    let (status, headers, body) = alice.get_bytes("/fonts/Libertinus-Regular.otf").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"otf bytes");
    assert_eq!(headers["content-type"], "font/otf");
    assert_eq!(headers["cache-control"], "public, max-age=86400");
    let (status, headers, _) = alice.get_bytes("/fonts/Plain.ttf").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "font/ttf");

    let (status, _, _) = alice.get_bytes("/fonts/Missing.ttf").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = alice.get_bytes("/fonts/readme.txt").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = alice.get_bytes("/fonts/sub.ttf").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let _ = std::fs::write(&secret, b"secret");
    for path in [
        "/fonts/..%2Fsecret.ttf",
        "/fonts/sub.ttf%2FHidden.ttf",
        "/fonts/..%5Csecret.ttf",
        "/fonts/.hidden.ttf",
    ] {
        let (status, _, body) = alice.get_bytes(path).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
        assert_ne!(body, b"secret", "{path}");
    }
    let _ = std::fs::remove_file(&secret);

    let res = server.client().get("/fonts").await;
    assert_eq!(res.status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = server.client().get_bytes("/fonts/Plain.ttf").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    server.stop().await;
}

#[tokio::test]
async fn no_fonts_dir_means_no_fonts() {
    let Some(server) = common::start().await else {
        return;
    };
    let alice = server.user("alice@example.com", "Alice", false).await;
    let res = alice.get("/fonts").await;
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(res.body, json!([]));
    let (status, _, _) = alice.get_bytes("/fonts/Plain.ttf").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    server.stop().await;
}
