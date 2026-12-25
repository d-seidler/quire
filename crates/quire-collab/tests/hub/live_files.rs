//! File operations on a hub with an active text room.

use super::common::*;

#[test]
fn live_text_write_and_rename_preserve_room_state() {
    let dir = project(&[("main.typ", "Original"), ("figure.png", "PNG")]);
    let root = root_of(&dir);
    let server = start(&root);
    let hub = &server.hub;
    let files = hub.tree();
    assert_eq!(
        files
            .iter()
            .map(|file| file.path.as_str())
            .collect::<Vec<_>>(),
        ["figure.png", "main.typ"]
    );
    assert!(!files[0].is_dir);
    assert_eq!(files[0].size, 3);
    assert!(files[0].mtime > 0);

    let mut client = Client::connect(server.addr(), "file:main.typ", EDIT, "Anna").unwrap();
    assert!(client.wait(|client| client.text() == "Original"));
    client.insert(8, " edit");
    client.set_entry("review", "note", "Review comment");
    assert!(eventually(
        || hub.live_text("main.typ").as_deref() == Some("Original edit")
    ));
    hub.put_file("main.typ", b"Updated").unwrap();
    assert!(client.wait(|client| client.text() == "Updated"));
    assert!(eventually(|| read(&root, "main.typ") == "Updated"));
    hub.put_file("chapters/other.typ", b"Other").unwrap();
    assert_eq!(read(&root, "chapters/other.typ"), "Other");

    hub.rename("main.typ", "chapters/main.typ").unwrap();
    assert!(!root.join("main.typ").exists());
    assert_eq!(read(&root, "chapters/main.typ"), "Updated");
    assert!(root.join(".quire/collab/chapters/main.typ.ydoc").is_file());
    assert!(client.wait(|client| client.closed));
    let mut reopened =
        Client::connect(server.addr(), "file:chapters/main.typ", EDIT, "Anna").unwrap();
    assert!(
        reopened
            .wait(|client| client.text() == "Updated" && client.entry("review", "note").is_some())
    );
}
