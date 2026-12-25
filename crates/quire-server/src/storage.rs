//! Project files (CONTRACT). v1 stores them on disk under `<data_dir>/projects/<id>/`; an S3
//! implementation can follow. Calls are blocking: use them from `tokio::task::spawn_blocking`.
//!
//! Paths are project-relative, `/`-separated and must pass [`check_path`]. `.quire/` (Yjs state,
//! history) belongs to the server and is never listed, read or written through this API.

use std::io;
use std::path::{Path, PathBuf};

use uuid::Uuid;

use crate::api::TreeEntry;
use crate::error::ApiError;

pub trait BlobStore: Send + Sync + 'static {
    /// Creates the empty project folder; fails with `AlreadyExists` if present.
    fn create_project(&self, project: Uuid) -> io::Result<()>;
    /// Moves the whole project to the trash (`<data_dir>/trash/`).
    fn delete_project(&self, project: Uuid) -> io::Result<()>;
    /// All files and folders, sorted by path, without `.quire/`.
    fn list(&self, project: Uuid) -> io::Result<Vec<TreeEntry>>;
    fn read(&self, project: Uuid, path: &str) -> io::Result<Vec<u8>>;
    /// Creates parents as needed; atomic (temp file + rename).
    fn write(&self, project: Uuid, path: &str, bytes: &[u8]) -> io::Result<()>;
    /// Atomically installs a staged file from the same filesystem.
    fn put_file(&self, project: Uuid, path: &str, staged: &Path) -> io::Result<()>;
    /// Fails with `AlreadyExists` if present.
    fn mkdir(&self, project: Uuid, path: &str) -> io::Result<()>;
    /// Fails with `AlreadyExists` if `to` exists.
    fn rename(&self, project: Uuid, from: &str, to: &str) -> io::Result<()>;
    /// Moves a file or folder to the project's trash.
    fn trash(&self, project: Uuid, path: &str) -> io::Result<()>;
    /// Bytes of all files (without `.quire/`).
    fn size(&self, project: Uuid) -> io::Result<u64>;
    /// The project folder when files live on a local disk. Rooms and history (Git) need it;
    /// a store without local folders must provide a working copy instead.
    fn local_dir(&self, project: Uuid) -> Option<PathBuf>;
}

/// Accepts relative `/`-separated paths without empty, `.` or `..` segments, backslashes,
/// NUL, a drive prefix or a first segment `.quire`. Max 512 bytes.
pub fn check_path(path: &str) -> Result<(), ApiError> {
    let bad = path.is_empty()
        || path.len() > 512
        || path.starts_with('/')
        || path.contains('\\')
        || path.contains('\0')
        || path.contains(':')
        || path
            .split('/')
            .any(|s| s.is_empty() || s == "." || s == "..")
        || path.split('/').next() == Some(".quire");
    if bad {
        Err(ApiError::invalid(format!("bad path: {path}")))
    } else {
        Ok(())
    }
}

/// [`BlobStore`] on a local disk: projects under `<data_dir>/projects/<id>/`, deleted projects
/// under `<data_dir>/trash/<id>-<unix ms>/`, trashed files under `<project>/.quire/trash/<unix ms>/`.
pub struct DiskBlobStore {
    data_dir: PathBuf,
}

const SERVER_DIR: &str = ".quire";

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn checked(path: &str) -> io::Result<()> {
    check_path(path).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.message))
}

impl DiskBlobStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
        }
    }

    fn project_dir(&self, project: Uuid) -> PathBuf {
        self.data_dir.join("projects").join(project.to_string())
    }

    /// Absolute path of a checked project-relative path.
    fn resolve(&self, project: Uuid, path: &str) -> io::Result<PathBuf> {
        checked(path)?;
        let dir = self.project_dir(project);
        if !dir.is_dir() {
            return Err(io::Error::new(io::ErrorKind::NotFound, "no such project"));
        }
        Ok(path.split('/').fold(dir, |p, s| p.join(s)))
    }

    /// Visits everything below `dir` (relative paths with `/`), skipping top-level `.quire`.
    fn walk(
        &self,
        root: &std::path::Path,
        dir: &std::path::Path,
        out: &mut Vec<TreeEntry>,
    ) -> io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let abs = entry.path();
            if dir == root && entry.file_name() == SERVER_DIR {
                continue;
            }
            let meta = std::fs::symlink_metadata(&abs)?;
            let rel = abs.strip_prefix(root).map_err(io::Error::other)?;
            let rel = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            if meta.is_dir() {
                out.push(TreeEntry {
                    path: rel,
                    is_dir: true,
                    size: 0,
                    mtime: mtime_ms(&meta),
                });
                self.walk(root, &abs, out)?;
            } else if meta.is_file() {
                out.push(TreeEntry {
                    path: rel,
                    is_dir: false,
                    size: meta.len(),
                    mtime: mtime_ms(&meta),
                });
            }
        }
        Ok(())
    }
}

impl BlobStore for DiskBlobStore {
    fn create_project(&self, project: Uuid) -> io::Result<()> {
        std::fs::create_dir_all(self.data_dir.join("projects"))?;
        std::fs::create_dir(self.project_dir(project))
    }

    fn delete_project(&self, project: Uuid) -> io::Result<()> {
        let trash = self.data_dir.join("trash");
        std::fs::create_dir_all(&trash)?;
        std::fs::rename(
            self.project_dir(project),
            trash.join(format!("{project}-{}", now_ms())),
        )
    }

    fn list(&self, project: Uuid) -> io::Result<Vec<TreeEntry>> {
        let root = self.project_dir(project);
        let mut out = Vec::new();
        self.walk(&root, &root, &mut out)?;
        out.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(out)
    }

