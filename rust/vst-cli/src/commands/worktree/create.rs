//! `vst worktree create <projectId> [options]`
//!
//! Posts to `POST /worktrees`. Mirrors `cli/src/commands/worktree/create.ts`.

use vst_types::domain::{Channel, CliId};
use vst_types::rest::worktrees::CreateWorktreeBody;

use crate::client::{daemon_post, DaemonResult};
use crate::env::get_vst_session;
use crate::output::{die, success};
use crate::permission_flag::parse_permission_choice;
use crate::preflight::preflight;
use crate::text_source::{resolve_file_or_inline, to_wire_text};

use vst_types::rest::shared::Worktree;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct WorktreeCreateOptions {
    pub project_id: String,
    pub mode: Option<String>,
    pub cli: Option<String>,
    pub model: Option<String>,
    pub name: Option<String>,
    pub base: Option<String>,
    pub branch: Option<String>,
    pub prompt: Option<String>,
    pub prompt_file: Option<String>,
    pub channel: Option<String>,
    pub parent: Option<String>,
    pub no_parent: bool,
    pub permissions: Option<String>,
}

pub fn parse_worktree_create_options(args: &[String]) -> Result<WorktreeCreateOptions, String> {
    let mut opts = WorktreeCreateOptions::default();
    let mut positional = Vec::new();
    let mut iter = args.iter().peekable();

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--mode" => {
                opts.mode = Some(
                    iter.next()
                        .cloned()
                        .ok_or_else(|| "--mode requires an argument".to_string())?,
                );
            }
            s if s.starts_with("--mode=") => {
                opts.mode = Some(s.trim_start_matches("--mode=").to_string());
            }
            "--cli" => {
                opts.cli = Some(
                    iter.next()
                        .cloned()
                        .ok_or_else(|| "--cli requires an argument".to_string())?,
                );
            }
            s if s.starts_with("--cli=") => {
                opts.cli = Some(s.trim_start_matches("--cli=").to_string());
            }
            "--model" => {
                opts.model = Some(
                    iter.next()
                        .cloned()
                        .ok_or_else(|| "--model requires an argument".to_string())?,
                );
            }
            s if s.starts_with("--model=") => {
                opts.model = Some(s.trim_start_matches("--model=").to_string());
            }
            "--name" => {
                opts.name = iter.next().cloned();
            }
            s if s.starts_with("--name=") => {
                opts.name = Some(s.trim_start_matches("--name=").to_string());
            }
            "--base" => {
                opts.base = iter.next().cloned();
            }
            s if s.starts_with("--base=") => {
                opts.base = Some(s.trim_start_matches("--base=").to_string());
            }
            "--branch" => {
                opts.branch = iter.next().cloned();
            }
            s if s.starts_with("--branch=") => {
                opts.branch = Some(s.trim_start_matches("--branch=").to_string());
            }
            "--prompt" => {
                opts.prompt = iter.next().cloned();
            }
            s if s.starts_with("--prompt=") => {
                opts.prompt = Some(s.trim_start_matches("--prompt=").to_string());
            }
            "--prompt-file" => {
                opts.prompt_file = iter.next().cloned();
            }
            s if s.starts_with("--prompt-file=") => {
                opts.prompt_file = Some(s.trim_start_matches("--prompt-file=").to_string());
            }
            "--channel" => {
                opts.channel = Some(
                    iter.next()
                        .cloned()
                        .ok_or_else(|| "--channel requires an argument".to_string())?,
                );
            }
            s if s.starts_with("--channel=") => {
                opts.channel = Some(s.trim_start_matches("--channel=").to_string());
            }
            "--parent" | "--source-agent" => {
                opts.parent = iter.next().cloned();
            }
            s if s.starts_with("--parent=") => {
                opts.parent = Some(s.trim_start_matches("--parent=").to_string());
            }
            s if s.starts_with("--source-agent=") => {
                opts.parent = Some(s.trim_start_matches("--source-agent=").to_string());
            }
            "--no-parent" => {
                opts.no_parent = true;
            }
            "--permissions" => {
                opts.permissions = Some(
                    iter.next()
                        .cloned()
                        .ok_or_else(|| "--permissions requires an argument".to_string())?,
                );
            }
            s if s.starts_with("--permissions=") => {
                opts.permissions = Some(s.trim_start_matches("--permissions=").to_string());
            }
            other if other.starts_with('-') => {
                return Err(format!("Unknown option: {other}"));
            }
            other => {
                positional.push(other.to_string());
            }
        }
    }

    if positional.is_empty() {
        return Err("projectId is required".to_string());
    }
    opts.project_id = positional[0].clone();

    if opts.mode.as_deref().map_or(true, |s| s.trim().is_empty())
        && opts.cli.as_deref().map_or(true, |s| s.trim().is_empty())
    {
        return Err("--mode or --cli is required".to_string());
    }

    Ok(opts)
}

