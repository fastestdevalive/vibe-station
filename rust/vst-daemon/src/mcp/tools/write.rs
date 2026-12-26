//! The five write tools. Each runs its gate first (refusals are never kept),
//! then the work in a task that outlives the request.

use std::str::FromStr;
use std::sync::Arc;

use serde_json::{json, Value};
use vst_agents::agent_setup::{
    resolve_create_setup, usable_default_mode, CreateSetupError, ResolvedCreateSetup,
};
use vst_agents::registry::resolve_plugin;
use vst_mcp::tools::{
    CreateWorktreeArgs, ResumeAgentArgs, SendMessageArgs, StartAgentArgs, StopAgentArgs,
    ToolPermission,
};
use vst_routes::modes::resolve_effective_default_channel;
use vst_routes::sessions::mcp_gate::{self, McpCaller, StartPlan, Target, TextKind};
use vst_routes::sessions::{ChatRouteError, CreateError, DoneError, ResumeError, SessionOrDraft};
use vst_routes::settings::load_default_channel_overrides;
use vst_routes::worktrees::WorktreeRouteError;
use vst_store::mcp::McpSessionRow;
use vst_types::rest::mcp::McpAccess;
use vst_types::rest::sessions::{ChatBody, CreateSessionBody, CreateTarget, InputBody};
use vst_types::rest::shared::Mode;
use vst_types::rest::worktrees::CreateWorktreeBody;
use vst_types::{Channel, CliId, PermissionChoice, SessionType, VibeRecord};

use super::super::apps::app_host;
use super::read::{NO_PROJECT, NO_VIBE, NO_WORKTREE};
use super::replies::cursor_after;
use super::{parse, wait_for, Ctx, Outcome, WriteKey};

const MAX_NAME_CHARS: usize = 100;
const NOT_RUNNING_NOTE: &str = "It wasn't running.";

/// One sanitised line, or `None` when nothing is left.
fn clean_name(name: Option<String>) -> Option<String> {
    let line = vst_review::sanitize_paste_text(&name?)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let line: String = line.chars().take(MAX_NAME_CHARS).collect();
    (!line.is_empty()).then_some(line)
}

fn requested(permission: Option<ToolPermission>) -> PermissionChoice {
    match permission {
        None => PermissionChoice::Inherit,
        Some(ToolPermission::Ask) => PermissionChoice::Ask,
        Some(ToolPermission::AutoApprove) => PermissionChoice::AutoApprove,
    }
}

/// What a new agent runs, settled before anything is created: the gate must
/// judge the same harness and channel that then start.
struct Start {
    setup: ResolvedCreateSetup,
    plan: StartPlan,
    prompt: String,
}

/// What the app asked to run.
struct Wanted<'a> {
    mode_id: Option<&'a str>,
    harness: Option<&'a str>,
    /// Supplies the defaults when the app names neither.
    vibe: Option<&'a VibeRecord>,
}

fn resolve_setup(modes: &[Mode], wanted: &Wanted<'_>) -> Result<ResolvedCreateSetup, String> {
    let cli = match wanted.harness {
        Some(name) => Some(CliId::from_str(name).map_err(|_| {
            let known: Vec<&str> = CliId::ALL.iter().map(|c| c.as_str()).collect();
            format!(
                "No harness with that name. Use one of: {}.",
                known.join(", ")
            )
        })?),
        None => None,
    };
    let created = match wanted.vibe {
        Some(v) if wanted.mode_id.is_none() && cli.is_none() => {
            let cli = Some(v.default_cli);
            let mode = usable_default_mode(modes, v.default_mode_id.clone(), cli);
            resolve_create_setup(modes, mode.as_deref(), cli, v.default_model.clone())
        }
        _ => resolve_create_setup(modes, wanted.mode_id, cli, None),
    };
    created.map_err(|e| match e {
        CreateSetupError::ModeNotFound(_) => "No mode with that id.".to_string(),
        CreateSetupError::CliMismatch { mode_cli, .. } => {
            format!("That mode uses {mode_cli}. Give modeId or harness, not both.")
        }
        CreateSetupError::MissingModeOrCli => "Give modeId or harness.".to_string(),
    })
}

