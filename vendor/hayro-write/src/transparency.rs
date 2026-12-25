//! Quire patch: decides whether an embedded page needs a transparency group.
//!
//! Upstream `hayro-write` wraps every page it embeds as an XObject in an
//! isolated transparency group. By the PDF specification (ISO 32000-2,
//! 11.4.7 and 11.6.6) an isolated, non-knockout group that is composited with
//! the Normal blend mode, full opacity and no mask gives the same result as
//! painting its content directly, as long as everything inside uses the
//! Normal (or Compatible) blend mode. Isolation only changes something when a
//! separable or non-separable blend mode would otherwise see the page
//! underneath.
//!
//! The group is not free, though: Apple PDFKit (Preview, Safari, iOS) shifts
//! the phase of tiling patterns that are painted inside any transparency
//! group. MATLAB/Qt and other tools draw raster images such as spectrograms
//! and colour bars as tiling patterns, so with the group they come out
//! displaced and wrapped around in those viewers.
//!
//! So the group is kept wherever it can matter, and also where upstream
//! needs it as a workaround for typst/typst#7269 (soft masks in Apple
//! viewers), and dropped otherwise. That is the same thing pdfTeX does in the
//! common case: it gives the form a group only when the page has one.

use hayro_syntax::object::dict::keys::{
    BM, EXT_G_STATE, FONT, GROUP, PATTERN, RESOURCES, SMASK, SUBTYPE, XOBJECT,
};
use hayro_syntax::object::{Array, Dict, Name, Object, ObjectIdentifier, Stream};
use hayro_syntax::page::{Page, Resources};
use std::collections::HashSet;

/// Upper bound on the number of resource dictionaries we look at. A page
/// beyond that is unusual enough that we keep the group, as upstream does.
const MAX_VISITS: usize = 10_000;

/// Whether the embedded `page` should be wrapped in an isolated transparency
/// group. Errs on the side of `true`.
pub(crate) fn needs_group(page: &Page<'_>) -> bool {
    // The page asks for a group itself: keep it, like pdfTeX does.
    if page.raw().contains_key(GROUP) {
        return true;
    }

    let mut walker = Walker::default();

    // The page resources, including the ones inherited from the page tree.
    let mut resources: Option<&Resources<'_>> = Some(page.resources());
    while let Some(r) = resources {
        walker.queue_parts(
            r.ext_g_states.clone(),
            r.x_objects.clone(),
            r.patterns.clone(),
            r.fonts.clone(),
        );
        resources = r.parent();
    }

    walker.run()
}

#[derive(Default)]
struct Walker<'a> {
    /// Resource dictionaries (`/Resources` of forms, patterns, Type 3 fonts)
    /// still to look at.
    pending: Vec<Dict<'a>>,
    /// Parts of resource dictionaries still to look at, as
    /// (`ExtGState`, `XObject`, `Pattern`, `Font`).
    parts: Vec<(Dict<'a>, Dict<'a>, Dict<'a>, Dict<'a>)>,
    /// Indirect objects already looked at (guards against cycles).
    seen: HashSet<ObjectIdentifier>,
    visits: usize,
}

impl<'a> Walker<'a> {
    fn queue_parts(&mut self, gs: Dict<'a>, xobj: Dict<'a>, pat: Dict<'a>, font: Dict<'a>) {
        self.parts.push((gs, xobj, pat, font));
    }

