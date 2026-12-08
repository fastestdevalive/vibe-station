//! Parse `grok models` stdout into bare model ids and Codex-style effort rows.

use std::collections::HashSet;

use super::acp::split_effort;

/// Reasoning levels accepted by `grok agent --reasoning-effort` / ACP `reasoning_effort`.
pub const GROK_EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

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

fn grok_model_id_offers_effort_variants(base: &str) -> bool {
    !base.is_empty() && base != "default" && base.starts_with("grok-")
}

/// Expand each native `grok-*` id into its regular (plain base) row first, then the
/// `base[effort=level]` rows. The plain row keeps the regular version selectable and
/// first, so pickers default to regular; other ids stay as-is.
pub(crate) fn expand_grok_models_with_effort(bases: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for base in bases {
        if grok_model_id_offers_effort_variants(&base) {
            out.push(base.clone());
            for level in GROK_EFFORT_LEVELS {
                out.push(format!("{base}[effort={level}]"));
            }
        } else {
            out.push(base);
        }
    }
    out
}

/// Catalog membership for stored mode/session model strings.
pub(crate) fn grok_model_allowed_in_catalog(stored: &str, catalog: &[String]) -> bool {
    if catalog.iter().any(|m| m == stored) {
        return true;
    }
    let (base, effort) = split_effort(stored);
    let Some(effort) = effort else {
        if grok_model_id_offers_effort_variants(&base) {
            return false;
        }
        return catalog.iter().any(|m| m.as_str() == base);
    };
    if !GROK_EFFORT_LEVELS.iter().any(|l| *l == effort) {
        return false;
    }
    let synthetic = format!("{base}[effort={effort}]");
    catalog.iter().any(|m| m.as_str() == synthetic)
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

    #[test]
    fn expand_adds_effort_rows_for_grok_prefix_only() {
        let bases = vec![
            "grok-4.6".to_string(),
            "composer-2.5".to_string(),
            "default".to_string(),
        ];
        let expanded = expand_grok_models_with_effort(bases);
        // Regular (plain base) row stays and sorts first, so pickers default to it.
        assert_eq!(expanded.first(), Some(&"grok-4.6".to_string()));
        assert!(expanded.contains(&"composer-2.5".to_string()));
        assert!(expanded.contains(&"grok-4.6[effort=high]".to_string()));
        assert!(!expanded.iter().any(|m| m.starts_with("composer-2.5[effort=")));
        assert_eq!(expanded.iter().filter(|m| m.starts_with("grok-4.6[effort=")).count(), 5);
    }

    #[test]
    fn catalog_allows_effort_rows_and_non_grok_bases() {
        let catalog = vec![
            "grok-4.6[effort=high]".to_string(),
            "composer-2.5".to_string(),
        ];
        assert!(!grok_model_allowed_in_catalog("grok-4.6", &catalog));
        // New-style catalogs carry the regular row, which is then allowed as-is.
        let with_regular = vec![
            "grok-4.6".to_string(),
            "grok-4.6[effort=low]".to_string(),
            "grok-4.6[effort=high]".to_string(),
            "composer-2.5".to_string(),
        ];
        assert!(grok_model_allowed_in_catalog("grok-4.6", &with_regular));
        assert!(grok_model_allowed_in_catalog(
            "grok-4.6[effort=low]",
            &with_regular
        ));
        assert!(grok_model_allowed_in_catalog(
            "grok-4.6[effort=high]",
            &catalog
        ));
        assert!(grok_model_allowed_in_catalog("composer-2.5", &catalog));
        assert!(!grok_model_allowed_in_catalog("grok-4.6[effort=notalevel]", &catalog));
        assert!(!grok_model_allowed_in_catalog("missing[effort=high]", &catalog));
    }
}