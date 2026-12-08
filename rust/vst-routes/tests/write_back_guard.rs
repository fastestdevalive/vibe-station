//! Guard: a spawn/resume/toggle job must write its (possibly stale) cloned
//! `SessionRecord` back with `overwrite_preserving_explicit_name`, never a plain
//! `*s = clone;` — the clone can predate a user rename or `vst agent name`
//! landing during the spawn's await, and a plain assignment silently reverts it.

use std::fs;
use std::path::Path;

fn is_plain_whole_record_write_back(line: &str) -> bool {
    let t = line.trim();
    let Some(rest) = t.strip_prefix("*s = ") else {
        return false;
    };
    let rest = rest.strip_suffix(';').unwrap_or("");
    let ident = rest.strip_suffix(".clone()").unwrap_or(rest);
    !ident.is_empty() && ident.chars().all(|c| c.is_ascii_lowercase() || c == '_')
}

#[test]
fn no_plain_session_write_backs_in_routes() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut offenders = Vec::new();
    let mut stack = vec![src];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|e| e == "rs") {
                let text = fs::read_to_string(&path).unwrap();
                for (i, line) in text.lines().enumerate() {
                    if is_plain_whole_record_write_back(line) {
                        offenders.push(format!("{}:{}", path.display(), i + 1));
                    }
                }
            }
        }
    }
    assert!(
        offenders.is_empty(),
        "use `s.overwrite_preserving_explicit_name(clone)` instead of `*s = clone;` at: {offenders:?}"
    );
}

#[test]
fn guard_matches_the_pattern_it_forbids() {
    assert!(is_plain_whole_record_write_back(
        "        *s = ms_clone.clone();"
    ));
    assert!(is_plain_whole_record_write_back("*s = upd;"));
    assert!(!is_plain_whole_record_write_back(
        "s.overwrite_preserving_explicit_name(upd.clone());"
    ));
    assert!(!is_plain_whole_record_write_back(
        "*s = SessionRecord { .. };"
    ));
}