/// Every refusal of a new agent happens here, before anything is created.
async fn plan_start(
    ctx: &Ctx,
    caller: &McpCaller,
    wanted: Wanted<'_>,
    prompt: &str,
    permission: Option<ToolPermission>,
) -> Result<Start, String> {
    let setup = resolve_setup(&ctx.deps.modes.list_modes().await, &wanted)?;
    let plugin = resolve_plugin(setup.cli);
    let prefixes = plugin.command_prefixes();
    let prompt = mcp_gate::prepare_text(caller.access, TextKind::Prompt, prefixes, prompt)?;
    let default =
        resolve_effective_default_channel(&load_default_channel_overrides(), setup.cli, &*plugin);
    let plan = mcp_gate::start_channel(caller, plugin.as_ref(), default, requested(permission))?;
    mcp_gate::check_launch_prompt(plan.channel, &prompt)?;
    Ok(Start {
        setup,
        plan,
        prompt,
    })
}

/// Record which app started the agent.
async fn remember_origin(ctx: &Ctx, caller: &McpCaller, session_id: &str) {
    let host_kind = match ctx.deps.store.mcp_client(&caller.client_id).await {
        Ok(client) => client.map(|c| app_host(&c).1),
        Err(e) => {
            tracing::warn!(session_id, error = %e, "couldn't read the connected app");
            None
        }
    };
    let row = McpSessionRow {
        session_id: session_id.to_string(),
        client_id: caller.client_id.clone(),
        client_name: caller.client_name.clone(),
        host_kind,
        created_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(0)),
    };
    // Without the row the app only loses its own-agent allowance.
    if let Err(e) = ctx.deps.store.put_mcp_session(row).await {
        tracing::warn!(session_id, error = %e, "couldn't record which app started an agent");
    }
}

pub(super) async fn create_worktree(ctx: &Arc<Ctx>, caller: McpCaller, raw: Value) -> Outcome {
    let args: CreateWorktreeArgs = parse(vst_mcp::tools::CREATE_WORKTREE, &raw)?;
    mcp_gate::require_write(&caller)?;
    let key = WriteKey::new(&caller, vst_mcp::tools::CREATE_WORKTREE, &raw);
    if let Some(running) = ctx.join(&key) {
        return wait_for(running, key.late_note).await;
    }
    let project = ctx
        .deps
        .store
        .get_project(&args.project_id)
        .await
        .filter(mcp_gate::project_visible)
        .ok_or_else(|| NO_PROJECT.to_string())?;
    let wanted = Wanted {
        mode_id: args.mode_id.as_deref(),
        harness: args.harness.as_deref(),
        vibe: None,
    };
    let Start {
        setup,
        plan,
        prompt,
    } = plan_start(ctx, &caller, wanted, &args.prompt, args.permission).await?;
    let body = CreateWorktreeBody {
        project_id: project.id,
        mode_id: setup.mode_id,
        cli: Some(setup.cli),
        model: setup.model_override,
        dir: None,
        branch: args.branch,
        base_branch: None,
        prompt: Some(prompt),
        use_tmux: None,
        channel: Some(plan.channel),
        name: clean_name(args.name),
        source_agent_id: None,
        skip_auto_turn: None,
        account_id: None,
        permission_choice: Some(plan.choice),
        space_id: None,
    };
    let work = ctx.clone();
    ctx.run_write(key, async move {
        let worktree = work
            .deps
            .worktrees
            .create_worktree_with_caller(body, None)
            .await
            .map_err(worktree_error)?;
        let agent_id = match worktree.main_session_id {
            Some(id) => id,
            None => main_session_id(&work, &worktree.id).await?,
        };
        remember_origin(&work, &caller, &agent_id).await;
        Ok(json!({ "worktreeId": worktree.id, "agentId": agent_id, "cursor": "0" }))
    })
    .await
}

