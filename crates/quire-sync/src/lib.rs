//! Forward and inverse search between Typst sources and the compiled PDF.
//!
//! CONTRACT (fixed, do not change signatures): implemented in wave 1.

use std::num::NonZeroUsize;

use quire_core::text::{byte_to_pos, pos_to_byte};
use quire_core::types::{JumpTarget, PdfPoint, Pos, SourceLocation};
use quire_core::typst::introspection::PagedPosition;
use quire_core::typst::layout::{Abs, Frame, FrameItem, Point};
use quire_core::typst_ide::{self, Jump};
use quire_core::typst_layout::PagedDocument;
use quire_core::typst_syntax::{LinkedNode, Side, Source, Span, SyntaxKind};
use quire_core::{CoreResult, QuireWorld};

/// Editor -> PDF: all PDF points that correspond to the cursor `pos` in the
/// project file `path`. Empty if nothing in the document comes from there.
///
/// Each point lies on the baseline of the text line, at the left edge of the
/// glyph after the cursor (one point per page the text appears on).
pub fn jump_from_cursor(
    world: &impl QuireWorld,
    document: &PagedDocument,
    path: &str,
    pos: Pos,
) -> CoreResult<Vec<PdfPoint>> {
    let source = world.source_at(path)?;
    let Some(cursor) = pos_to_byte(&source, pos) else {
        return Ok(Vec::new());
    };

    // `typst_ide` decides which pages contain the text node at the cursor and
    // where it starts; we refine that to the glyph at the cursor.
    let node = text_leaf_at(&source, cursor);
    let points = typst_ide::jump_from_cursor(document, &source, cursor)
        .into_iter()
        .map(|position| {
            let index = position.page.get() - 1;
            let refined = node.and_then(|(span, rel)| {
                let page = document.pages().get(index)?;
                glyph_at(&page.frame, span, rel).map(|(_, point)| point)
            });
            to_pdf_point(index, refined.unwrap_or(position.point))
        })
        .collect();
    Ok(points)
}

/// PDF -> editor: what a click at `point` leads to.
pub fn jump_from_click(
    world: &impl QuireWorld,
    document: &PagedDocument,
    point: PdfPoint,
) -> Option<JumpTarget> {
    if !point.x.is_finite() || !point.y.is_finite() {
        return None;
    }
    let page = usize::try_from(point.page).ok()?;
    if page >= document.pages().len() {
        return None;
    }
    let position = PagedPosition {
        page: NonZeroUsize::new(page + 1)?,
        point: Point::new(Abs::pt(point.x), Abs::pt(point.y)),
    };

    match typst_ide::jump_from_click(world, document, &position)? {
        Jump::File(id, byte) => {
            let path = world.project_path(id)?;
            let source = world.source(id).ok()?;
            Some(JumpTarget::Source {
                location: SourceLocation {
                    path,
                    pos: byte_to_pos(&source, byte),
                },
            })
        }
        Jump::Url(url) => Some(JumpTarget::Url {
            url: url.to_string(),
        }),
        Jump::Position(position) => Some(JumpTarget::Position {
            point: to_pdf_point(position.page.get() - 1, position.point),
        }),
    }
}

fn to_pdf_point(page: usize, point: Point) -> PdfPoint {
    PdfPoint {
        page: page as u32,
        x: point.x.to_pt(),
        y: point.y.to_pt(),
    }
}

/// Span of the text leaf at `cursor` and the cursor's byte offset within it,
/// chosen the same way as in [`typst_ide::jump_from_cursor`].
fn text_leaf_at(source: &Source, cursor: usize) -> Option<(Span, usize)> {
    fn is_text(node: &LinkedNode) -> bool {
        matches!(node.kind(), SyntaxKind::Text | SyntaxKind::MathText)
    }

    let root = LinkedNode::new(source.root());
    let node = root
        .leaf_at(cursor, Side::Before)
        .filter(is_text)
        .or_else(|| root.leaf_at(cursor, Side::After).filter(is_text))?;
    Some((node.span(), cursor.saturating_sub(node.offset())))
}

/// Position of the glyph of `span` at byte offset `rel` within its syntax
/// node: the glyph with the largest span offset not after `rel`. If `rel` is
/// past that glyph's text, the point is moved behind the glyph.
///
/// Returns the chosen span offset together with the point in `frame`.
fn glyph_at(frame: &Frame, span: Span, rel: usize) -> Option<(usize, Point)> {
    let mut best: Option<(usize, Point)> = None;
    let mut consider = |candidate: (usize, Point)| {
        if best.is_none_or(|(offset, _)| candidate.0 > offset) {
            best = Some(candidate);
        }
    };

    for &(mut pos, ref item) in frame.items() {
        match item {
            FrameItem::Group(group) => {
                if let Some((offset, point)) = glyph_at(&group.frame, span, rel) {
                    consider((offset, pos + point.transform(group.transform)));
                }
            }
            FrameItem::Text(text) => {
                for glyph in &text.glyphs {
                    let width = glyph.x_advance.at(text.size);
                    let offset = usize::from(glyph.span.1);
                    if glyph.span.0 == span && offset <= rel {
                        let mut point = pos;
                        if rel >= offset + glyph.range().len() {
                            point.x += width;
                        }
                        consider((offset, point));
                    }
                    pos.x += width;
                }
            }
            _ => {}
        }
    }

    best
}
