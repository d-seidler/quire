//! File operations of the project tree: create, rename/move, move to trash.
//!
//! All paths are project-relative with `/` separators. They must stay inside
//! the project root: no absolute paths, no `..`, no empty components.

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::{ProjectError, ProjectResult};

/// Resolves a project-relative path, rejecting anything that could leave `root`.
pub fn resolve(root: &Path, rel: &str) -> ProjectResult<PathBuf> {
    let ungueltig = || ProjectError::Invalid(rel.to_string());
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') || rel.contains('\0') {
        return Err(ungueltig());
    }
    let mut path = root.to_path_buf();
    for part in rel.split('/') {
        // Ein Teil muss genau ein gewöhnlicher Name sein; das schließt unter Windows auch
        // Laufwerkspräfixe wie `C:x` aus, die `push` sonst an die Stelle von `root` setzt.
        let mut c = Path::new(part).components();
        match (c.next(), c.next()) {
            (Some(Component::Normal(name)), None) if name == part => {}
            _ => return Err(ungueltig()),
        }
        path.push(part);
    }
    Ok(path)
}

fn io(path: &Path) -> impl FnOnce(std::io::Error) -> ProjectError + '_ {
    move |e| ProjectError::Io(path.to_path_buf(), e)
}

fn ensure_free(path: &Path, rel: &str) -> ProjectResult<()> {
    if path.symlink_metadata().is_ok() {
        return Err(ProjectError::Exists(rel.to_string()));
    }
    Ok(())
}

fn create_parent(path: &Path) -> ProjectResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(io(parent))?;
    }
    Ok(())
}

/// Creates an empty file. Fails if something already exists at `rel`.
pub fn create_file(root: &Path, rel: &str) -> ProjectResult<()> {
    let path = resolve(root, rel)?;
    ensure_free(&path, rel)?;
    create_parent(&path)?;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map(|_| ())
        .map_err(io(&path))
}

/// Creates a directory (and missing parents). Fails if something already exists at `rel`.
pub fn create_dir(root: &Path, rel: &str) -> ProjectResult<()> {
    let path = resolve(root, rel)?;
    ensure_free(&path, rel)?;
    fs::create_dir_all(&path).map_err(io(&path))
}

/// Renames or moves a file or directory. Fails if the target exists or if a
/// directory would be moved into itself.
pub fn rename_path(root: &Path, from: &str, to: &str) -> ProjectResult<()> {
    let src = resolve(root, from)?;
    let dst = resolve(root, to)?;
    if src.symlink_metadata().is_err() {
        return Err(ProjectError::NotFound(from.to_string()));
    }
    if to == from {
        return Ok(());
    }
    if to.starts_with(&format!("{from}/")) {
        return Err(ProjectError::Invalid(format!(
            "{from} kann nicht in sich selbst verschoben werden"
        )));
    }
    // Case-only renames ("bild.PNG" -> "bild.png") on case-insensitive file
    // systems: the target "exists" but is the source itself.
    let nur_schreibweise = from.to_lowercase() == to.to_lowercase();
    if !nur_schreibweise {
        ensure_free(&dst, to)?;
    }
    create_parent(&dst)?;
    fs::rename(&src, &dst).map_err(io(&src))
}

/// Moves a file or directory to the system trash (recoverable).
pub fn trash_path(root: &Path, rel: &str) -> ProjectResult<()> {
    let path = resolve(root, rel)?;
    if path.symlink_metadata().is_err() {
        return Err(ProjectError::NotFound(rel.to_string()));
    }
    trash::delete(&path).map_err(|e| ProjectError::Trash(format!("{rel}: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn projekt() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("kapitel")).unwrap();
        fs::write(dir.path().join("main.typ"), "= Titel\n").unwrap();
        fs::write(dir.path().join("kapitel/a.typ"), "a\n").unwrap();
        dir
    }

    #[test]
    fn resolve_rejects_escapes() {
        let root = Path::new("/p");
        assert!(resolve(root, "kapitel/a.typ").is_ok());
        for bad in [
            "",
            "/etc/passwd",
            "../x",
            "a/../../x",
            "a//b",
            "a/./b",
            "a\\b",
            "kapitel/",
        ] {
            assert!(
                resolve(root, bad).is_err(),
                "{bad:?} sollte abgelehnt werden"
            );
        }
        #[cfg(windows)]
        for bad in ["C:x", "kapitel/C:x"] {
            assert!(
                resolve(root, bad).is_err(),
                "{bad:?} sollte abgelehnt werden"
            );
        }
    }

    #[test]
    fn create_file_and_dir() {
        let p = projekt();
        create_file(p.path(), "kapitel/neu/b.typ").unwrap();
        assert!(p.path().join("kapitel/neu/b.typ").is_file());
        assert!(matches!(
            create_file(p.path(), "main.typ"),
            Err(ProjectError::Exists(_))
        ));
        assert_eq!(
            fs::read_to_string(p.path().join("main.typ")).unwrap(),
            "= Titel\n"
        );

        create_dir(p.path(), "bilder/plots").unwrap();
        assert!(p.path().join("bilder/plots").is_dir());
        assert!(matches!(
            create_dir(p.path(), "kapitel"),
            Err(ProjectError::Exists(_))
        ));
    }

    #[test]
    fn rename_file_and_dir() {
        let p = projekt();
        rename_path(p.path(), "kapitel/a.typ", "kapitel/eins.typ").unwrap();
        assert!(p.path().join("kapitel/eins.typ").is_file());
        rename_path(p.path(), "kapitel", "teile/kapitel").unwrap();
        assert!(p.path().join("teile/kapitel/eins.typ").is_file());

        assert!(matches!(
            rename_path(p.path(), "fehlt.typ", "x.typ"),
            Err(ProjectError::NotFound(_))
        ));
        fs::write(p.path().join("b.typ"), "").unwrap();
        assert!(matches!(
            rename_path(p.path(), "b.typ", "main.typ"),
            Err(ProjectError::Exists(_))
        ));
        assert!(matches!(
            rename_path(p.path(), "teile", "teile/innen"),
            Err(ProjectError::Invalid(_))
        ));
        assert!(rename_path(p.path(), "main.typ", "../draussen.typ").is_err());
    }

    #[test]
    fn rename_case_only() {
        let p = projekt();
        rename_path(p.path(), "main.typ", "Main.typ").unwrap();
        let namen: Vec<_> = fs::read_dir(p.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert!(namen.contains(&"Main.typ".to_string()), "{namen:?}");
    }

    #[test]
    fn trash_checks_path_before_touching_anything() {
        let p = projekt();
        // Bewusst ohne echten Papierkorb-Aufruf: nur Fehlerfälle.
        assert!(matches!(
            trash_path(p.path(), "fehlt.typ"),
            Err(ProjectError::NotFound(_))
        ));
        assert!(matches!(
            trash_path(p.path(), "../main.typ"),
            Err(ProjectError::Invalid(_))
        ));
    }
}