    fn queue_resources(&mut self, owner: &Dict<'a>) {
        if let Some(resources) = owner.get::<Dict<'a>>(RESOURCES) {
            self.pending.push(resources);
        }
    }

    /// `false` if the object was seen before (and need not be looked at again).
    fn first_visit(&mut self, id: Option<ObjectIdentifier>) -> bool {
        match id {
            Some(id) => self.seen.insert(id),
            None => true,
        }
    }

    /// Returns `true` as soon as something is found that needs the group.
    fn run(mut self) -> bool {
        loop {
            self.visits += 1;
            if self.visits > MAX_VISITS {
                return true;
            }

            if let Some((gs, xobj, pat, font)) = self.parts.pop() {
                if self.scan_ext_g_states(&gs)
                    || self.scan_x_objects(&xobj)
                    || self.scan_patterns(&pat)
                {
                    return true;
                }
                self.scan_fonts(&font);
            } else if let Some(resources) = self.pending.pop() {
                if !self.first_visit(resources.obj_id()) {
                    continue;
                }
                let part = |key| resources.get::<Dict<'a>>(key).unwrap_or_default();
                let parts = (part(EXT_G_STATE), part(XOBJECT), part(PATTERN), part(FONT));
                self.parts.push(parts);
            } else {
                return false;
            }
        }
    }

    fn scan_ext_g_states(&mut self, ext_g_states: &Dict<'a>) -> bool {
        ext_g_states
            .entries()
            .filter_map(|(name, _)| ext_g_states.get::<Dict<'a>>(name.deref_bytes()))
            .any(|gs| ext_g_state_needs_group(&gs))
    }

    fn scan_x_objects(&mut self, x_objects: &Dict<'a>) -> bool {
        let names: Vec<_> = x_objects.keys().collect();
        for name in names {
            let Some(stream) = x_objects.get::<Stream<'a>>(name.deref_bytes()) else {
                continue;
            };
            if !self.first_visit(Some(stream.obj_id())) {
                continue;
            }
            let dict = stream.dict();
            let is_form = dict
                .get::<Name<'_>>(SUBTYPE)
                .is_some_and(|s| s.deref_bytes() == b"Form");
            if !is_form {
                // Images: a soft mask is plain per-pixel alpha and does not
                // depend on a surrounding group.
                continue;
            }
            // A nested transparency group (e.g. knockout, or the ones design
            // tools put around masked content) keeps the outer group too.
            if dict.contains_key(GROUP) {
                return true;
            }
            self.queue_resources(dict);
        }
        false
    }

    fn scan_patterns(&mut self, patterns: &Dict<'a>) -> bool {
        let names: Vec<_> = patterns.keys().collect();
        for name in names {
            match patterns.get::<Object<'a>>(name.deref_bytes()) {
                // Tiling pattern: its cell is a content stream with resources.
                Some(Object::Stream(stream)) => {
                    if self.first_visit(Some(stream.obj_id())) {
                        self.queue_resources(stream.dict());
                    }
                }
                // Shading pattern: may carry its own graphics state.
                Some(Object::Dict(dict)) => {
                    if let Some(gs) = dict.get::<Dict<'a>>(EXT_G_STATE) {
                        if ext_g_state_needs_group(&gs) {
                            return true;
                        }
                    }
                }
                _ => {}
            }
        }
        false
    }

    fn scan_fonts(&mut self, fonts: &Dict<'a>) {
        // Type 3 glyphs are content streams with their own resources.
        let names: Vec<_> = fonts.keys().collect();
        for name in names {
            if let Some(font) = fonts.get::<Dict<'a>>(name.deref_bytes()) {
                if self.first_visit(font.obj_id()) {
                    self.queue_resources(&font);
                }
            }
        }
    }
}

/// A graphics state needs the group if it sets a soft mask or a blend mode
/// other than Normal. Constant opacity (`ca`/`CA`) alone does not.
fn ext_g_state_needs_group(gs: &Dict<'_>) -> bool {
    if let Some(mask) = gs.get::<Object<'_>>(SMASK) {
        let is_none = matches!(&mask, Object::Name(n) if n.deref_bytes() == b"None");
        if !is_none {
            return true;
        }
    }

    match gs.get::<Object<'_>>(BM) {
        None => false,
        Some(Object::Name(n)) => !is_normal_blend(&n),
        // An array lists blend modes in order of preference; the viewer
        // picks the first it knows. Only all-Normal is safe.
        Some(Object::Array(modes)) => !all_normal(&modes),
        Some(_) => true,
    }
}

fn is_normal_blend(name: &Name<'_>) -> bool {
    matches!(name.deref_bytes(), b"Normal" | b"Compatible")
}

fn all_normal(modes: &Array<'_>) -> bool {
    let mut any = false;
    for mode in modes.iter::<Object<'_>>() {
        any = true;
        match mode {
            Object::Name(n) if is_normal_blend(&n) => {}
            _ => return false,
        }
    }
    any
}

trait NameBytes {
    fn deref_bytes(&self) -> &[u8];
}

impl NameBytes for Name<'_> {
    fn deref_bytes(&self) -> &[u8] {
        self.as_ref()
    }
}
