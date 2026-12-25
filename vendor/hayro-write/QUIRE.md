# hayro-write 0.7.0, Quire fork

Copy of `hayro-write` 0.7.0 from crates.io (Apache-2.0 OR MIT, Laurenz Stampfl),
pulled in through `[patch.crates-io]` in the workspace `Cargo.toml`.

## Change

`write_xobject` no longer wraps every embedded page in an isolated
transparency group. The group is written only when `transparency::needs_group`
finds something that can depend on it:

- the page has its own `/Group` (pdfTeX copies it in that case too),
- a graphics state with a soft mask (`/SMask` other than `/None`),
- a blend mode other than Normal/Compatible,
- a nested form XObject that is itself a transparency group,
- or a resource tree too large to check (more than 10 000 dictionaries).

Everything else (opaque content, constant opacity `ca`/`CA`, image soft masks)
looks the same with and without the group according to the PDF specification,
so the group is left out.

## Why

Apple PDFKit (Preview, Safari, iOS) shifts tiling patterns that are drawn
inside any transparency group, isolated or not. MATLAB (Qt PDF backend) draws
spectrograms and colour bars as tiling patterns, so in Typst PDFs those plots
came out displaced and wrapped around in Preview, while PDF.js, Poppler,
MuPDF and Acrobat showed them correctly. pdfTeX output of the same figures is
fine because pdfTeX adds no group.

The upstream group was added for typst/typst#7269 (soft masks in Apple
viewers); those PDFs still get it.

## Updating

When typst moves to a newer hayro-write: copy the new crate here, re-apply the
change in `src/lib.rs` (`write_xobject`) and `src/transparency.rs`, and run
`cargo test -p quire-core pdf_einbettung`. If upstream has fixed it, remove
the fork and the `[patch.crates-io]` entry.
