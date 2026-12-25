//! Small helpers: path rules, atomic writes, project tree scan, minimal text change.

use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::TreeEntry;

/// Suffix of the temp files of [`write_atomic`]; ignored in the tree and by the watcher.
pub(crate) const TMP_SUFFIX: &str = ".quire-tmp";

/// Checks a project-relative path (`/` separators, no empty, absolute or `..`
/// parts) and returns it normalized (no `.` parts, no trailing `/`).
pub(crate) fn check_rel(path: &str) -> Result<String, String> {
    let bad = || format!("Ungültiger Pfad: {path:?}");
    if path.is_empty() || path.starts_with('/') || path.contains('\\') || path.contains('\0') {
        return Err(bad());
    }
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => continue,
            ".." => return Err(bad()),
            p => parts.push(p),
        }
    }
    if parts.is_empty() {
        return Err(bad());
    }
    // Windows drive prefixes like `C:` would make `join` leave the root.
    let joined = parts.join("/");
    if Path::new(&joined)
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err(bad());
    }
    Ok(joined)
}

/// Project-relative `/` path of `abs` below `root`, if it is inside.
pub(crate) fn rel_of(root: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(root).ok()?;
    let parts: Vec<_> = rel
        .components()
        .map(|c| match c {
            Component::Normal(s) => s.to_str().map(str::to_string),
            _ => None,
        })
        .collect::<Option<_>>()?;
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// Writes via a temp file in the same directory and a rename, so readers never
/// see a half-written file. Creates missing parent directories.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("datei");
    let tmp = dir.join(format!(
        ".{name}.{}{TMP_SUFFIX}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// True for paths not shown in the tree and ignored by the watcher: the
/// server's data dir, `.git` folders and temp files.
pub(crate) fn is_excluded(rel: &str, excluded: &[String]) -> bool {
    excluded
        .iter()
        .any(|ex| rel == ex || rel.starts_with(&format!("{ex}/")))
        || rel
            .split('/')
            .any(|p| p == ".git" || p.ends_with(TMP_SUFFIX))
}

pub(crate) fn entry_for(root: &Path, rel: &str) -> Option<TreeEntry> {
    let meta = std::fs::metadata(root.join(rel)).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some(TreeEntry {
        path: rel.to_string(),
        is_dir: meta.is_dir(),
        size: if meta.is_dir() { 0 } else { meta.len() },
        mtime,
    })
}

/// All files and directories below `root` (hidden ones included), sorted by path.
pub(crate) fn scan_tree(root: &Path, excluded: &[String]) -> Vec<TreeEntry> {
    let mut out = Vec::new();
    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            let abs = entry.path();
            let Some(rel) = rel_of(root, &abs) else {
                continue;
            };
            if is_excluded(&rel, excluded) {
                continue;
            }
            // Do not follow symlinked directories out of the root.
            let is_link = entry.file_type().is_ok_and(|t| t.is_symlink());
            if let Some(e) = entry_for(root, &rel) {
                if e.is_dir && !is_link {
                    stack.push(abs);
                }
                out.push(e);
            }
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// Minimal change from `old` to `new` in UTF-16 units: `(index, delete_len, insert)`.
/// None if equal.
pub(crate) fn minimal_change(old: &str, new: &str) -> Option<(u32, u32, String)> {
    if old == new {
        return None;
    }
    let a: Vec<u16> = old.encode_utf16().collect();
    let b: Vec<u16> = new.encode_utf16().collect();
    let mut pre = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    // Never split a surrogate pair.
    if pre > 0 && is_high_surrogate(a[pre - 1]) {
        pre -= 1;
    }
    let max_suf = a.len().min(b.len()) - pre;
    let mut suf = a
        .iter()
        .rev()
        .zip(b.iter().rev())
        .take(max_suf)
        .take_while(|(x, y)| x == y)
        .count();
    if suf > 0 && is_low_surrogate(a[a.len() - suf]) {
        suf -= 1;
    }
    let insert = String::from_utf16_lossy(&b[pre..b.len() - suf]);
    Some((pre as u32, (a.len() - suf - pre) as u32, insert))
}

fn is_high_surrogate(u: u16) -> bool {
    (0xD800..0xDC00).contains(&u)
}

fn is_low_surrogate(u: u16) -> bool {
    (0xDC00..0xE000).contains(&u)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply(old: &str, change: Option<(u32, u32, String)>) -> String {
        let Some((i, d, ins)) = change else {
            return old.to_string();
        };
        let mut u: Vec<u16> = old.encode_utf16().collect();
        let tail = u.split_off(i as usize);
        u.extend(ins.encode_utf16());
        u.extend(&tail[d as usize..]);
        String::from_utf16(&u).unwrap()
    }

    #[test]
    fn minimal_change_roundtrips() {
        let cases = [
            ("", "abc"),
            ("abc", ""),
            ("hallo welt", "hallo schöne welt"),
            ("aaa", "aa"),
            ("x😀y", "x😁y"),
            ("😀", "😀😀"),
            ("abc", "abc"),
        ];
        for (a, b) in cases {
            assert_eq!(apply(a, minimal_change(a, b)), b, "{a:?} -> {b:?}");
        }
        assert_eq!(
            minimal_change("hallo welt", "hallo schöne welt"),
            Some((6, 0, "schöne ".into()))
        );
    }

    #[test]
    fn paths_are_checked() {
        assert_eq!(check_rel("a/./b.typ").unwrap(), "a/b.typ");
        for bad in ["", "/etc/passwd", "../x", "a/../../x", "a\\b", "."] {
            assert!(check_rel(bad).is_err(), "{bad}");
        }
    }
}
