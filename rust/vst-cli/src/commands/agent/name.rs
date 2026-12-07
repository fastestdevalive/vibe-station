use vst_types::rest::self_name::{SelfNameBody, SelfNameResult};

use crate::client::{daemon_post, DaemonResult};
use crate::env::get_vst_session;
use crate::output::success;
use crate::preflight::preflight;
use crate::send_message::encode_component;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AgentNameOptions {
    /// Explicit `--session=<id>`; `None` means "use `$VST_SESSION`".
    pub session: Option<String>,
    pub name: String,
}

pub fn parse_agent_name_options(args: &[String]) -> Result<AgentNameOptions, String> {
    let mut session = None;
    let mut positional = Vec::new();

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if let Some(value) = arg.strip_prefix("--session=") {
            session = Some(value.to_string());
        } else if arg == "--session" {
            let value = iter
                .next()
                .ok_or_else(|| "--session requires an argument".to_string())?;
            session = Some(value.clone());
        } else if arg.starts_with('-') {
            return Err(format!("Unknown option: {arg}"));
        } else {
            positional.push(arg.clone());
        }
    }

    let name = positional.join(" ").trim().to_string();
    if name.is_empty() {
        return Err("Usage: vst agent name <title> [--session=<id>]".to_string());
    }

    Ok(AgentNameOptions { session, name })
}

/// The one human-readable line for a self-name result. `applied:false` still
/// exits 0: the call is idempotent and the name is already what the caller
/// would have set.
pub fn self_name_line(result: &SelfNameResult) -> String {
    if result.applied {
        match result.name.as_deref() {
            Some(name) => match result.worktree_name.as_deref() {
                Some(wt) => format!("Named: {name} · worktree: {wt}"),
                None => format!("Named: {name}"),
            },
            None => "Named".to_string(),
        }
    } else {
        match result.name.as_deref() {
            Some(name) => format!("Already named: {name} (unchanged)"),
            None => "Already named (unchanged)".to_string(),
        }
    }
}

pub async fn run_agent_name(opts: AgentNameOptions) -> Result<(), (String, i32)> {
    let id = match opts.session {
        Some(id) => id,
        None => get_vst_session().ok_or_else(|| {
            (
                "No session: pass --session=<id> or run inside a vst agent (VST_SESSION)"
                    .to_string(),
                1,
            )
        })?,
    };

    preflight().await;

    let encoded = encode_component(&id);
    let body = SelfNameBody { name: opts.name };
    let result =
        daemon_post::<SelfNameResult, _>(&format!("/sessions/{encoded}/self-name"), Some(&body))
            .await
            .map_err(|e| (e.to_string(), 1))?;

    match result {
        DaemonResult::Ok { data, .. } => {
            success(&self_name_line(&data));
            Ok(())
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

    #[test]
    fn parses_multi_word_title() {
        let args = vec!["Fix".to_string(), "tab".to_string(), "badge".to_string()];
        let opts = parse_agent_name_options(&args).expect("parse ok");
        assert_eq!(opts.session, None);
        assert_eq!(opts.name, "Fix tab badge");
    }

    #[test]
    fn parses_session_flag() {
        let args = vec![
            "Fix".to_string(),
            "badge".to_string(),
            "--session=abc".to_string(),
        ];
        let opts = parse_agent_name_options(&args).expect("parse ok");
        assert_eq!(opts.session.as_deref(), Some("abc"));
        assert_eq!(opts.name, "Fix badge");

        let spaced = vec![
            "Fix".to_string(),
            "--session".to_string(),
            "abc".to_string(),
        ];
        let opts = parse_agent_name_options(&spaced).expect("parse ok");
        assert_eq!(opts.session.as_deref(), Some("abc"));
    }

    #[test]
    fn missing_title_is_usage_error() {
        let err = parse_agent_name_options(&[]).expect_err("title required");
        assert_eq!(err, "Usage: vst agent name <title> [--session=<id>]");

        let err =
            parse_agent_name_options(&["--session=abc".to_string()]).expect_err("title required");
        assert_eq!(err, "Usage: vst agent name <title> [--session=<id>]");
    }

    #[test]
    fn unknown_flag_is_error() {
        let err = parse_agent_name_options(&["Fix".to_string(), "--bogus".to_string()])
            .expect_err("unknown flag");
        assert!(err.contains("Unknown option: --bogus"), "err was: {err}");
    }

    #[test]
    fn line_shapes() {
        let applied = SelfNameResult {
            ok: true,
            applied: true,
            name: Some("Fix tab badge".to_string()),
            worktree_name: Some("Fix tab badge".to_string()),
            reason: None,
        };
        assert_eq!(
            self_name_line(&applied),
            "Named: Fix tab badge · worktree: Fix tab badge"
        );

        let session_only = SelfNameResult {
            worktree_name: None,
            ..applied.clone()
        };
        assert_eq!(self_name_line(&session_only), "Named: Fix tab badge");

        let skipped = SelfNameResult {
            ok: true,
            applied: false,
            name: Some("user name".to_string()),
            worktree_name: None,
            reason: Some(vst_types::rest::self_name::SelfNameSkip::UserNamed),
        };
        assert_eq!(
            self_name_line(&skipped),
            "Already named: user name (unchanged)"
        );
    }
}
