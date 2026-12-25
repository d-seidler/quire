//! Conversion between byte offsets and LSP-style [`Pos`] values.

use typst::syntax::Source;

use crate::types::{Pos, TextRange};

/// Byte offset of `pos` in `source`.
///
/// Columns past the end of a line are clamped to the end of that line (before
/// the line break). Returns `None` if the line does not exist.
pub fn pos_to_byte(source: &Source, pos: Pos) -> Option<usize> {
    let lines = source.lines();
    let range = lines.line_to_range(pos.line as usize)?;
    let line_text = &source.text()[range.clone()];
    let content = line_text.trim_end_matches(['\n', '\r']);
    let mut utf16 = 0u32;
    for (offset, ch) in content.char_indices() {
        if utf16 >= pos.character {
            return Some(range.start + offset);
        }
        utf16 += ch.len_utf16() as u32;
    }
    Some(range.start + content.len())
}

/// LSP-style position of the byte offset `byte` in `source`.
///
/// Offsets past the end are clamped to the end of the text.
pub fn byte_to_pos(source: &Source, byte: usize) -> Pos {
    let text = source.text();
    let mut byte = byte.min(text.len());
    while !text.is_char_boundary(byte) {
        byte -= 1;
    }
    let lines = source.lines();
    let line = lines.byte_to_line(byte).unwrap_or(0);
    let start = lines.line_to_byte(line).unwrap_or(0);
    let character: usize = text[start..byte].chars().map(char::len_utf16).sum();
    Pos {
        line: line as u32,
        character: character as u32,
    }
}

/// LSP-style range of the byte range `range` in `source`.
pub fn byte_range_to_range(source: &Source, range: std::ops::Range<usize>) -> TextRange {
    TextRange {
        start: byte_to_pos(source, range.start),
        end: byte_to_pos(source, range.end),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pos(line: u32, character: u32) -> Pos {
        Pos { line, character }
    }

    #[test]
    fn roundtrip_ascii_and_umlauts() {
        let s = Source::detached("ab\nÄöü x\n\u{1F600}z");
        assert_eq!(pos_to_byte(&s, pos(0, 1)), Some(1));
        assert_eq!(pos_to_byte(&s, pos(1, 3)), Some(3 + 6));
        // Emoji is two UTF-16 units, four bytes.
        assert_eq!(pos_to_byte(&s, pos(2, 2)), Some(s.text().len() - 1));
        for byte in [0, 1, 3, 5, 9, 10, s.text().len()] {
            assert_eq!(pos_to_byte(&s, byte_to_pos(&s, byte)), Some(byte));
        }
    }

    #[test]
    fn clamps() {
        let s = Source::detached("ab\r\ncd");
        assert_eq!(pos_to_byte(&s, pos(0, 99)), Some(2));
        assert_eq!(pos_to_byte(&s, pos(5, 0)), None);
        assert_eq!(byte_to_pos(&s, 999), pos(1, 2));
    }
}
