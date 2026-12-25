use vst_types::domain::{Channel, CliId, SessionType};
use vst_types::rest::sessions::{CreateSessionBody, SessionOrDraft};

use crate::client::{daemon_post, DaemonResult};
use crate::env::{get_vst_session, get_vst_vibe};
use crate::output::warn;
use crate::permission_flag::parse_permission_choice;
use crate::preflight::preflight;
use crate::text_source::{resolve_file_or_inline, to_wire_text};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AgentCreateOptions {
    pub worktree_id: String,
    pub project_id: Option<String>,
    pub vibe_id: Option<String>,
    pub mode: Option<String>,
    pub cli: Option<String>,
    pub model: Option<String>,
    pub dir: Option<String>,
    pub space_id: Option<String>,
    pub prompt: Option<String>,
    pub prompt_file: Option<String>,
    pub channel: Option<String>,
    pub parent: Option<String>,
    pub no_parent: bool,
    /// Account id, label or `"system"` (multi-account); absent = CLI default.
    pub account: Option<String>,
    pub permissions: Option<String>,
}

pub fn parse_agent_create_options(args: &[String]) -> Result<AgentCreateOptions, String> {
    let mut opts = AgentCreateOptions::default();
    let mut positional = Vec::new();
    let mut iter = args.iter().peekable();

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--project" => {
                let val = iter
                    .next()
                    .cloned()
                    .ok_or_else(|| "--project requires an argument".to_string())?;
                if val.is_empty() {
                    return Err("--project requires a non-empty argument".to_string());
                }
                opts.project_id = Some(val);
            }
            s if s.starts_with("--project=") => {
                let val = s.trim_start_matches("--project=").to_string();
                if val.is_empty() {
                    return Err("--project requires a non-empty argument".to_string());
                }
                opts.project_id = Some(val);
            }
            "--vibe" => {
                let val = iter
                    .next()
                    .cloned()
                    .ok_or_else(|| "--vibe requires an argument".to_string())?;
                if val.is_empty() {
                    return Err("--vibe requires a non-empty argument".to_string());
                }
                opts.vibe_id = Some(val);
            }
            s if s.starts_with("--vibe=") => {
                let val = s.trim_start_matches("--vibe=").to_string();
                if val.is_empty() {
                    return Err("--vibe requires a non-empty argument".to_string());
                }
                opts.vibe_id = Some(val);
            }
            "--mode" => {
                opts.mode = iter.next().cloned();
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
            "--dir" => {
                opts.dir = Some(
                    iter.next()
                        .cloned()
                        .ok_or_else(|| "--dir requires an argument".to_string())?,
                );
            }
            s if s.starts_with("--dir=") => {
                opts.dir = Some(s.trim_start_matches("--dir=").to_string());
            }
            "--space" => {
                opts.space_id = Some(
                    iter.next()
                        .cloned()
                        .ok_or_else(|| "--space requires an argument".to_string())?,
                );
            }
            s if s.starts_with("--space=") => {
                opts.space_id = Some(s.trim_start_matches("--space=").to_string());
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
            "--account" => {
                opts.account = Some(
                    iter.next()
                        .cloned()
                        .ok_or_else(|| "--account requires an argument".to_string())?,
                );
            }
            s if s.starts_with("--account=") => {
                opts.account = Some(s.trim_start_matches("--account=").to_string());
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

    if let Some(pos) = positional.first() {
        if opts.project_id.is_some() || opts.vibe_id.is_some() {
            return Err("Cannot specify both a worktree and --project/--vibe".to_string());
        }
        opts.worktree_id = pos.clone();
    } else if opts.project_id.is_some() && opts.vibe_id.is_some() {
        return Err("Cannot specify both --project and --vibe".to_string());
    } else if opts.project_id.is_none() && opts.vibe_id.is_none() {
        if let Some(vid) = get_vst_vibe().filter(|v| !v.is_empty()) {
            opts.vibe_id = Some(vid);
        } else {
            return Err("worktreeId, --project, or --vibe is required".to_string());
        }
    }

    Ok(opts)
}

pub async fn run_agent_create(opts: AgentCreateOptions) -> Result<(), (String, i32)> {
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
            warn("Warning: --parent was passed but resolved to an empty value — creating the session unlinked.");
            None
        } else {
            Some(parent)
        }
    } else {
        get_vst_session()
    };

    let (target, worktree_id, project_id, vibe_id) = if let Some(vid) = opts.vibe_id {
        (
            Some(vst_types::rest::sessions::CreateTarget::Vibe),
            None,
            None,
            Some(vid),
        )
    } else if let Some(pid) = opts.project_id {
        (
            Some(vst_types::rest::sessions::CreateTarget::Direct),
            None,
            Some(pid),
            None,
        )
    } else {
        (None, Some(opts.worktree_id), None, None)
    };

    let cli = match opts.cli.as_deref() {
        None => None,
        Some(raw) => Some(
            raw.parse::<CliId>()
                .map_err(|_| (format!("Unknown --cli value: '{raw}'"), 1))?,
        ),
    };

    let body = CreateSessionBody {
        target,
        worktree_id,
        project_id,
        vibe_id,
        r#type: SessionType::Agent,
        account_id: opts.account,
        mode_id: opts.mode,
        cli,
        model: opts.model,
        dir: opts.dir,
        prompt,
        use_tmux: None,
        channel,
        name: None,
        source_agent_id,
        skip_auto_turn: None,
        only_if_none: None,
        permission_choice,
        space_id: opts.space_id,
    };

    let result = daemon_post::<SessionOrDraft, _>("/sessions", Some(&body))
        .await
        .map_err(|e| (e.to_string(), 1))?;

    match result {
        DaemonResult::Ok { data, .. } => {
            let (id, clamped) = match data {
                SessionOrDraft::Session(s) => (s.id, s.permission_clamped == Some(true)),
                SessionOrDraft::GlobalDraft(g) => (g.id, false),
            };
            // Parsed by the web UI (`web-ui/src/components/chat/spawnedAgents.ts`): keep the wording and the id.
            println!("Created session: {id}");
            if clamped {
                println!("permissions: ask (kept from the calling agent)");
            }
            println!("{id}");
            Ok(())
        }
        DaemonResult::Err { status, error, .. } => {
            let code = if status == 404 { 2 } else { 1 };
            Err((error, code))
        }
    }
}
