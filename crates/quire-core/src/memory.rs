use crate::{CoreError, CoreResult};
use parking_lot::Mutex;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;
use typst::diag::{FileError, FileResult, PackageError};
use typst::foundations::{Bytes, Datetime, Duration};
use typst::syntax::{FileId, RootedPath, Source, VirtualPath, VirtualRoot, package::PackageSpec};
use typst::text::{Font, FontBook};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, World};
use typst_ide::IdeWorld;
use typst_kit::fonts::{FontStore, embedded};

fn rooted_id(root: VirtualRoot, path: &str) -> CoreResult<FileId> {
    let path =
        VirtualPath::new(path).map_err(|e| CoreError::InvalidPath(path.into(), e.to_string()))?;
    Ok(RootedPath::new(root, path).intern())
}

pub trait QuireWorld: World + IdeWorld {
    fn file_id(&self, path: &str) -> CoreResult<FileId> {
        rooted_id(VirtualRoot::Project, path)
    }
    fn project_path(&self, id: FileId) -> Option<String> {
        matches!(id.root(), VirtualRoot::Project)
            .then(|| id.vpath().get_without_slash().to_string())
    }
    fn display_path(&self, id: FileId) -> String {
        let path = id.vpath().get_without_slash();
        match id.root() {
            VirtualRoot::Project => path.to_string(),
            VirtualRoot::Package(spec) => format!("{spec}/{path}"),
        }
    }
    fn source_at(&self, path: &str) -> CoreResult<Source> {
        self.source(self.file_id(path)?)
            .map_err(|e| CoreError::File(path.into(), e))
    }
    fn reset(&mut self);
}

#[cfg(feature = "native")]
impl QuireWorld for crate::ProjectWorld {
    fn reset(&mut self) {
        self.reset();
    }
}

/// Keep parsed syntax trees until their backing bytes are replaced.
struct MemoryFile {
    bytes: Bytes,
    source: OnceLock<FileResult<Source>>,
}

impl From<Bytes> for MemoryFile {
    fn from(bytes: Bytes) -> Self {
        Self {
            bytes,
            source: OnceLock::new(),
        }
    }
}

pub struct MemoryWorld {
    main: FileId,
    library: LazyHash<Library>,
    fonts: FontStore,
    files: HashMap<FileId, MemoryFile>,
    packages: HashSet<PackageSpec>,
    missing: Mutex<BTreeSet<String>>,
    now_ms: f64,
}

impl MemoryWorld {
    pub fn new(main: &str) -> CoreResult<Self> {
        let mut fonts = FontStore::new();
        fonts.extend(embedded());
        Ok(Self {
            main: rooted_id(VirtualRoot::Project, main)?,
            library: LazyHash::new(Library::default()),
            fonts,
            files: HashMap::new(),
            packages: HashSet::new(),
            missing: Mutex::default(),
            now_ms: 0.0,
        })
    }
    pub fn set_main(&mut self, path: &str) -> CoreResult<()> {
        self.main = self.file_id(path)?;
        Ok(())
    }
    pub fn set_file(&mut self, path: &str, bytes: Bytes) -> CoreResult<()> {
        self.files.insert(self.file_id(path)?, bytes.into());
        Ok(())
    }
    pub fn remove(&mut self, path: &str) -> CoreResult<()> {
        let id = self.file_id(path)?;
        let path = id.vpath().get_without_slash();
        let prefix = format!("{path}/");
        self.files.retain(|key, _| {
            !(matches!(key.root(), VirtualRoot::Project)
                && (*key == id || key.vpath().get_without_slash().starts_with(&prefix)))
        });
        Ok(())
    }
    pub fn add_package_file(
        &mut self,
        spec: PackageSpec,
        path: &str,
        bytes: Bytes,
    ) -> CoreResult<()> {
        let id = rooted_id(VirtualRoot::Package(spec.clone()), path)?;
        self.packages.insert(spec);
        self.files.insert(id, bytes.into());
        Ok(())
    }
    pub fn add_font(&mut self, bytes: Bytes) -> usize {
        let mut count = 0;
        for font in Font::iter(bytes) {
            let info = font.info().clone();
            self.fonts.push((font, info));
            count += 1;
        }
        count
    }
    pub fn set_now_ms(&mut self, now_ms: f64) {
        self.now_ms = now_ms;
    }
    pub fn take_missing_packages(&self) -> Vec<String> {
        std::mem::take(&mut *self.missing.lock())
            .into_iter()
            .collect()
    }