async fn main_session_id(ctx: &Ctx, worktree_id: &str) -> Result<String, String> {
    ctx.deps
        .store
        .get_all_projects()
        .await
        .iter()
        .flat_map(|p| &p.worktrees)
        .find(|w| w.id == worktree_id)
        .and_then(|w| w.sessions.iter().find(|s| s.is_main))
        .map(|s| s.id.clone())
        .ok_or_else(|| "The worktree was created without an agent.".to_string())
}

fn worktree_error(e: WorktreeRouteError) -> String {
    match e {
        WorktreeRouteError::Internal(_) => "Couldn't create the worktree.".to_string(),
        WorktreeRouteError::NotFound(_) => NO_PROJECT.to_string(),
        // Without the "Validation error:" style prefix.
        WorktreeRouteError::Validation(m)
        | WorktreeRouteError::Conflict(m)
        | WorktreeRouteError::Unprocessable(m) => m,
        other => other.to_string(),
    }
}

pub(super) async fn start_agent(ctx: &Arc<Ctx>, caller: McpCaller, raw: Value) -> Outcome {
    let args: StartAgentArgs = parse(vst_mcp::tools::START_AGENT, &raw)?;
    mcp_gate::require_write(&caller)?;
    let key = WriteKey::new(&caller, vst_mcp::tools::START_AGENT, &raw);
    if let Some(running) = ctx.join(&key) {
        return wait_for(running, key.late_note).await;
    }
    let store = &ctx.deps.store;
    let mut vibe = None;
    let target = match (&args.project_id, &args.worktree_id, &args.vibe_id) {
        (Some(id), None, None) => {
            store
                .get_project(id)
                .await
                .filter(mcp_gate::project_visible)
                .ok_or_else(|| NO_PROJECT.to_string())?;
            CreateTarget::Direct
        }
        (None, Some(id), None) => {
            let visible = store.get_all_projects().await.iter().any(|p| {
                mcp_gate::project_visible(p)
                    && p.worktrees
                        .iter()
                        .any(|w| w.id == *id && mcp_gate::worktree_visible(w))
            });
            if !visible {
                return Err(NO_WORKTREE.to_string());
            }
            CreateTarget::Worktree
        }
        (None, None, Some(id)) => {
            let found = store.get_vibe(id).await;
            vibe = Some(found.ok_or_else(|| NO_VIBE.to_string())?);
            CreateTarget::Vibe
        }
        _ => return Err("Give one of projectId, worktreeId or vibeId.".to_string()),
    };
    let wanted = Wanted {
        mode_id: args.mode_id.as_deref(),
        harness: args.harness.as_deref(),
        vibe: vibe.as_ref(),
    };
    let Start {
        setup,
        plan,
        prompt,
    } = plan_start(ctx, &caller, wanted, &args.prompt, args.permission).await?;
    let body = serde_json::to_value(CreateSessionBody {
        target: Some(target),
        worktree_id: args.worktree_id,
        project_id: args.project_id,
        vibe_id: args.vibe_id,
        r#type: SessionType::Agent,
        mode_id: setup.mode_id,
        cli: Some(setup.cli),
        model: setup.model_override,
        dir: None,
        prompt: Some(prompt),
        use_tmux: None,
        channel: Some(plan.channel),
        name: clean_name(args.name),
        source_agent_id: None,
        skip_auto_turn: None,
        only_if_none: None,
        account_id: None,
        permission_choice: Some(plan.choice),
        space_id: None,
    })
    .map_err(|_| "Couldn't start the agent.".to_string())?;
    let work = ctx.clone();
    ctx.run_write(key, async move {
        let created = work
            .deps
            .sessions
            .create_session_with_caller(&body, None)
            .await
            .map_err(create_error)?;
        let SessionOrDraft::Session(session) = created else {
            return Err("Couldn't start the agent.".to_string());
        };
        remember_origin(&work, &caller, &session.id).await;
        Ok(json!({ "agentId": session.id, "cursor": "0" }))
    })
    .await
}

fn create_error(e: CreateError) -> String {
    match e {
        CreateError::Validation(m) | CreateError::NotFound(m) | CreateError::AskUnsupported(m) => m,
        CreateError::Account(problem) => problem.to_string(),
        CreateError::Internal(_) => "Couldn't start the agent.".to_string(),
    }
}

