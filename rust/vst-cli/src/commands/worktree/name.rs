//! `vst worktree name <title> [--worktree=<id>] [--session=<id>]` — a
//! worktree's main agent names the worktree after its overall goal. Applies
//! only while the worktree still has its placeholder name; the daemon decides.

use vst_types::rest::self_name::{WorktreeSelfNameBody, WorktreeSelfNameResult};

use crate::client::{daemon_post, DaemonResult};
use crate::env::{get_vst_session, get_vst_worktree};
use crate::output::success;
use crate::preflight::preflight;
use crate::send_message::encode_component;

const USAGE: &str = "Usage: vst worktree name <title> [--worktree=<id>] [--session=<id>]";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct WorktreeNameOptions {
    /// Explicit `--worktree=<id>`; `None` means "use `$VST_WORKTREE`".
    pub worktree: Option<String>,
    /// Explicit `--session=<id>` (the caller); `None` means "use `$VST_SESSION`".
    pub session: Option<String>,
    pub name: String,
}

pub fn parse_worktree_name_options(args: &[String]) -> Result<WorktreeNameOptions, String> {
    let mut opts = WorktreeNameOptions::default();
    let mut positional = Vec::new();

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f, Some(v.to_string())),
            _ => (arg.as_str(), None),
        };
        let slot = match flag {
            "--worktree" => &mut opts.worktree,
            "--session" => &mut opts.session,
            _ if arg.starts_with('-') => return Err(format!("Unknown option: {arg}")),
            _ => {
                positional.push(arg.clone());
                continue;
            }
        };
        let value = match inline {
            Some(v) => v,
            None => iter
                .next()
                .cloned()
                .ok_or_else(|| format!("{flag} requires an argument"))?,
        };
        *slot = Some(value);
    }

    opts.name = positional.join(" ").trim().to_string();
    if opts.name.is_empty() {
        return Err(USAGE.to_string());
    }
    Ok(opts)
}

/// The one human-readable line for a worktree self-name result. A skip still
/// exits 0: the call is idempotent and the agent should carry on.
pub fn worktree_name_line(result: &WorktreeSelfNameResult) -> String {
    let name = result.name.as_deref().unwrap_or("(unnamed)");
    if result.applied {
        format!("Worktree named: {name}")
    } else {
        format!("Worktree name unchanged: {name}")
    }
}

pub async fn run_worktree_name(opts: WorktreeNameOptions) -> Result<(), (String, i32)> {
    let worktree = opts.worktree.or_else(get_vst_worktree).ok_or_else(|| {
        (
            "No worktree: pass --worktree=<id> or run inside a vst worktree agent (VST_WORKTREE)"
                .to_string(),
            1,
        )
    })?;
    let session = opts.session.or_else(get_vst_session).ok_or_else(|| {
        (
            "No session: pass --session=<id> or run inside a vst agent (VST_SESSION)".to_string(),
            1,
        )
    })?;

    preflight().await;

    let encoded = encode_component(&worktree);
    let body = WorktreeSelfNameBody {
        name: opts.name,
        session_id: session,
    };
    let result = daemon_post::<WorktreeSelfNameResult, _>(
        &format!("/worktrees/{encoded}/self-name"),
        Some(&body),
    )
    .await
    .map_err(|e| (e.to_string(), 1))?;

    match result {
        DaemonResult::Ok { data, .. } => {
            success(&worktree_name_line(&data));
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
    use vst_types::rest::self_name::WorktreeSelfNameSkip;

    use super::*;

    fn args(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn parses_title_and_defaults_to_env() {
        let opts = parse_worktree_name_options(&args(&["Draft", "tab", "polish"])).unwrap();
        assert_eq!(opts.name, "Draft tab polish");
        assert_eq!(opts.worktree, None);
        assert_eq!(opts.session, None);
    }

    #[test]
    fn parses_overrides_in_both_forms() {
        let opts =
            parse_worktree_name_options(&args(&["Goal", "--worktree=w1", "--session", "s1"]))
                .unwrap();
        assert_eq!(opts.worktree.as_deref(), Some("w1"));
        assert_eq!(opts.session.as_deref(), Some("s1"));
        assert_eq!(opts.name, "Goal");
    }

    #[test]
    fn errors() {
        assert_eq!(parse_worktree_name_options(&[]).unwrap_err(), USAGE);
        assert_eq!(
            parse_worktree_name_options(&args(&["--worktree=w1"])).unwrap_err(),
            USAGE
        );
        assert!(parse_worktree_name_options(&args(&["Goal", "--bogus"]))
            .unwrap_err()
            .contains("Unknown option: --bogus"));
        assert!(parse_worktree_name_options(&args(&["Goal", "--session"]))
            .unwrap_err()
            .contains("--session requires an argument"));
    }

    #[test]
    fn line_shapes() {
        let applied = WorktreeSelfNameResult {
            ok: true,
            applied: true,
            name: Some("Draft tab polish".into()),
            reason: None,
        };
        assert_eq!(
            worktree_name_line(&applied),
            "Worktree named: Draft tab polish"
        );
        let skipped = WorktreeSelfNameResult {
            applied: false,
            reason: Some(WorktreeSelfNameSkip::NotMain),
            ..applied
        };
        assert_eq!(
            worktree_name_line(&skipped),
            "Worktree name unchanged: Draft tab polish"
        );
    }
}
