use std::path::PathBuf;

use typst::diag::FileError;

pub type CoreResult<T> = Result<T, CoreError>;

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("{0}: {1}")]
    Io(PathBuf, std::io::Error),
    #[error("not a directory: {0}")]
    NotADirectory(PathBuf),
    #[error("file not found: {0}")]
    NotFound(String),
    #[error("invalid path {0}: {1}")]
    InvalidPath(String, String),
    #[error("{0}: {1}")]
    File(String, FileError),
    #[error("no compiled document yet")]
    NoDocument,
    /// `page` is 0-based; `count` is the number of pages.
    #[error("page {page} out of range (document has {count} pages)")]
    PageOutOfRange { page: usize, count: usize },
    #[error("rendering failed: {0}")]
    Render(String),
}
