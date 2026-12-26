//! The access-level gate for MCP tool calls (an app connected from outside).
//!
//! Every refusal is the text shown to the app. Anything that can't be read or
//! determined refuses.
//!
//! It lives beside the session routes, not with the rest of MCP in `vst-daemon`,
//! because it reads how a running agent was launched, which is private there.
//!
//! | Check | Function |
//! |---|---|
//! | the agent exists and is visible | [`target`] |
//! | text and prompts | [`prepare_text`] |
//! | may this app drive this agent | [`check_send`], [`resume_gate`] |
//! | the Terminal pane can take input | [`check_terminal_delivery`] |
//! | where a new agent may start | [`start_channel`] |

use vst_agents::permissions::resolve_for_session;
use vst_agents::plugin::{AgentPlugin, DEFAULT_COMMAND_PREFIXES};
use vst_agents::registry::resolve_plugin;
use vst_agents::skill_tokens::escape_skill_text;
use vst_lifecycle::channel::session_channel;
use vst_types::rest::mcp::McpAccess;
use vst_types::{
    AskSupport, Channel, CliId, LifecycleState, PaneSnapshot, PermissionChoice, PermissionLevel,
    ProjectRecord, SessionHome, SessionRecord, SessionType, TerminalReadiness, WorktreeRecord,
};

use super::SessionRoutes;

/// The one answer for an id that isn't a visible agent.
pub const NO_AGENT: &str = "No agent with that id.";
/// The answer for an agent in a plain PTY (not reachable from here).
pub const PTY_ONLY_IN_APP: &str = "This agent can only be used in vibe-station.";
/// The longest message or prompt, in characters.
pub const MAX_TEXT_CHARS: usize = 32_000;

/// The connected app making a call.
#[derive(Clone, Debug)]
pub struct McpCaller {
    pub client_id: String,
    pub client_name: String,
    pub access: McpAccess,
}

/// A visible agent session, in a project, a worktree or a Vibe.
#[derive(Clone, Debug)]
pub struct Target {
    pub session: SessionRecord,
}

impl Target {
    pub fn channel(&self) -> Channel {
        session_channel(self.session.channel, Some(self.session.use_tmux))
    }

    pub fn name(&self) -> &str {
        self.session
            .name
            .as_deref()
            .filter(|n| !n.is_empty())
            .unwrap_or(&self.session.id)
    }

    /// Where the permission level above the agent's own is stored: its
    /// worktree or its Vibe. Leaving it out would skip that level.
    fn permission_base(&self) -> Option<String> {
        self.session
            .home
            .permission_base_id(self.session.worktree_id.as_deref())
    }

    /// A Terminal agent whose process is over.
    pub fn is_stopped_terminal(&self) -> bool {
        self.channel() != Channel::Json
            && matches!(
                self.session.lifecycle.state,
                LifecycleState::Done | LifecycleState::Exited
            )
    }
}

pub fn project_visible(project: &ProjectRecord) -> bool {
    project.hidden != Some(true)
}

pub fn worktree_visible(worktree: &WorktreeRecord) -> bool {
    worktree.hidden_at.is_none()
}

fn agent_visible(session: &SessionRecord) -> bool {
    session.r#type == SessionType::Agent
        && session.archived_at.is_none()
        && session.lifecycle.state != LifecycleState::Drafting
}

/// The agents of a project that an app can see.
fn project_agents(project: &ProjectRecord) -> impl Iterator<Item = &SessionRecord> {
    let shown = project_visible(project);
    project
        .worktrees
        .iter()
        .filter(|w| worktree_visible(w))
        .flat_map(|w| &w.sessions)
        .chain(&project.direct_sessions)
        .filter(move |s| shown && agent_visible(s))
}

/// Every agent an app can see.
pub async fn visible_agents(routes: &SessionRoutes) -> Vec<Target> {
    let projects = routes.store.get_all_projects().await;
    let vibes = routes.store.get_all_vibes().await;
    projects
        .iter()
        .flat_map(project_agents)
        .chain(
            vibes
                .iter()
                .flat_map(|v| &v.chats)
                .filter(|s| agent_visible(s)),
        )
        .map(|session| Target {
            session: session.clone(),
        })
        .collect()
}