    fn read(&self, project: Uuid, path: &str) -> io::Result<Vec<u8>> {
        std::fs::read(self.resolve(project, path)?)
    }

    fn write(&self, project: Uuid, path: &str, bytes: &[u8]) -> io::Result<()> {
        use std::io::Write;
        let abs = self.resolve(project, path)?;
        let parent = abs
            .parent()
            .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
        std::fs::create_dir_all(parent)?;
        let name = abs
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let tmp = parent.join(format!(".{name}.{}.tmp", Uuid::new_v4().simple()));
        let result = (|| {
            let mut file = std::fs::File::create(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            std::fs::rename(&tmp, &abs)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result
    }

    fn put_file(&self, project: Uuid, path: &str, staged: &Path) -> io::Result<()> {
        let dest = self.resolve(project, path)?;
        std::fs::create_dir_all(dest.parent().expect("project-relative path"))?;
        std::fs::rename(staged, dest)
    }

    fn mkdir(&self, project: Uuid, path: &str) -> io::Result<()> {
        let abs = self.resolve(project, path)?;
        if abs.exists() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "exists already",
            ));
        }
        std::fs::create_dir_all(abs)
    }

    fn rename(&self, project: Uuid, from: &str, to: &str) -> io::Result<()> {
        let src = self.resolve(project, from)?;
        let dst = self.resolve(project, to)?;
        if !src.exists() {
            return Err(io::Error::new(io::ErrorKind::NotFound, "no such file"));
        }
        if dst.exists() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "exists already",
            ));
        }
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(src, dst)
    }

    fn trash(&self, project: Uuid, path: &str) -> io::Result<()> {
        let src = self.resolve(project, path)?;
        if !src.exists() {
            return Err(io::Error::new(io::ErrorKind::NotFound, "no such file"));
        }
        let dst = path.split('/').fold(
            self.project_dir(project)
                .join(SERVER_DIR)
                .join("trash")
                .join(now_ms().to_string()),
            |p, s| p.join(s),
        );
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(src, dst)
    }

    fn size(&self, project: Uuid) -> io::Result<u64> {
        Ok(self.list(project)?.iter().map(|e| e.size).sum())
    }

    fn local_dir(&self, project: Uuid) -> Option<PathBuf> {
        Some(self.project_dir(project))
    }
}

#[cfg(test)]
mod disk_tests {
    use super::*;

    fn store() -> (tempfile::TempDir, DiskBlobStore, Uuid) {
        let dir = tempfile::tempdir().unwrap();
        let store = DiskBlobStore::new(dir.path());
        let id = Uuid::new_v4();
        store.create_project(id).unwrap();
        (dir, store, id)
    }

    #[test]
    fn write_read_list() {
        let (_dir, s, id) = store();
        s.write(id, "main.typ", b"= Hallo").unwrap();
        s.write(id, "kapitel/a.typ", b"a").unwrap();
        s.write(id, "main.typ", b"= Hallo 2").unwrap();
        std::fs::create_dir_all(s.local_dir(id).unwrap().join(".quire/x")).unwrap();
        assert_eq!(s.read(id, "main.typ").unwrap(), b"= Hallo 2");
        let paths: Vec<_> = s
            .list(id)
            .unwrap()
            .into_iter()
            .map(|e| (e.path, e.is_dir))
            .collect();
        assert_eq!(
            paths,
            vec![
                ("kapitel".into(), true),
                ("kapitel/a.typ".into(), false),
                ("main.typ".into(), false)
            ]
        );
        assert_eq!(s.size(id).unwrap(), 10);
        assert_eq!(
            s.create_project(id).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
    }

    #[test]
    fn rejects_traversal() {
        let (dir, s, id) = store();
        std::fs::write(dir.path().join("secret"), b"x").unwrap();
        for bad in [
            "../secret",
            "../../secret",
            "/etc/passwd",
            "a/../../x",
            ".quire/state",
            "a\\..\\b",
        ] {
            assert_eq!(
                s.read(id, bad).unwrap_err().kind(),
                io::ErrorKind::InvalidInput,
                "{bad}"
            );
            assert_eq!(
                s.write(id, bad, b"x").unwrap_err().kind(),
                io::ErrorKind::InvalidInput,
                "{bad}"
            );
        }
        assert_eq!(
            s.rename(id, "main.typ", "../x").unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
    }

    #[test]
    fn mkdir_rename_trash_delete() {
        let (dir, s, id) = store();
        s.mkdir(id, "bilder").unwrap();
        assert_eq!(
            s.mkdir(id, "bilder").unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        s.write(id, "a.typ", b"a").unwrap();
        s.write(id, "b.typ", b"b").unwrap();
        assert_eq!(
            s.rename(id, "a.typ", "b.typ").unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        s.rename(id, "a.typ", "bilder/c.typ").unwrap();
        s.trash(id, "b.typ").unwrap();
        let paths: Vec<_> = s.list(id).unwrap().into_iter().map(|e| e.path).collect();
        assert_eq!(paths, vec!["bilder", "bilder/c.typ"]);
        s.delete_project(id).unwrap();
        assert!(!s.local_dir(id).unwrap().exists());
        let trashed: Vec<_> = std::fs::read_dir(dir.path().join("trash"))
            .unwrap()
            .collect();
        assert_eq!(trashed.len(), 1);
    }
}

#[cfg(test)]
mod tests {
    use super::check_path;

    #[test]
    fn paths() {
        for ok in ["main.typ", "kapitel/a.typ", "bilder/x y.png", ".github/x"] {
            assert!(check_path(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "/etc/passwd",
            "../x",
            "a/../b",
            "a//b",
            "a/./b",
            ".quire/grants.json",
            "c:x",
            "a\\b",
        ] {
            assert!(check_path(bad).is_err(), "{bad}");
        }
    }
}