pub(super) async fn send_message(ctx: &Arc<Ctx>, caller: McpCaller, raw: Value) -> Outcome {
    let args: SendMessageArgs = parse(vst_mcp::tools::SEND_MESSAGE, &raw)?;
    mcp_gate::require_write(&caller)?;
    let key = WriteKey::new(&caller, vst_mcp::tools::SEND_MESSAGE, &raw);
    if let Some(running) = ctx.join(&key) {
        return wait_for(running, key.late_note).await;
    }
    let sessions = &ctx.deps.sessions;
    let t = mcp_gate::target(sessions, &args.agent_id).await?;
    mcp_gate::check_send(sessions, &caller, &t).await?;
    let prefixes = mcp_gate::command_prefixes(sessions, &t);
    let text = mcp_gate::prepare_text(caller.access, TextKind::Message, prefixes, &args.text)?;
    mcp_gate::check_terminal_delivery(sessions, &caller, &t, &text).await?;
    let work = ctx.clone();
    ctx.run_write(key, async move {
        deliver(&work, &caller, &args.agent_id, text).await
    })
    .await
}

/// Gate again under the agent's delivery lock, then queue or paste.
async fn deliver(ctx: &Ctx, caller: &McpCaller, id: &str, text: String) -> Outcome {
    let guard = ctx.delivery_lock(id);
    let _held = guard.lock().await;
    let sessions = &ctx.deps.sessions;
    let t = mcp_gate::target(sessions, id).await?;
    mcp_gate::check_send(sessions, caller, &t).await?;
    if t.channel() == Channel::Json {
        // Read the cursor before the turn can produce anything.
        let cursor = cursor(ctx, id).await;
        let sent = sessions
            .chat_session_outcome(
                id,
                ChatBody {
                    message: text,
                    attachment_ids: None,
                    // Never steer into a turn that is already running.
                    queue: Some(true),
                    mentions: None,
                    thread_ids: None,
                    client_message_id: None,
                    send_now: None,
                },
            )
            .await
            .map_err(|e| send_error(&t, &e))?;
        ctx.remember_turn(&caller.client_id, id, sent.result.turn_id);
        let mut out = json!({ "ok": true });
        if let Some(cursor) = cursor {
            out["cursor"] = Value::String(cursor);
        }
        return Ok(out);
    }
    mcp_gate::check_terminal_delivery(sessions, caller, &t, &text).await?;
    sessions
        .send_session(
            id,
            InputBody {
                data: text,
                send_enter: Some(true),
                attachment_ids: None,
                queue: None,
            },
        )
        .await
        .map_err(|e| send_error(&t, &e))?;
    Ok(json!({ "ok": true }))
}

/// The `read_replies` cursor at the end of the transcript, `"0"` when empty.
async fn cursor(ctx: &Ctx, id: &str) -> Option<String> {
    let page = ctx
        .deps
        .sessions
        .get_session_transcript_tail(id, 1)
        .await
        .ok()?;
    Some(cursor_after(&page.events).unwrap_or(0).to_string())
}

fn send_error(t: &Target, e: &ChatRouteError) -> String {
    match e {
        ChatRouteError::NotFound(_) => mcp_gate::NO_AGENT.to_string(),
        ChatRouteError::NotRunning(_) | ChatRouteError::AgentExited(_) => format!(
            "Couldn't deliver the message: \"{}\" isn't running.",
            t.name()
        ),
        _ => format!(
            "Couldn't deliver the message to \"{}\". Check it in vibe-station and try again.",
            t.name()
        ),
    }
}

fn stop_error(t: &Target) -> String {
    format!(
        "Couldn't stop \"{}\". Try again, or stop it in vibe-station.",
        t.name()
    )
}

pub(super) async fn stop_agent(ctx: &Arc<Ctx>, caller: McpCaller, raw: Value) -> Outcome {
    let args: StopAgentArgs = parse(vst_mcp::tools::STOP_AGENT, &raw)?;
    mcp_gate::require_write(&caller)?;
    let key = WriteKey::new(&caller, vst_mcp::tools::STOP_AGENT, &raw);
    if let Some(running) = ctx.join(&key) {
        return wait_for(running, key.late_note).await;
    }
    let t = mcp_gate::target(&ctx.deps.sessions, &args.agent_id).await?;
    mcp_gate::require_reachable(&t)?;
    let work = ctx.clone();
    ctx.run_write(key, async move { stop(&work, &caller, t).await })
        .await
}