/// The agent `id`, or [`NO_AGENT`] for anything else (terminal, draft,
/// archived, hidden, unknown).
pub async fn target(routes: &SessionRoutes, id: &str) -> Result<Target, String> {
    let found = routes.store.find_session(id).await;
    found
        .filter(|(home, session)| match home {
            SessionHome::Project(project) => project_agents(project).any(|s| s.id == id),
            SessionHome::Vibe(_) => agent_visible(session),
        })
        .map(|(_, session)| Target { session })
        .ok_or_else(|| NO_AGENT.to_string())
}

/// Refuses a `read` app.
pub fn require_write(caller: &McpCaller) -> Result<(), String> {
    match caller.access {
        McpAccess::Read => Err(format!(
            "{} has read-only access. You can change this in vibe-station, Settings, Remote Access.",
            caller.client_name
        )),
        McpAccess::ControlAsk | McpAccess::Full => Ok(()),
    }
}

/// Refuses a plain-PTY agent for send, stop and resume.
pub fn require_reachable(t: &Target) -> Result<(), String> {
    if t.channel() == Channel::Pty {
        return Err(PTY_ONLY_IN_APP.to_string());
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextKind {
    Message,
    /// The first prompt of a new agent (a launch argument for Terminal CLIs).
    Prompt,
}

/// Turn an app's text into what may be delivered: sanitise, trim and size,
/// flag guard (prompts), command guard (`control_ask`), then skill escaping so
/// `{/name}` and backslashes arrive literally.
pub fn prepare_text(
    access: McpAccess,
    kind: TextKind,
    prefixes: &[char],
    raw: &str,
) -> Result<String, String> {
    let clean = vst_review::sanitize_paste_text(raw);
    let text = clean.trim();
    if text.is_empty() {
        return Err("The message is empty.".to_string());
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err("The message is too long. The limit is 32,000 characters.".to_string());
    }
    if kind == TextKind::Prompt && text.starts_with('-') {
        return Err("A first prompt can't start with \"-\".".to_string());
    }
    if access != McpAccess::Full {
        if let Some(prefix) = command_prefix(text, prefixes) {
            return Err(command_refusal(prefix));
        }
    }
    Ok(escape_skill_text(text))
}

/// What [`prepare_text`] refuses for this agent.
pub fn command_prefixes(routes: &SessionRoutes, t: &Target) -> &'static [char] {
    plugin(routes, t).map_or(DEFAULT_COMMAND_PREFIXES, |p| p.command_prefixes())
}

fn command_prefix(line: &str, prefixes: &[char]) -> Option<char> {
    line.trim_start()
        .chars()
        .next()
        .filter(|c| prefixes.contains(c))
}

fn command_refusal(prefix: char) -> String {
    if prefix == '$' {
        "Messages that start with $ need Full control.".to_string()
    } else {
        "Messages that start with ! or / need Full control.".to_string()
    }
}

/// A Terminal CLI gets its first prompt as a bare argument, where a lone word
/// can be one of the CLI's own subcommands (`codex logout`).
pub fn check_launch_prompt(channel: Channel, prompt: &str) -> Result<(), String> {
    if channel != Channel::Json && !prompt.contains(char::is_whitespace) {
        return Err("A first prompt needs more than one word.".to_string());
    }
    Ok(())
}

// ── Level gates ─────────────────────────────────────────────────────────────

fn runs_without_asking(caller: &McpCaller, t: &Target) -> String {
    format!(
        "\"{}\" runs without asking. {} needs Full control to message it. It can still read it.",
        t.name(),
        caller.client_name
    )
}

fn not_ready(t: &Target) -> String {
    format!("\"{}\" isn't ready for input. Try again shortly.", t.name())
}

fn waiting(t: &Target) -> String {
    format!(
        "\"{}\" is waiting for your approval. Answer it in vibe-station, then ask me to continue.",
        t.name()
    )
}

fn mode_deleted(caller: &McpCaller, t: &Target) -> String {
    format!(
        "The mode of \"{}\" was deleted, so {} can't use it from here.",
        t.name(),
        caller.client_name
    )
}

/// The agent's harness, or `None` when nothing says what it is (an older agent
/// whose mode was deleted).
pub fn harness(routes: &SessionRoutes, t: &Target) -> Option<CliId> {
    let setup = routes.resolve_session_setup(&t.session);
    setup.harness_known.then_some(setup.cli)
}

fn plugin(routes: &SessionRoutes, t: &Target) -> Option<Box<dyn AgentPlugin>> {
    harness(routes, t).map(resolve_plugin)
}

/// The agent's effective permission level, or `None` when it can't be read.
pub async fn level(routes: &SessionRoutes, t: &Target) -> Option<PermissionLevel> {
    resolve_for_session(&routes.store, &t.session.id, t.permission_base().as_deref())
        .await
        .ok()
        .map(|p| p.level)
}

/// The harness and effective level checks shared by send and resume: resolved
/// Ask, on a channel where Ask is supported.
async fn must_resolve_to_ask(
    routes: &SessionRoutes,
    caller: &McpCaller,
    t: &Target,
) -> Result<Box<dyn AgentPlugin>, String> {
    let plugin = plugin(routes, t).ok_or_else(|| mode_deleted(caller, t))?;
    let level = level(routes, t).await.ok_or_else(|| not_ready(t))?;
    if level != PermissionLevel::Ask {
        return Err(runs_without_asking(caller, t));
    }
    match plugin.ask_support(t.channel()) {
        AskSupport::Supported => Ok(plugin),
        AskSupport::Pending { reason } => Err(reason.to_string()),
        AskSupport::Unsupported { .. } => Err(runs_without_asking(caller, t)),
    }
}

/// Ask must be complete, and remembered approvals only count for the app that
/// started the agent.
async fn complete_ask(
    routes: &SessionRoutes,
    caller: &McpCaller,
    t: &Target,
    plugin: &dyn AgentPlugin,
) -> Result<(), String> {
    if plugin.ask_caveat(t.channel()).is_some() {
        return Err(format!(
            "\"{}\" only asks for some actions. {} needs Full control to message it.",
            t.name(),
            caller.client_name
        ));
    }
    let remembered = routes
        .store
        .list_allowed_kinds(&t.session.id)
        .await
        .map_err(|_| not_ready(t))?;
    if remembered.is_empty() {
        return Ok(());
    }
    let started_by_caller = routes
        .store
        .mcp_session(&t.session.id)
        .await
        .map_err(|_| not_ready(t))?
        .is_some_and(|row| row.client_id == caller.client_id);
    if started_by_caller {
        return Ok(());
    }
    Err(format!(
        "\"{}\" has approvals you chose to remember. {} needs Full control to message it.",
        t.name(),
        caller.client_name
    ))
}

/// Whether a `control_ask` app may give this agent work: it must be set to Ask
/// AND be running on Ask (each alone leaves a hole).
pub async fn ask_gate(
    routes: &SessionRoutes,
    caller: &McpCaller,
    t: &Target,
) -> Result<(), String> {
    let plugin = must_resolve_to_ask(routes, caller, t).await?;
    let running = routes
        .target_running_level(&t.session.id, t.permission_base().as_deref())
        .await
        .map_err(|_| not_ready(t))?;
    if running != PermissionLevel::Ask {
        if t.channel() == Channel::Json {
            return Err(runs_without_asking(caller, t));
        }
        // No launch level yet: still starting, not "needs a restart".
        if t.session.lifecycle.state == LifecycleState::NotStarted {
            return Err(not_ready(t));
        }
        return Err(format!(
            "\"{}\" needs a restart in vibe-station before it asks. Then {} can message it.",
            t.name(),
            caller.client_name
        ));
    }
    complete_ask(routes, caller, t, plugin.as_ref()).await
}

/// Whether `caller` may relaunch this Terminal agent: the relaunch must come
/// up on Ask. Always passes for Full control.
pub async fn resume_gate(
    routes: &SessionRoutes,
    caller: &McpCaller,
    t: &Target,
) -> Result<(), String> {
    require_write(caller)?;
    if caller.access == McpAccess::Full {
        return Ok(());
    }
    let plugin = must_resolve_to_ask(routes, caller, t).await?;
    complete_ask(routes, caller, t, plugin.as_ref()).await
}

/// Whether this agent is waiting for the user to answer an approval.
pub async fn waiting_for_approval(routes: &SessionRoutes, t: &Target) -> bool {
    if t.channel() == Channel::Json {
        return routes
            .json_registry
            .get(&t.session.id)
            .is_some_and(|a| a.pending_permissions_count() > 0);
    }
    routes
        .is_terminal_awaiting_approval(&t.session, t.permission_base().as_deref())
        .await
}

/// The level checks for `send_message`: access, channel, `ask_gate`, and no
/// open Rich Chat approval. A Terminal target also needs
/// [`check_terminal_delivery`] right before the paste.
pub async fn check_send(
    routes: &SessionRoutes,
    caller: &McpCaller,
    t: &Target,
) -> Result<(), String> {
    require_write(caller)?;
    require_reachable(t)?;
    if t.is_stopped_terminal() {
        return Err(stopped(routes, caller, t).await);
    }
    if caller.access == McpAccess::ControlAsk {
        // First: its reason is permanent, some of `ask_gate`'s are passing.
        require_provable_input(routes, caller, t)?;
        ask_gate(routes, caller, t).await?;
    }
    if t.channel() == Channel::Json && waiting_for_approval(routes, t).await {
        return Err(waiting(t));
    }
    Ok(())
}

/// The refusal for a stopped Terminal agent.
pub async fn stopped(routes: &SessionRoutes, caller: &McpCaller, t: &Target) -> String {
    let mut message = format!("\"{}\" is stopped. Use resume_agent first.", t.name());
    if resume_gate(routes, caller, t).await.is_err() {
        message.push_str(&format!(" {} can't resume it.", caller.client_name));
    }
    message
}

// ── Terminal delivery ───────────────────────────────────────────────────────

/// Below Full control, a Terminal agent takes messages only from a CLI whose
/// pane can be proven ready for input: a paste into anything else could answer
/// a dialog.
fn require_provable_input(
    routes: &SessionRoutes,
    caller: &McpCaller,
    t: &Target,
) -> Result<(), String> {
    if caller.access == McpAccess::Full || t.channel() == Channel::Json {
        return Ok(());
    }
    let plugin = plugin(routes, t).ok_or_else(|| mode_deleted(caller, t))?;
    if plugin.terminal_delivery().is_some() {
        return Ok(());
    }
    Err(format!(
        "\"{}\" runs in a Terminal whose input can't be checked, so {} can't message it. \
         Use a Rich Chat agent, or send the message in vibe-station.",
        t.name(),
        caller.client_name
    ))
}

enum Pane {
    Gone,
    Unreadable,
    Screen(PaneSnapshot),
}

/// Look at the pane, leaving copy mode first (it swallows Enter).
async fn read_pane(routes: &SessionRoutes, tmux_name: &str) -> Pane {
    let tmux = routes.tmux.clone();
    let name = tmux_name.to_string();
    tokio::task::spawn_blocking(move || {
        if !tmux.has_session(&name) {
            return Pane::Gone;
        }
        let pane = vst_proc::tmux::exact_pane(&name);
        let Some(flags) = tmux.pane_flags(&pane) else {
            return Pane::Unreadable;
        };
        if flags.dead {
            return Pane::Gone;
        }
        if flags.in_mode && tmux.cancel_mode(&pane).is_err() {
            return Pane::Unreadable;
        }
        let (Ok(text), Some((cursor_x, cursor_y))) =
            (tmux.capture_screen(&pane), tmux.pane_cursor(&pane))
        else {
            return Pane::Unreadable;
        };
        Pane::Screen(PaneSnapshot {
            text,
            cursor_x,
            cursor_y,
        })
    })
    .await
    .unwrap_or(Pane::Unreadable)
}

/// Run immediately before pasting `text` into a Terminal agent, at every
/// level: the pane must be readable and not on an approval dialog, and, for a
/// CLI with proven delivery, idle at an empty prompt. Below Full control only
/// such a CLI takes messages at all.
pub async fn check_terminal_delivery(
    routes: &SessionRoutes,
    caller: &McpCaller,
    t: &Target,
    text: &str,
) -> Result<(), String> {
    if t.channel() == Channel::Json {
        return Ok(());
    }
    require_reachable(t)?;
    if t.is_stopped_terminal() {
        return Err(stopped(routes, caller, t).await);
    }
    require_provable_input(routes, caller, t)?;
    if t.session.lifecycle.state == LifecycleState::NotStarted {
        return Err(not_ready(t));
    }
    // A deleted mode's harness is unknown: its screen can't be judged.
    let plugin = plugin(routes, t).ok_or_else(|| mode_deleted(caller, t))?;
    let pane = match read_pane(routes, &t.session.tmux_name).await {
        Pane::Gone => return Err(stopped(routes, caller, t).await),
        Pane::Unreadable => return Err(not_ready(t)),
        Pane::Screen(pane) => pane,
    };
    let readiness = plugin.terminal_readiness(&pane);
    if readiness == TerminalReadiness::AwaitingApproval {
        return Err(waiting(t));
    }
    if let Some(caps) = plugin.terminal_delivery() {
        if readiness != TerminalReadiness::Ready {
            return Err(not_ready(t));
        }
        if !caps.multiline_ok && text.contains('\n') {
            return Err(format!("\"{}\" only takes single-line messages.", t.name()));
        }
    }
    Ok(())
}

// ── Starting agents ─────────────────────────────────────────────────────────

/// Where a new agent starts and the permission choice stored on it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StartPlan {
    pub channel: Channel,
    pub choice: PermissionChoice,
}

