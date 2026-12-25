//! `ProjectHub`: file operations, `meta.main`, observer and close without a socket of its own.

mod common;
#[path = "hub/history.rs"]
mod history;
#[path = "hub/live_files.rs"]
mod live_files;
#[path = "hub/rooms.rs"]
mod rooms;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use quire_collab::{DocObserver, HubOptions, ProjectHub};

#[derive(Default)]
struct Saved(Mutex<Vec<String>>);

impl DocObserver for Saved {
    fn doc_saved(&self, path: &str, _doc: &yrs::Doc) {
        self.0.lock().unwrap().push(path.to_string());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hub_files_main_observer_close() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("main.typ"), "Hallo").unwrap();
    std::fs::write(root.join("bild.png"), "png").unwrap();
    let saved = Arc::new(Saved::default());
    let hub = ProjectHub::open(HubOptions {
        save_delay: Duration::from_millis(50),
        observer: Some(saved.clone()),
        ..HubOptions::new(&root)
    })
    .unwrap();

    let paths: Vec<String> = hub.tree().into_iter().map(|e| e.path).collect();
    assert_eq!(paths, vec!["bild.png", "main.typ"]);
    assert_eq!(hub.live_text("main.typ"), None);

    hub.put_file("neu.typ", b"neu").unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("neu.typ")).unwrap(),
        "neu"
    );
    hub.mkdir("kapitel").unwrap();
    assert!(hub.mkdir("kapitel").is_err());
    hub.rename("neu.typ", "kapitel/neu.typ").unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("kapitel/neu.typ")).unwrap(),
        "neu"
    );
    hub.trash("bild.png").unwrap();
    assert!(!root.join("bild.png").exists());
    assert!(hub.rename("../x", "y").is_err());

    assert_eq!(hub.main(), None);
    hub.set_main(Some("kapitel/neu.typ"));
    assert_eq!(hub.main().as_deref(), Some("kapitel/neu.typ"));
    assert_eq!(hub.connection_count(), 0);
    assert!(hub.idle_for().is_some());

    let restored = hub.restore("main.typ", b"Alt");
    assert!(restored.is_err(), "no history configured");

    hub.close().unwrap();
    assert!(hub.is_closed());
    // The project room's state survives in `.quire/collab/project.ydoc`.
    let again = ProjectHub::open(HubOptions::new(&root)).unwrap();
    assert_eq!(again.main().as_deref(), Some("kapitel/neu.typ"));
    again.close().unwrap();
    assert!(saved.0.lock().unwrap().is_empty(), "no text doc was loaded");
}
