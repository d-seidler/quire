mod common;

use reqwest::{
    Method, StatusCode,
    multipart::{Form, Part},
};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn put_and_multipart_preserve_bytes_and_clean_up() {
    let Some(server) = common::start_with(|c| {
        c.limits.max_file_bytes = 100;
        c.limits.max_upload_bytes = 120;
    })
    .await
    else {
        return;
    };
    let client = server.user("writer@example.org", "Writer", false).await;
    let project = client.project("Uploads").await;
    let base = format!("/projects/{}", project["id"].as_str().unwrap());
    let file = format!("{base}/file?path=data.bin");
    let entries = || {
        server
            .data
            .path()
            .read_dir()
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect::<std::collections::BTreeSet<_>>()
    };
    let original = entries();
    for multipart in [false, true] {
        let value = if multipart { 0xfe } else { 0xff };
        for size in [99, 101] {
            let payload = vec![if size == 99 { value } else { 0 }; size];
            let (status, error) = if multipart {
                let form = Form::new()
                    .text("dir", "")
                    .part("file", Part::bytes(payload).file_name("data.bin"));
                let res = client.multipart(&format!("{base}/upload"), form).await;
                (res.status, res.body)
            } else {
                let (status, bytes) = client.raw(Method::PUT, &file, payload).await;
                (status, serde_json::from_slice(&bytes).unwrap_or_default())
            };
            if size > 100 {
                assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
                assert_eq!(error["error"]["code"], "too_large");
            } else {
                assert_eq!(
                    status,
                    if multipart {
                        StatusCode::OK
                    } else {
                        StatusCode::NO_CONTENT
                    }
                );
            }
            let (status, _, bytes) = client.get_bytes(&file).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(bytes, vec![value; 99]);
            assert_eq!(entries(), original);
        }
    }
    // The second part crosses the aggregate limit after the first was staged.
    let form = Form::new()
        .text("dir", "")
        .part("file", Part::bytes(vec![0; 99]).file_name("data.bin"))
        .part("file", Part::bytes(vec![0; 22]).file_name("second.bin"));
    let res = client.multipart(&format!("{base}/upload"), form).await;
    assert_eq!(res.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(res.code(), "too_large");
    assert_eq!(client.get_bytes(&file).await.2, vec![0xfe; 99]);
    assert_eq!(entries(), original);
    server.stop().await;
}