/// Ask that is supported and complete on `channel`.
fn asks_fully(plugin: &dyn AgentPlugin, channel: Channel) -> bool {
    (channel != Channel::Json || plugin.supports_json())
        && plugin.ask_support(channel) == AskSupport::Supported
        && plugin.ask_caveat(channel).is_none()
}

/// Choose the channel and stored permission choice for a new agent.
/// `default_channel` is the user's effective default for the harness;
/// `requested` is the app's `permission` argument (`Inherit` when absent).
pub fn start_channel(
    caller: &McpCaller,
    plugin: &dyn AgentPlugin,
    default_channel: Channel,
    requested: PermissionChoice,
) -> Result<StartPlan, String> {
    require_write(caller)?;
    // MCP never creates a plain-PTY agent.
    let default_channel = match default_channel {
        Channel::Pty => Channel::Tmux,
        other => other,
    };
    let (choice, order) = if caller.access == McpAccess::Full {
        if requested != PermissionChoice::Ask {
            return Ok(StartPlan {
                channel: default_channel,
                choice: requested,
            });
        }
        (
            PermissionChoice::Ask,
            [default_channel, Channel::Json, Channel::Tmux],
        )
    } else {
        if requested == PermissionChoice::AutoApprove {
            return Err(format!(
                "{} needs Full control to start an agent that runs without asking.",
                caller.client_name
            ));
        }
        (
            PermissionChoice::Ask,
            [Channel::Json, Channel::Tmux, Channel::Tmux],
        )
    };
    if let Some(channel) = order.into_iter().find(|c| asks_fully(plugin, *c)) {
        return Ok(StartPlan { channel, choice });
    }
    let pending = order.into_iter().find_map(|c| match plugin.ask_support(c) {
        AskSupport::Pending { reason } => Some(reason.to_string()),
        _ => None,
    });
    Err(pending.unwrap_or_else(|| {
        if caller.access == McpAccess::Full {
            "This agent can't ask before acting. Leave permission unset or use auto_approve."
                .to_string()
        } else {
            format!(
                "This agent can't ask before acting, so {} needs Full control to start it.",
                caller.client_name
            )
        }
    }))
}
