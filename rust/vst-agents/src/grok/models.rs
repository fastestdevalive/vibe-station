//! Parse `grok models` stdout into bare model ids and Codex-style effort rows.
//!
//! Which efforts a model takes is not in `grok models` output, and ACP only
//! reports them for a session's current model, so they come from grok's own
//! model catalog cache, `$GROK_HOME/models_cache.json` (the `/v1/models` rows
//! grok fetched). Only `models.<id>.info.supports_reasoning_effort` and
//! `models.<id>.info.reasoning_efforts[].value` are read; the file's other
//! fields (account identity among them) are never looked at or logged.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::Value;

/// Display order of the effort rows; a value grok lists outside it sorts last.
const EFFORT_ORDER: &[&str] = &["low", "medium", "high", "xhigh"];

/// The cache is a few KiB; anything far larger is not the file we expect.
const MAX_CACHE_BYTES: u64 = 1024 * 1024;

/// Per-model effort values, read from grok's catalog cache. Missing,
/// oversized or unparsable → empty, which leaves every model on its bare row.
pub(crate) fn read_effort_catalog(grok_home: &Path) -> HashMap<String, Vec<String>> {
    let path = grok_home.join("models_cache.json");
    let small_file = path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= MAX_CACHE_BYTES);
    if !small_file {
        return HashMap::new();
    }
    std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .map(|cache| parse_effort_catalog(&cache))
        .unwrap_or_default()
}

/// `models.<id>.info.reasoning_efforts[].value` per model id, in
/// [`EFFORT_ORDER`]; empty for a model that does not support effort. Models
/// whose entry is malformed are left out.
fn parse_effort_catalog(cache: &Value) -> HashMap<String, Vec<String>> {
    let Some(models) = cache.get("models").and_then(Value::as_object) else {
        return HashMap::new();
    };
    models
        .iter()
        .filter_map(|(id, entry)| {
            let info = entry.get("info")?;
            if info
                .get("supports_reasoning_effort")
                .and_then(Value::as_bool)
                == Some(false)
            {
                return Some((id.clone(), Vec::new()));
            }
            let mut levels: Vec<String> = info
                .get("reasoning_efforts")?
                .as_array()?
                .iter()
                .filter_map(|e| e.get("value")?.as_str())
                // Values become part of the stored `[effort=…]` string.
                .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_lowercase()))
                .map(str::to_owned)
                .collect();
            let rank = |v: &String| {
                EFFORT_ORDER
                    .iter()
                    .position(|o| o == v)
                    .unwrap_or(EFFORT_ORDER.len())
            };
            levels.sort_by_key(rank);
            levels.dedup();
            Some((id.clone(), levels))
        })
        .collect()
}

/// Lines under `Available models:` look like `  - composer-2.5` or `  * grok-4.7 (default)`.
pub(crate) fn parse_grok_list_models(stdout: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    stdout
        .lines()
        .filter_map(|line| {
            let mut rest = line.trim();
            if let Some(stripped) = rest.strip_prefix('-') {
                rest = stripped.trim();
            } else if let Some(stripped) = rest.strip_prefix('*') {
                rest = stripped.trim();
            } else {
                return None;
            }
            if let Some(idx) = rest.find(" (default)") {
                rest = rest[..idx].trim();
            }
            if rest.is_empty() {
                return None;
            }
            Some(rest.to_string())
        })
        .filter(|id| seen.insert(id.clone()))
        .collect()
}

/// Each id's bare row first (the regular version, so pickers default to it),
/// then a `base[effort=level]` row per effort `efforts` lists for it. An id
/// `efforts` does not know gets its bare row only, which grok always accepts.
pub(crate) fn expand_grok_models_with_effort(
    bases: Vec<String>,
    efforts: &HashMap<String, Vec<String>>,
) -> Vec<String> {
    let mut out = Vec::new();
    for base in bases {
        let levels = efforts.get(&base).map(Vec::as_slice).unwrap_or_default();
        out.extend(levels.iter().map(|level| format!("{base}[effort={level}]")));
        // Bare row in front of its own effort rows.
        let at = out.len() - levels.len();
        out.insert(at, base);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = r#"You are logged in with cursor.com.

Default model: grok-4.7

Available models:
  - default
  * grok-4.7 (default)
  - grok-4.6
  - composer-2.5
  - claude-opus-5-5
"#;

    #[test]
    fn parses_bullet_lines_and_strips_default_suffix() {
        assert_eq!(
            parse_grok_list_models(FIXTURE),
            vec![
                "default".to_string(),
                "grok-4.7".to_string(),
                "grok-4.6".to_string(),
                "composer-2.5".to_string(),
                "claude-opus-5-5".to_string(),
            ]
        );
    }

    #[test]
    fn empty_stdout_yields_empty_list() {
        assert!(parse_grok_list_models("").is_empty());
        assert!(parse_grok_list_models("no bullet lines\n").is_empty());
    }

    /// Effort fields of a real `models_cache.json` (grok 1.0.112); every other
    /// field, account identity included, removed.
    fn fixture_catalog() -> HashMap<String, Vec<String>> {
        parse_effort_catalog(
            &serde_json::from_str(include_str!("../../tests/fixtures/grok/models_cache.json"))
                .unwrap(),
        )
    }

    #[test]
    fn each_model_lists_only_the_efforts_grok_gives_it() {
        let bases = ["grok-4.7", "grok-4.5", "composer-2.5", "default"].map(String::from);
        assert_eq!(
            expand_grok_models_with_effort(bases.to_vec(), &fixture_catalog()),
            [
                "grok-4.7",
                "grok-4.7[effort=low]",
                "grok-4.7[effort=medium]",
                "grok-4.7[effort=high]",
                "grok-4.7[effort=xhigh]",
                "grok-4.5",
                "grok-4.5[effort=low]",
                "grok-4.5[effort=medium]",
                "grok-4.5[effort=high]",
                "composer-2.5",
                "default",
            ]
        );
    }

    #[test]
    fn a_missing_or_odd_cache_leaves_bare_rows_only() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_effort_catalog(dir.path()).is_empty());
        std::fs::write(dir.path().join("models_cache.json"), "not json").unwrap();
        assert!(read_effort_catalog(dir.path()).is_empty());
        let odd = serde_json::json!({"models": {
            "a": {"info": {"reasoning_efforts": "high"}},
            "b": {"info": {"supports_reasoning_effort": false,
                           "reasoning_efforts": [{"value": "high"}]}},
            "c": {"info": {"reasoning_efforts": [{"value": "HIGH"}, {"value": "x]y"}, {}, {"value": "high"}]}},
        }});
        let catalog = parse_effort_catalog(&odd);
        assert_eq!(catalog.get("a"), None);
        assert_eq!(catalog["b"], Vec::<String>::new());
        assert_eq!(catalog["c"], ["high"]);
        assert_eq!(
            expand_grok_models_with_effort(vec!["a".into(), "b".into()], &catalog),
            ["a", "b"]
        );
    }

    #[test]
    fn the_cache_file_is_read_from_grok_home() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("models_cache.json"),
            include_str!("../../tests/fixtures/grok/models_cache.json"),
        )
        .unwrap();
        assert_eq!(read_effort_catalog(dir.path()), fixture_catalog());
    }
}
