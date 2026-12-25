//! Snapshot and live restoration through the project hub.

use std::time::Duration;

use super::common::*;
use quire_collab::HubOptions;

#[test]
fn idle_snapshot_has_editing_authors_and_note_authors() {
    let dir = project(&[("main.typ", "Text")]);
    let root = root_of(&dir);
    let history = FakeHistory::new();
    let server = RunningHub::start(HubOptions {
        save_delay: Duration::from_millis(50),
        snapshot_idle: Duration::from_millis(400),
        history: Some(history.clone()),
        ..HubOptions::new(&root)
    });
    let addr = server.addr();

    server.hub.add_note("Dora", "Kapitel 2 überarbeitet");

    let mut ben = Client::connect(addr, "file:main.typ", EDIT, "Ben").unwrap();
    let mut anna = Client::connect(addr, "file:main.typ", REVIEW, "Anna").unwrap();
    let mut carl = Client::connect(addr, "file:main.typ", OWNER, "Carl").unwrap();
    let mut leo = Client::connect(addr, "file:main.typ", READ, "Leo").unwrap();
    for c in [&mut ben, &mut anna, &mut carl, &mut leo] {
        assert!(c.wait(|c| c.text() == "Text"));
    }
    ben.insert(4, " B");
    assert!(anna.wait(|c| c.text() == "Text B"));
    anna.insert(0, "A ");
    leo.insert(0, "L ");
    assert!(ben.wait(|c| c.text() == "A Text B"));

    assert!(eventually(|| !history.snapshots.lock().unwrap().is_empty()));
    let snap = history.snapshots.lock().unwrap()[0].clone();
    assert_eq!(snap.authors, ["Anna", "Ben", "Dora"]);
    assert!(
        snap.message.contains("Kapitel 2 überarbeitet"),
        "{}",
        snap.message
    );
    assert_eq!(read(&root, "main.typ"), "A Text B");
    carl.pump(Duration::from_millis(500));
    assert_eq!(
        history.snapshots.lock().unwrap().len(),
        1,
        "ohne Änderung kein neuer Stand"
    );
}

#[test]
fn restore_snapshots_then_updates_the_live_room() {
    let dir = project(&[("main.typ", "New")]);
    let root = root_of(&dir);
    let history = FakeHistory::new();
    let server = RunningHub::start(HubOptions {
        history: Some(history),
        ..HubOptions::new(&root)
    });
    let old = server.hub.snapshot("Manual").unwrap().unwrap();
    assert_eq!(old.rev, "r1");
    assert_eq!(old.message, "Manual");
    let mut client = Client::connect(server.addr(), "file:main.typ", EDIT, "Anna").unwrap();
    assert!(client.wait(|c| c.text() == "New"));
    let version = server.hub.restore("main.typ", b"Old").unwrap().unwrap();
    assert_eq!(version.rev, "r2");
    assert!(client.wait(|c| c.text() == "Old"));
    assert_eq!(read(&root, "main.typ"), "Old");
}