    fn lookup(&self, id: FileId) -> FileResult<&MemoryFile> {
        if let VirtualRoot::Package(spec) = id.root()
            && !self.packages.contains(spec)
        {
            self.missing.lock().insert(spec.to_string());
            return Err(FileError::Package(PackageError::NotFound(spec.clone())));
        }
        self.files
            .get(&id)
            .ok_or_else(|| FileError::NotFound(id.vpath().get_without_slash().into()))
    }
}

impl World for MemoryWorld {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }
    fn main(&self) -> FileId {
        self.main
    }
    fn book(&self) -> &LazyHash<FontBook> {
        self.fonts.book()
    }
    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.font(index)
    }
    fn file(&self, id: FileId) -> FileResult<Bytes> {
        Ok(self.lookup(id)?.bytes.clone())
    }
    fn source(&self, id: FileId) -> FileResult<Source> {
        let file = self.lookup(id)?;
        file.source
            .get_or_init(|| {
                let text = std::str::from_utf8(&file.bytes).map_err(|_| FileError::InvalidUtf8)?;
                Ok(Source::new(
                    id,
                    text.strip_prefix('\u{feff}').unwrap_or(text).to_owned(),
                ))
            })
            .clone()
    }
    fn today(&self, offset: Option<Duration>) -> Option<Datetime> {
        let days = ((self.now_ms / 1000.0 + offset.map_or(0.0, |d| d.seconds())) / 86400.0).floor();
        if !(-4371587.0..=2932896.0).contains(&days) {
            return None;
        }
        Some(Datetime::from_ymd(1970, 1, 1)? + Duration::construct(0, 0, 0, days as i64, 0))
    }
}

impl IdeWorld for MemoryWorld {
    fn upcast(&self) -> &dyn World {
        self
    }
    fn files(&self) -> Vec<FileId> {
        let mut files: Vec<_> = self
            .files
            .keys()
            .copied()
            .filter(|id| matches!(id.root(), VirtualRoot::Project))
            .collect();
        files.sort_by(|a, b| {
            a.vpath()
                .get_without_slash()
                .cmp(b.vpath().get_without_slash())
        });
        files
    }
}

impl QuireWorld for MemoryWorld {
    fn reset(&mut self) {
        self.missing.get_mut().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Compiler;

    #[test]
    fn compiles_an_image_then_switches_main_and_reports_a_missing_package() {
        let mut world = MemoryWorld::new("main.typ").unwrap();
        world
            .set_file("main.typ", Bytes::from_string("#image(\"fig/icon.png\")"))
            .unwrap();
        // A one-pixel grayscale PNG with alpha.
        let png: &[u8] = &[
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
            8, 4, 0, 0, 0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 252, 255, 31,
            0, 3, 3, 2, 0, 239, 162, 167, 91, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
        ];
        world.set_file("fig/icon.png", Bytes::new(png)).unwrap();
        world
            .set_file(
                "other.typ",
                Bytes::from_string("#import \"@preview/x:0.1.0\""),
            )
            .unwrap();
        let mut compiler = Compiler::new(world);
        let outcome = compiler.compile();
        assert!(outcome.ok, "{:?}", outcome.diagnostics);
        assert!(compiler.pdf().unwrap().starts_with(b"%PDF"));
        compiler.world_mut().set_main("other.typ").unwrap();
        assert!(!compiler.compile().ok);
        assert_eq!(
            compiler.world().take_missing_packages(),
            ["@preview/x:0.1.0"]
        );
        assert_eq!(compiler.pdf_version(), outcome.pdf_version);
    }

    #[test]
    fn date_uses_the_supplied_milliseconds_and_offset() {
        let mut world = MemoryWorld::new("main.typ").unwrap();
        world.set_now_ms(-1.0);
        assert_eq!(world.today(None), Datetime::from_ymd(1969, 12, 31));
        let offset = Duration::construct(0, 0, 1, 0, 0);
        assert_eq!(world.today(Some(offset)), Datetime::from_ymd(1970, 1, 1));
    }
}
