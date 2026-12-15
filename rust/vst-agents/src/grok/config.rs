//! The session's model and effort as a process-local `GROK_CONFIG` overlay.
//!
//! `--model` / `--reasoning-effort` make grok save both as the user's global
//! defaults; the overlay applies to the launched process only (grok user guide,
//! `05-configuration.md` § "Injecting config with GROK_CONFIG"). The value is
//! never logged: it carries whatever overlay the daemon inherited.

use std::collections::BTreeMap;

use serde_json::{Map, Value};

use super::acp::split_effort;

/// `inherited` plus `models.default` / `models.default_reasoning_effort` for
/// `model`, or `None` when `model` names none. An inherited value that is not a
/// JSON object is dropped (grok ignores it too).
fn config_overlay(inherited: Option<&str>, model: &str) -> Option<String> {
    let (id, effort) = split_effort(model);
    if id.is_empty() {
        return None;
    }
    let mut root = inherited.and_then(parse_object).unwrap_or_default();
    let mut models = match root.remove("models") {
        Some(Value::Object(models)) => models,
        _ => Map::new(),
    };
    models.insert("default".into(), id.into());
    if let Some(effort) = effort {
        models.insert("default_reasoning_effort".into(), effort.into());
    }
    root.insert("models".into(), models.into());
    Some(Value::Object(root).to_string())
}

fn parse_object(raw: &str) -> Option<Map<String, Value>> {
    serde_json::from_str(raw).ok()
}

/// Whether a user's `GROK_CONFIG_PATH` file overlay is in force with no valid
/// inline `GROK_CONFIG` to merge into. `GROK_CONFIG` wins over
/// `GROK_CONFIG_PATH`, so setting it then would silently drop that file (which
/// can hold env filters): the model overlay is left out instead.
fn file_overlay_in_force(inherited: Option<&str>, inherited_path: Option<&str>) -> bool {
    inherited.and_then(parse_object).is_none() && inherited_path.is_some_and(|p| !p.is_empty())
}

/// The env to add for `model`: nothing while a user's file overlay is in force
/// ([`file_overlay_in_force`]; [`env_warning`] says so to the user). Rich Chat
/// still applies the model and effort, over `session/set_config_option`.
fn overlay_env(
    inherited: Option<&str>,
    inherited_path: Option<&str>,
    model: &str,
) -> BTreeMap<String, String> {
    if file_overlay_in_force(inherited, inherited_path) {
        return BTreeMap::new();
    }
    config_overlay(inherited, model)
        .map(|overlay| BTreeMap::from([("GROK_CONFIG".to_string(), overlay)]))
        .unwrap_or_default()
}

fn daemon_var(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// [`overlay_env`] over the daemon's own environment.
pub(super) fn model_env(model: &str) -> BTreeMap<String, String> {
    overlay_env(
        daemon_var("GROK_CONFIG").as_deref(),
        daemon_var("GROK_CONFIG_PATH").as_deref(),
        model,
    )
}

/// The user-facing reason Terminal sessions do not get the mode's model, for
/// `AgentPlugin::launch_env_warning`. One text for the chat row and the doctor
/// row, so it names both channels. Names the variables only, never values.
fn warning_for(inherited: Option<&str>, inherited_path: Option<&str>) -> Option<String> {
    file_overlay_in_force(inherited, inherited_path).then(|| {
        "GROK_CONFIG_PATH is set in the daemon's environment without a valid \
         GROK_CONFIG, so grok Terminal sessions take the model and reasoning \
         effort from that config file, not from the mode. Rich Chat still uses \
         the picked model and effort. Unset GROK_CONFIG_PATH for the daemon (or \
         put the settings in GROK_CONFIG) to apply them in Terminal too."
            .to_string()
    })
}

/// [`warning_for`] over the daemon's own environment.
pub(super) fn env_warning() -> Option<String> {
    warning_for(
        daemon_var("GROK_CONFIG").as_deref(),
        daemon_var("GROK_CONFIG_PATH").as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn value(overlay: Option<String>) -> Value {
        serde_json::from_str(&overlay.expect("overlay")).unwrap()
    }

    #[test]
    fn overlay_holds_the_model_and_effort() {
        assert_eq!(
            value(config_overlay(None, "grok-4.6[effort=low]")),
            json!({"models": {"default": "grok-4.6", "default_reasoning_effort": "low"}})
        );
        assert_eq!(
            value(config_overlay(None, "grok-4.6")),
            json!({"models": {"default": "grok-4.6"}})
        );
        assert_eq!(config_overlay(None, ""), None);
        assert_eq!(config_overlay(Some(r#"{"features":{}}"#), ""), None);
    }

    #[test]
    fn inherited_keys_survive_the_merge() {
        let inherited = r#"{"features":{"x":false},"models":{"web_search":"w","default":"old"}}"#;
        assert_eq!(
            value(config_overlay(Some(inherited), "grok-4.6")),
            json!({
                "features": {"x": false},
                "models": {"web_search": "w", "default": "grok-4.6"},
            })
        );
        for invalid in ["", "not json", "[1]"] {
            assert_eq!(
                value(config_overlay(Some(invalid), "grok-4.6")),
                json!({"models": {"default": "grok-4.6"}})
            );
        }
    }

    #[test]
    fn a_users_file_overlay_is_not_shadowed() {
        assert!(overlay_env(None, Some("/x.toml"), "grok-4.6").is_empty());
        assert!(overlay_env(Some("bad"), Some("/x.toml"), "grok-4.6").is_empty());
        // A valid inline overlay already wins over the file, so merging is safe.
        assert!(overlay_env(Some("{}"), Some("/x.toml"), "grok-4.6").contains_key("GROK_CONFIG"));
        assert!(overlay_env(None, None, "grok-4.6").contains_key("GROK_CONFIG"));
        assert!(overlay_env(None, None, "").is_empty());
    }

    #[test]
    fn a_skipped_overlay_is_explained_without_values() {
        let warning = warning_for(None, Some("/secret/x.toml")).expect("warning");
        assert!(warning.contains("GROK_CONFIG_PATH"), "{warning}");
        assert!(warning.contains("Terminal sessions take"), "{warning}");
        assert!(warning.contains("Rich Chat still uses"), "{warning}");
        assert!(!warning.contains("/secret"), "{warning}");
        assert!(warning_for(Some("bad"), Some("/x.toml")).is_some());
        assert_eq!(warning_for(Some("{}"), Some("/x.toml")), None);
        assert_eq!(warning_for(None, None), None);
        assert_eq!(warning_for(None, Some("")), None);
    }
}
