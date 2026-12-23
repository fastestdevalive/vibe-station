use vst_types::rest::sessions::WaitResult;

use crate::client::{daemon_get, DaemonResult};
use crate::env::get_vst_session;
use crate::output::print_table;
use crate::preflight::preflight;
use crate::send_message::encode_component;

pub const WAIT_USAGE: &str =
    "Usage: vst agent wait [<id>...] [--children] [--all] [--timeout=<secs>] [--json]";

#[derive(Clone, Debug, PartialEq)]
pub struct AgentWaitOptions {
    pub ids: Vec<String>,
    pub children: bool,
    pub all: bool,
    pub timeout_secs: u64,
    pub json: bool,
    pub help: bool,
}

impl Default for AgentWaitOptions {
    fn default() -> Self {
        Self {
            ids: Vec::new(),
            children: false,
            all: false,
            timeout_secs: 300,
            json: false,
            help: false,
        }
    }
}

pub fn parse_agent_wait_options(args: &[String]) -> Result<AgentWaitOptions, String> {
    let mut opts = AgentWaitOptions::default();
    let mut iter = args.iter().peekable();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "-h" | "--help" => opts.help = true,
            "--children" => opts.children = true,
            "--all" => opts.all = true,
            "--json" => opts.json = true,
            "--timeout" => {
                let raw = iter
                    .next()
                    .ok_or_else(|| "--timeout requires an argument".to_string())?;
                opts.timeout_secs = parse_timeout(raw)?;
            }
            s if s.starts_with("--timeout=") => {
                opts.timeout_secs = parse_timeout(s.trim_start_matches("--timeout="))?;
            }
            other if other.starts_with('-') => {
                return Err(format!("Unknown option: {other}"));
            }
            other => opts.ids.push(other.to_string()),
        }
    }
    Ok(opts)
}

fn parse_timeout(raw: &str) -> Result<u64, String> {
    raw.parse::<u64>()
        .map_err(|_| format!("Invalid timeout: {raw} (expected seconds)"))
}

/// Build the root-relative REST path for `GET /sessions/wait`. No `/api`
/// prefix here — `client.rs::api_path` adds it once.
pub fn build_wait_path(
    opts: &AgentWaitOptions,
    vst_session: Option<&str>,
) -> Result<String, String> {
    let vst_session = vst_session.map(str::trim).filter(|s| !s.is_empty());
    let use_children = opts.children || (opts.ids.is_empty() && vst_session.is_some());
    let parent_id = if use_children { vst_session } else { None };
    if use_children && parent_id.is_none() {
        return Err("--children requires VST_SESSION to be set".to_string());
    }
    if opts.ids.is_empty() && parent_id.is_none() {
        return Err("Session ID is required (or pass --children inside a vst agent)".to_string());
    }
    let mut parts: Vec<String> = Vec::new();
    if !opts.ids.is_empty() {
        parts.push(format!("ids={}", encode_component(&opts.ids.join(","))));
    }
    if let Some(parent_id) = parent_id {
        parts.push(format!("parent_id={}", encode_component(parent_id)));
    }
    parts.push(format!("all={}", opts.all));
    parts.push(format!("timeout_secs={}", opts.timeout_secs));
    Ok(format!("/sessions/wait?{}", parts.join("&")))
}

