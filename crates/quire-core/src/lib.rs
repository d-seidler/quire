//! Core of the Typst writing app: project world, compilation and the shared
//! types of the frontend contract.
//!
//! The other crates build on this one:
//! - `quire-sync` maps editor positions to PDF points and back,
//! - `quire-ide` provides autocompletion,
//! - `quire-project` handles the file tree, watching and search/replace.

mod compiler;
mod error;
mod memory;
pub mod text;
pub mod types;
#[cfg(feature = "native")]
mod world;

pub use compiler::Compiler;
pub use error::{CoreError, CoreResult};
pub use memory::{MemoryWorld, QuireWorld};
#[cfg(feature = "native")]
pub use world::{ProjectWorld, relative_slash_path};

/// Re-exports so dependent crates use exactly the same Typst versions.
pub use {typst, typst_ide, typst_layout, typst_syntax};
