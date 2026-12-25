//! The Typst [`World`] of an opened project.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::RwLock;
use typst::diag::{FileError, FileResult};
use typst::foundations::{Bytes, Datetime, Duration};
use typst::syntax::{FileId, RootedPath, Source, VirtualPath, VirtualRoot};
use typst::text::{Font, FontBook};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, World};
use typst_ide::IdeWorld;
use typst_kit::datetime::Time;
use typst_kit::downloader::SystemDownloader;
use typst_kit::files::{FileLoader, FileStore, FsRoot, SystemFiles};
use typst_kit::fonts::{self, FontStore};
use typst_kit::packages::SystemPackages;

use crate::error::{CoreError, CoreResult};

/// User agent used for downloading packages from Typst Universe.
const USER_AGENT: &str = concat!("quire/", env!("CARGO_PKG_VERSION"));

/// Loads files from disk, but serves unsaved editor buffers first.
struct OverlayLoader {
    system: SystemFiles,
    /// Unsaved buffer contents by file id. Shared with [`ProjectWorld`] so that
    /// buffers can be changed while the [`FileStore`] owns the loader.
    overlay: Arc<RwLock<HashMap<FileId, String>>>,
}

impl FileLoader for OverlayLoader {
    fn load(&self, id: FileId) -> FileResult<Bytes> {
        if let Some(text) = self.overlay.read().get(&id) {
            return Ok(Bytes::from_string(text.clone()));
        }
        self.system.load(id)
    }
}

/// Fonts are expensive to scan; share them between projects of one process.
fn shared_fonts(extra_dirs: &[PathBuf]) -> Arc<FontStore> {
    let mut store = FontStore::new();
    for dir in extra_dirs {
        store.extend(fonts::scan(dir));
    }
    store.extend(fonts::system());
    store.extend(fonts::embedded());
    Arc::new(store)
}

/// The compilation environment of one project: root directory, main file,
/// fonts, packages and unsaved buffers.
///
/// Implements [`World`] and [`IdeWorld`], so it can be passed directly to
/// `typst::compile` and to the `typst_ide` functions.
pub struct ProjectWorld {
    root: PathBuf,
    main: FileId,
    library: LazyHash<Library>,
    fonts: Arc<FontStore>,
    files: FileStore<OverlayLoader>,
    overlay: Arc<RwLock<HashMap<FileId, String>>>,
    time: Time,
}

impl ProjectWorld {
    /// Opens the project at `root` with the project-relative main file `main`.
    ///
    /// Fonts are taken from the system, from Typst's embedded fonts and from a
    /// `fonts/` directory in the project root if it exists.
    pub fn new(root: impl Into<PathBuf>, main: &str) -> CoreResult<Self> {
        let root = root.into();
        let root = root
            .canonicalize()
            .map_err(|e| CoreError::Io(root.clone(), e))?;
        if !root.is_dir() {
            return Err(CoreError::NotADirectory(root));
        }
        let font_dirs: Vec<PathBuf> = [root.join("fonts")]
            .into_iter()
            .filter(|p| p.is_dir())
            .collect();
        let overlay = Arc::new(RwLock::new(HashMap::new()));
        let packages = SystemPackages::new(SystemDownloader::new(USER_AGENT));
        let loader = OverlayLoader {
            system: SystemFiles::new(FsRoot::new(root.clone()), packages),
            overlay: overlay.clone(),
        };
        let mut world = Self {
            main: project_file_id("main.typ")?,
            root,
            library: LazyHash::new(Library::default()),
            fonts: shared_fonts(&font_dirs),
            files: FileStore::new(loader),
            overlay,
            time: Time::system(),
        };
        world.set_main(main)?;
        Ok(world)
    }

    /// Absolute, canonical project root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Project-relative path of the main file.
    pub fn main_path(&self) -> String {
        self.main.vpath().get_without_slash().to_string()
    }

    /// Changes the main file. The file must exist (on disk or as buffer).
    pub fn set_main(&mut self, path: &str) -> CoreResult<()> {
        let id = self.file_id(path)?;
        if !self.overlay.read().contains_key(&id) && !self.root.join(path).is_file() {
            return Err(CoreError::NotFound(path.to_string()));
        }
        self.main = id;
        Ok(())
    }

    /// File id of a project-relative path (`/` separators).
    pub fn file_id(&self, path: &str) -> CoreResult<FileId> {
        project_file_id(path)
    }

