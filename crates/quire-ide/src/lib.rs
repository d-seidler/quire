//! Autocompletion for the editor.
//!
//! CONTRACT (fixed, do not change signatures): implemented in wave 1.

use quire_core::text::{byte_to_pos, pos_to_byte};
use quire_core::types::{CompletionItem, CompletionKind, Completions, Pos};
use quire_core::typst_layout::PagedDocument;
use quire_core::{CoreResult, QuireWorld};
use typst_ide::{Completion, CompletionKind as IdeKind};

/// Completions at `pos` in the project file `path`.
///
/// `document` is the last good compilation (enables label and introspection
/// based completions). `explicit` is `true` when the user requested completion
/// (Ctrl+Space) instead of it being triggered by typing.
pub fn autocomplete(
    world: &impl QuireWorld,
    document: Option<&PagedDocument>,
    path: &str,
    pos: Pos,
    explicit: bool,
) -> CoreResult<Option<Completions>> {
    let source = world.source_at(path)?;
    let Some(cursor) = pos_to_byte(&source, pos) else {
        return Ok(None);
    };
    let Some((from, completions)) =
        typst_ide::autocomplete(world, document, &source, cursor, explicit)
    else {
        return Ok(None);
    };
    // Typst-IDE answers with an empty list when nothing applies.
    if completions.is_empty() {
        return Ok(None);
    }
    Ok(Some(Completions {
        from: byte_to_pos(&source, from),
        items: completions.into_iter().map(convert).collect(),
    }))
}

/// Converts a Typst-IDE completion into the contract type.
fn convert(completion: Completion) -> CompletionItem {
    let mut detail = completion.detail.map(|d| d.to_string());
    let kind = match completion.kind {
        IdeKind::Syntax => CompletionKind::Syntax,
        IdeKind::Func => CompletionKind::Func,
        IdeKind::Type => CompletionKind::Type,
        IdeKind::Param => CompletionKind::Param,
        IdeKind::Constant => CompletionKind::Constant,
        IdeKind::Path => CompletionKind::Path,
        IdeKind::Package => CompletionKind::Package,
        IdeKind::Label => CompletionKind::Label,
        IdeKind::Font => CompletionKind::Font,
        IdeKind::Symbol(symbol) => {
            if detail.as_deref().is_none_or(str::is_empty) {
                detail = Some(symbol.to_string());
            }
            CompletionKind::Symbol
        }
    };
    CompletionItem {
        label: completion.label.to_string(),
        kind,
        apply: completion.apply.map(|a| a.to_string()),
        detail,
    }
}