pub async fn run_worktree_create(opts: WorktreeCreateOptions) -> Result<(), (String, i32)> {
    // Validate channel value: omitted -> send None and let the daemon resolve
    // the effective default (Decision 4); explicit tmux/json -> that literal.
    let channel = match opts.channel.as_deref() {
        None => None,
        Some("tmux") => Some(Channel::Tmux),
        Some("json") => Some(Channel::Json),
        Some(other) => {
            return Err((
                format!("--channel must be 'tmux' or 'json' (got '{other}')"),
                1,
            ));
        }
    };

    let permission_choice =
        parse_permission_choice(opts.permissions.as_deref()).map_err(|e| (e, 1))?;

    let prompt = resolve_file_or_inline(opts.prompt, opts.prompt_file, "--prompt-file")
        .map(|p| to_wire_text(&p));

    preflight().await;

    let source_agent_id = if opts.no_parent {
        None
    } else if let Some(parent) = opts.parent {
        if parent.is_empty() {
            None
        } else {
            Some(parent)
        }
    } else {
        get_vst_session()
    };

    let cli = match opts.cli.as_deref() {
        None => None,
        Some(raw) => Some(
            raw.parse::<CliId>()
                .map_err(|_| (format!("Unknown --cli value: '{raw}'"), 1))?,
        ),
    };

    let body = CreateWorktreeBody {
        project_id: opts.project_id,
        mode_id: opts.mode,
        cli,
        dir: None,
        model: opts.model,
        branch: opts.branch,
        base_branch: opts.base,
        prompt,
        use_tmux: None,
        channel,
        name: opts.name,
        source_agent_id,
        skip_auto_turn: None,
        account_id: None,
        permission_choice,
        space_id: None,
    };

    let result = daemon_post::<Worktree, _>("/worktrees", Some(&body))
        .await
        .map_err(|e| (e.to_string(), 1))?;

    match result {
        DaemonResult::Ok { data, .. } => {
            success(&format!("Created worktree: {}", data.branch));
            if data.permission_clamped == Some(true) {
                println!("permissions: ask (kept from the calling agent)");
            }
            // Parsed by the web UI (`web-ui/src/components/chat/spawnedAgents.ts`): it needs the `Created worktree:`
            // header, any permissions line, and the id line, all on stdout.
            println!("{}", data.id);
            Ok(())
        }
        DaemonResult::Err {
            status,
            error,
            conflict_with,
            ..
        } => {
            if status == 422 && error == "NOT_GIT" {
                return Err((
                    "This project isn't a git repository. Worktrees require git — run `git init` \
                     in the project directory, then retry."
                        .to_string(),
                    3,
                ));
            }
            let code = if status == 404 { 2 } else { 1 };
            if let Some(cw) = conflict_with {
                die(&format!("{error}\nHint: {cw}"), Some(code));
            }
            Err((error, code))
        }
    }
}
