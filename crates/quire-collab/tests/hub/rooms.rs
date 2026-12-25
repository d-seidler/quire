//! Rooms over WebSocket: sync, persistence, outside changes, write permissions, project tree.

use std::time::Duration;

use super::common::*;

const MAIN: &str = "file:main.typ";

#[test]
fn two_clients_sync_and_disk_follows() {
    let dir = project(&[("main.typ", "Hallo")]);
    let root = root_of(&dir);
    let server = start(&root);
    let addr = server.addr();
    let mut a = Client::connect(addr, MAIN, EDIT, "Anna").unwrap();
    let mut b = Client::connect(addr, MAIN, OWNER, "Ben").unwrap();
    assert!(a.wait(|c| c.text() == "Hallo"));
    assert!(b.wait(|c| c.text() == "Hallo"));

    a.insert(5, " Welt");
    assert!(b.wait(|c| c.text() == "Hallo Welt"), "{}", b.text());
    assert!(eventually(|| read(&root, "main.typ") == "Hallo Welt"));

    b.set_entry("review", "k1", "Kommentar");
    assert!(a.wait(|c| c.entry("review", "k1").is_some()));
    assert_eq!(server.hub.connection_count(), 2);

    server.shutdown();
    assert!(a.wait(|c| c.closed));
    assert!(root.join(".quire/collab/main.typ.ydoc").is_file());

    // Restart: text and review data are back.
    let server = start(&root);
    let mut c = Client::connect(server.addr(), MAIN, OWNER, "Carla").unwrap();
    assert!(c.wait(|c| c.text() == "Hallo Welt" && c.entry("review", "k1").is_some()));
}

#[test]
fn outside_change_reaches_clients_and_own_writes_do_not_loop() {
    let dir = project(&[("main.typ", "eins")]);
    let root = root_of(&dir);
    let server = start(&root);
    let addr = server.addr();
    let mut a = Client::connect(addr, MAIN, EDIT, "Anna").unwrap();
    let mut b = Client::connect(addr, MAIN, EDIT, "Ben").unwrap();
    assert!(a.wait(|c| c.text() == "eins"));
    assert!(b.wait(|c| c.text() == "eins"));

    // Own write: the disk follows, but nothing comes back to the clients.
    a.insert(4, " zwei");
    assert!(b.wait(|c| c.text() == "eins zwei"));
    assert!(eventually(|| read(&root, "main.typ") == "eins zwei"));
    let (ua, ub) = (a.updates, b.updates);
    a.pump(Duration::from_millis(600));
    b.pump(Duration::from_millis(100));
    assert_eq!(
        (a.updates, b.updates),
        (ua, ub),
        "eigener Schreibvorgang kam zurück"
    );
    assert_eq!(a.text(), "eins zwei");

    // Outside change: both clients get it.
    std::fs::write(root.join("main.typ"), "eins zwei drei").unwrap();
    assert!(a.wait(|c| c.text() == "eins zwei drei"), "{}", a.text());
    assert!(b.wait(|c| c.text() == "eins zwei drei"));
    a.pump(Duration::from_millis(400));
    assert_eq!(read(&root, "main.typ"), "eins zwei drei");
    drop(server);
}

#[test]
fn disk_wins_over_state_file() {
    let dir = project(&[("main.typ", "alt")]);
    let root = root_of(&dir);
    let server = start(&root);
    let mut a = Client::connect(server.addr(), MAIN, EDIT, "Anna").unwrap();
    assert!(a.wait(|c| c.text() == "alt"));
    a.set_entry("review", "k1", "bleibt");
    a.insert(3, "!");
    assert!(eventually(|| read(&root, "main.typ") == "alt!"));
    server.shutdown();

    std::fs::write(root.join("main.typ"), "draußen geändert").unwrap();
    let server = start(&root);
    let mut b = Client::connect(server.addr(), MAIN, EDIT, "Ben").unwrap();
    assert!(
        b.wait(|c| c.text() == "draußen geändert" && c.entry("review", "k1").is_some()),
        "{}",
        b.text()
    );
}

#[test]
fn read_only_connections_and_close_user() {
    let dir = project(&[("main.typ", "Text")]);
    let root = root_of(&dir);
    let server = start(&root);
    let addr = server.addr();

    let mut reader = Client::connect(addr, MAIN, READ, "Leo").unwrap();
    let mut editor = Client::connect(addr, MAIN, EDIT, "Eva").unwrap();
    assert!(reader.wait(|c| c.text() == "Text"));
    assert!(editor.wait(|c| c.text() == "Text"));
    reader.insert(0, "Böse ");
    editor.pump(Duration::from_millis(300));
    assert_eq!(editor.text(), "Text");
    assert_eq!(server.hub.live_text("main.typ").as_deref(), Some("Text"));

    server.hub.close_user("Leo");
    assert!(reader.wait(|c| c.closed));
    editor.pump(Duration::from_millis(50));
    assert!(!editor.closed);
    assert_eq!(server.hub.connection_count(), 1);
}

#[test]
fn project_room_tree_follows_disk() {
    let dir = project(&[("main.typ", "x"), ("kapitel/a.typ", "a"), (".hidden", "")]);
    let root = root_of(&dir);
    let server = start(&root);
    let mut p = Client::connect(server.addr(), "project", EDIT, "Anna").unwrap();
    assert!(p.wait(|c| c.tree_is_dir("kapitel") == Some(true)
        && c.tree_is_dir("kapitel/a.typ") == Some(false)
        && c.tree_is_dir("main.typ") == Some(false)
        && c.tree_is_dir(".hidden") == Some(false)));

    std::fs::write(root.join("kapitel/neu.typ"), "neu").unwrap();
    assert!(p.wait(|c| c.tree_is_dir("kapitel/neu.typ") == Some(false)));
    std::fs::remove_file(root.join("kapitel/neu.typ")).unwrap();
    assert!(p.wait(|c| c.entry("tree", "kapitel/neu.typ").is_none()));
    std::fs::create_dir(root.join("bilder")).unwrap();
    assert!(p.wait(|c| c.tree_is_dir("bilder") == Some(true)));

    // The hub exposes meta.main, and its data directory stays hidden.
    p.set_entry("meta", "main", "kapitel/a.typ");
    assert!(eventually(
        || server.hub.main().as_deref() == Some("kapitel/a.typ")
    ));
    server.hub.flush().unwrap();
    p.pump(Duration::from_millis(300));
    assert!(
        p.keys("tree").iter().all(|k| !k.starts_with(".quire")),
        "{:?}",
        p.keys("tree")
    );
}

#[test]
fn bad_room_names_are_rejected() {
    for room in ["file:../x.typ", "file:bild.png", "anders"] {
        assert!(!quire_collab::ProjectHub::is_room(room), "{room}");
    }
}