async fn stop(ctx: &Ctx, caller: &McpCaller, t: Target) -> Outcome {
    let sessions = &ctx.deps.sessions;
    let id = t.session.id.as_str();
    let idle = json!({ "ok": true, "note": NOT_RUNNING_NOTE });
    if t.channel() == Channel::Json {
        let mut cancelled = false;
        for turn in ctx.take_turns(&caller.client_id, id) {
            // Already run or cancelled: nothing to do.
            cancelled |= sessions.cancel_queued_turn(id, &turn).await.is_ok();
        }
        let stopped = match sessions.stop_active_turn(id, None).await {
            Ok(result) => result.stopped,
            Err(ChatRouteError::NoActiveTurn(_)) => false,
            Err(_) => return Err(stop_error(&t)),
        };
        return Ok(if stopped || cancelled {
            json!({ "ok": true })
        } else {
            idle
        });
    }
    if t.is_stopped_terminal() {
        return Ok(idle);
    }
    let cant_resume = caller.access == McpAccess::ControlAsk
        && mcp_gate::resume_gate(sessions, caller, &t).await.is_err();
    sessions.done_session(id).await.map_err(|e| match e {
        DoneError::NotFound(_) | DoneError::NotAgent(_) => mcp_gate::NO_AGENT.to_string(),
        DoneError::Internal(_) => stop_error(&t),
    })?;
    Ok(if cant_resume {
        json!({ "ok": true, "note": format!("{} can't resume it.", caller.client_name) })
    } else {
        json!({ "ok": true })
    })
}

pub(super) async fn resume_agent(ctx: &Arc<Ctx>, caller: McpCaller, raw: Value) -> Outcome {
    let args: ResumeAgentArgs = parse(vst_mcp::tools::RESUME_AGENT, &raw)?;
    mcp_gate::require_write(&caller)?;
    let key = WriteKey::new(&caller, vst_mcp::tools::RESUME_AGENT, &raw);
    if let Some(running) = ctx.join(&key) {
        return wait_for(running, key.late_note).await;
    }
    let sessions = &ctx.deps.sessions;
    let t = mcp_gate::target(sessions, &args.agent_id).await?;
    mcp_gate::require_reachable(&t)?;
    // Rich Chat has no process to bring back: the next message starts it, and
    // that message is gated. Resuming it here would open a Terminal.
    if t.channel() == Channel::Json {
        return Ok(json!({ "ok": true, "note": "Send a message to continue." }));
    }
    mcp_gate::resume_gate(sessions, &caller, &t).await?;
    let work = ctx.clone();
    ctx.run_write(key, async move {
        let sessions = &work.deps.sessions;
        let t = mcp_gate::target(sessions, &args.agent_id).await?;
        mcp_gate::resume_gate(sessions, &caller, &t).await?;
        // Not the lifecycle state: it can lag behind a pane that already died.
        let was_running = sessions.has_live_process(&t.session);
        sessions
            .resume_session(&args.agent_id)
            .await
            .map_err(resume_error)?;
        Ok(if was_running {
            json!({ "ok": true, "note": "It was already running." })
        } else {
            json!({ "ok": true })
        })
    })
    .await
}

fn resume_error(e: ResumeError) -> String {
    match e {
        ResumeError::NotFound(_) => mcp_gate::NO_AGENT.to_string(),
        ResumeError::NotRunning(m) | ResumeError::Archived(m) | ResumeError::AskUnsupported(m) => m,
        ResumeError::Account(problem) => problem.to_string(),
        // Its subfolder is gone or unusable.
        ResumeError::BadRequest(_) => "The agent's folder can't be used any more.".to_string(),
        ResumeError::Internal(_) => "Couldn't resume the agent.".to_string(),
    }
}