    /// Display path of a file id: project-relative for project files,
    /// `@namespace/name:version/path` for package files.
    pub fn display_path(&self, id: FileId) -> String {
        let vpath = id.vpath().get_without_slash();
        match id.root() {
            VirtualRoot::Project => vpath.to_string(),
            VirtualRoot::Package(spec) => format!("{spec}/{vpath}"),
        }
    }

    /// Project-relative path of a file id, or `None` for package files.
    pub fn project_path(&self, id: FileId) -> Option<String> {
        match id.root() {
            VirtualRoot::Project => Some(id.vpath().get_without_slash().to_string()),
            VirtualRoot::Package(_) => None,
        }
    }

    /// Sets the unsaved content of a project file. It takes precedence over
    /// the file on disk until [`clear_buffer`](Self::clear_buffer) is called.
    pub fn set_buffer(&mut self, path: &str, text: String) -> CoreResult<()> {
        let id = self.file_id(path)?;
        self.overlay.write().insert(id, text);
        Ok(())
    }

    /// Drops the unsaved content of a file (e.g. after saving it).
    pub fn clear_buffer(&mut self, path: &str) -> CoreResult<()> {
        let id = self.file_id(path)?;
        self.overlay.write().remove(&id);
        Ok(())
    }

    /// Unsaved content of a project file, if the editor has sent one.
    pub fn buffer(&self, path: &str) -> Option<String> {
        let id = self.file_id(path).ok()?;
        self.overlay.read().get(&id).cloned()
    }

    /// Drops the unsaved content of `path` and of every file below it (after a
    /// file or directory was renamed or deleted).
    pub fn clear_buffers_under(&mut self, path: &str) {
        let prefix = format!("{path}/");
        self.overlay.write().retain(|id, _| {
            let p = id.vpath().get_without_slash();
            !(matches!(id.root(), VirtualRoot::Project) && (p == path || p.starts_with(&prefix)))
        });
    }

    /// Source of a project file as the compiler sees it (buffer or disk).
    pub fn source_at(&self, path: &str) -> CoreResult<Source> {
        let id = self.file_id(path)?;
        self.source(id)
            .map_err(|e| CoreError::File(path.to_string(), e))
    }

    /// Marks all files as possibly changed. Must be called before every
    /// compilation; unchanged sources are reused incrementally.
    pub fn reset(&mut self) {
        self.files.reset();
        self.time.reset();
    }
}

/// File id of a project-relative path.
fn project_file_id(path: &str) -> CoreResult<FileId> {
    let vpath =
        VirtualPath::new(path).map_err(|e| CoreError::InvalidPath(path.into(), e.to_string()))?;
    Ok(RootedPath::new(VirtualRoot::Project, vpath).intern())
}

impl World for ProjectWorld {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }

    fn book(&self) -> &LazyHash<FontBook> {
        self.fonts.book()
    }

    fn main(&self) -> FileId {
        self.main
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        self.files.source(id)
    }

    fn file(&self, id: FileId) -> FileResult<Bytes> {
        self.files.file(id)
    }

    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.font(index)
    }

    fn today(&self, offset: Option<Duration>) -> Option<Datetime> {
        self.time.today(offset)
    }
}

impl IdeWorld for ProjectWorld {
    fn upcast(&self) -> &dyn World {
        self
    }

    fn files(&self) -> Vec<FileId> {
        let mut ids = Vec::new();
        collect_files(&self.root, &self.root, &mut ids);
        ids
    }
}

/// Collects project files that autocompletion may offer (sources, images,
/// data, bibliographies). Skips hidden directories and common build output.
fn collect_files(root: &Path, dir: &Path, out: &mut Vec<FileId>) {
    const SKIP: &[&str] = &["target", "node_modules"];
    const EXT: &[&str] = &[
        "typ", "bib", "yml", "yaml", "json", "csv", "toml", "xml", "txt", "png", "jpg", "jpeg",
        "gif", "svg", "pdf", "webp",
    ];
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            if !SKIP.contains(&name.as_ref()) {
                collect_files(root, &path, out);
            }
        } else if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| EXT.contains(&e.to_ascii_lowercase().as_str()))
            && let Some(rel) = relative_slash_path(root, &path)
            && let Ok(id) = project_file_id(&rel)
        {
            out.push(id);
        }
    }
}

/// `path` relative to `root` with `/` separators, if it lies inside `root`.
pub fn relative_slash_path(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Option<Vec<&str>> = rel.components().map(|c| c.as_os_str().to_str()).collect();
    Some(parts?.join("/"))
}

impl From<FileError> for CoreError {
    fn from(e: FileError) -> Self {
        CoreError::File(String::new(), e)
    }
}