pub async fn run_session_wait(opts: AgentWaitOptions) -> Result<(), (String, i32)> {
    if opts.help {
        println!("{WAIT_USAGE}");
        return Ok(());
    }
    let vst_session = get_vst_session();
    let path = build_wait_path(&opts, vst_session.as_deref()).map_err(|e| (e, 1))?;
    preflight().await;

    let result = daemon_get::<WaitResult>(&path)
        .await
        .map_err(|e| (e.to_string(), 1))?;

    match result {
        DaemonResult::Ok { data, .. } => {
            if opts.json {
                match serde_json::to_string_pretty(&data) {
                    Ok(text) => println!("{text}"),
                    Err(e) => {
                        return Err((format!("failed to serialize wait result: {e}"), 1));
                    }
                }
            } else {
                let rows: Vec<Vec<String>> = data
                    .matched
                    .iter()
                    .map(|m| {
                        vec![
                            m.id.clone(),
                            m.state.clone(),
                            m.name.clone().unwrap_or_default(),
                        ]
                    })
                    .collect();
                if !rows.is_empty() {
                    print_table(&["ID", "STATE", "NAME"], &rows);
                }
                for m in &data.matched {
                    if !m.output_tail.is_empty() {
                        println!("--- {} ---", m.id);
                        println!("{}", m.output_tail);
                    }
                }
            }
            if data.timed_out {
                Err(("Timed out waiting for sessions".to_string(), 1))
            } else {
                Ok(())
            }
        }
        DaemonResult::Err { status, error, .. } => {
            let code = if status == 404 { 2 } else { 1 };
            Err((error, code))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_ids_and_flags() {
        let opts =
            parse_agent_wait_options(&args(&["s1", "s2", "--all", "--timeout=42", "--json"]))
                .expect("parse ok");
        assert_eq!(opts.ids, vec!["s1".to_string(), "s2".to_string()]);
        assert!(!opts.children);
        assert!(opts.all);
        assert_eq!(opts.timeout_secs, 42);
        assert!(opts.json);
    }

    #[test]
    fn parses_spaced_timeout_and_children() {
        let opts =
            parse_agent_wait_options(&args(&["--children", "--timeout", "7"])).expect("parse ok");
        assert!(opts.children);
        assert_eq!(opts.timeout_secs, 7);
        assert_eq!(
            parse_agent_wait_options(&[]).unwrap().timeout_secs,
            300,
            "default timeout"
        );
    }

    #[test]
    fn help_flags_parse_and_document_usage() {
        for flag in ["--help", "-h"] {
            let opts = parse_agent_wait_options(&args(&[flag])).expect("parse ok");
            assert!(opts.help, "{flag} should request help");
        }
        assert!(WAIT_USAGE.starts_with("Usage: vst agent wait [<id>...]"));
        assert!(WAIT_USAGE.contains("--children"));
        assert!(WAIT_USAGE.contains("--all"));
        assert!(WAIT_USAGE.contains("--timeout=<secs>"));
        assert!(WAIT_USAGE.contains("--json"));
    }

    #[test]
    fn invalid_or_missing_timeout_and_unknown_flag_are_errors() {
        assert!(parse_agent_wait_options(&args(&["--timeout"])).is_err());
        assert!(parse_agent_wait_options(&args(&["--timeout=abc"])).is_err());
        let err = parse_agent_wait_options(&args(&["--bogus"])).unwrap_err();
        assert!(err.contains("Unknown option: --bogus"), "{err}");
    }

    #[test]
    fn builds_ids_all_and_timeout_query_without_api_prefix() {
        let opts = AgentWaitOptions {
            ids: vec!["s1".into(), "s2".into()],
            all: true,
            timeout_secs: 42,
            ..Default::default()
        };
        let path = build_wait_path(&opts, None).unwrap();
        assert_eq!(path, "/sessions/wait?ids=s1%2Cs2&all=true&timeout_secs=42");
        assert!(!path.starts_with("/api/"));
        assert!(path.starts_with("/sessions/wait?"));
    }

    #[test]
    fn children_uses_vst_session_as_parent_id() {
        let opts = AgentWaitOptions {
            children: true,
            ..Default::default()
        };
        assert_eq!(
            build_wait_path(&opts, Some("parent-1")).unwrap(),
            "/sessions/wait?parent_id=parent-1&all=false&timeout_secs=300"
        );
        assert!(build_wait_path(&opts, None).is_err());
    }

    #[test]
    fn no_ids_with_vst_session_defaults_to_children() {
        let opts = AgentWaitOptions::default();
        assert_eq!(
            build_wait_path(&opts, Some("parent-2")).unwrap(),
            "/sessions/wait?parent_id=parent-2&all=false&timeout_secs=300"
        );
        assert!(build_wait_path(&opts, None).is_err());
    }
}
