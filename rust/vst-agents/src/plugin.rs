//! `AgentPlugin` trait + supporting types — ports `services/spawn.ts`'s
//! `interface AgentPlugin` (moved here per Gotcha #11; the trait lives with
//! the plugins, not `vst-proc`).
//!
//! The trait is the single extension point for CLI-specific behaviour
//! (`docs/PLUGINS.md` § Agent plugin): every behaviour that differs between
//! `claude`, `cursor`, `opencode` and `agy` is a method on this trait, never
//! an `if/else` on a `CliId` in calling code (Gotcha #2). Calling code
//! resolves the plugin once via [`crate::registry::resolve_plugin`] and then
//! calls trait methods.
//!
//! Every **optional** method has a default body (returning `None` /
//! not-implemented / the documented default), exactly as the TS interface's
//! `?` methods are optional. The required methods (`get_launch_command`,
//! `get_environment`, `get_ready_signal`, `compose_launch_prompt`) must be
//! implemented by every plugin.
//!
//! `run_turn` / `TurnInput` / `TurnContext` / `get_acp_connection` belong to
//! `04b`/`04c` (the ACP transport and json-agent-chat application halves);
//! `supports_acp()` here is only a boolean marker. The `run_turn` bridge
//! (TurnContext/TurnInput/GetAcpConnection + the `AgentPlugin::run_turn`
//! method) is part of 04c, driven over the shared `crate::acp_run_turn`.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::{
    rest::modes::AccountSwitchSupport, AccountHandover, AccountIdentity, AccountLinkMeta,
    AskSupport, Channel, ChatIds, HandoverArgs, HomeId, LimitSignal, LimitsResult, NormalizedEvent,
    PaneSnapshot, PermissionLevel, ResolvedAccount, SessionHome, SessionRecord, SharedEntries,
    TerminalDeliveryCaps, TerminalReadiness, ToolKind, WorktreeRecord,
};

use crate::acp_connection::{AcpConnection, AcpLaunchSpec};
use crate::acp_transport::AcpTransportError;
use crate::chat_fork::{ForkError, ForkRequest, ForkSupport};
use crate::file_effects::default_acp_effects;
use crate::native_history_importer::NativeHistoryImporter;
use crate::normalize::AcpEnrichHook;
use crate::tool_call_tracker::MergedToolCall;
use vst_types::artifacts::FileEffect;

/// How a plugin delivers its system/task prompts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptDelivery {
    /// Prompts are passed via CLI flags / launch config (no post-launch paste).
    Inline,
    /// Prompts are sent to stdin after launch.
    PostLaunch,
}

/// The ready signal a plugin waits for after spawning: an optional sentinel
/// string searched in pane output, plus a fallback delay in ms.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReadySignal {
    pub sentinel: Option<&'static str>,
    pub fallback_ms: u64,
}

/// Oldest CLI version vibe-station is verified against for a harness.
///
/// Doctor emits a `Warn` row when the installed binary is older than
/// `version`; nothing is blocked or withheld.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VersionFloor {
    pub version: crate::cli_version::Version,
    pub why: &'static str,
}

/// The context an agent session runs in — ports the slice of `ResolvedContext`
/// (04c) that 04a's plugin methods need: the working directory (`cwd`) and
/// whether it is a worktree or direct session.
#[derive(Clone, Debug)]
pub struct PluginContext {
    /// Root of the scope (worktree checkout, project dir, or Vibe folder).
    pub scope_root: PathBuf,
    /// The working directory (`scope_root` joined with `dir`).
    pub cwd: PathBuf,
    pub home: HomeId,
    /// `Some` iff a worktree context; `None` for a direct (project) session or Vibe chat.
    pub worktree: Option<WorktreeRecord>,
}

/// Everything a plugin needs to spawn / compose for a worktree, direct, or
/// Vibe session — ports `LaunchConfig` from `spawn.ts`.
#[derive(Clone, Debug)]
pub struct LaunchConfig {
    pub home: SessionHome,
    pub ctx: PluginContext,
    pub session: SessionRecord,
    pub daemon_port: u16,
    /// Per-mode model override passed to the agent CLI when set.
    pub model: Option<String>,
    /// The session's account folder, set by the spawn site after the account
    /// resolves; `None` = System login.
    pub account_dir: Option<PathBuf>,
    /// Resolved permission level for this launch (Ask vs AutoApprove).
    pub permission: PermissionLevel,
}

/// An already-resolved skill invocation (skill-invocation-in-chat) — a plugin
/// only formats a directive from these; it never resolves skill names itself.
#[derive(Clone, Debug)]
pub struct SkillInvocation {
    pub name: String,
    pub args: String,
    pub path: Option<String>,
}

/// Input to [`AgentPlugin::compose_launch_prompt`].
#[derive(Clone, Debug)]
pub struct ComposePromptInput {
    pub system_prompt: String,
    pub task_prompt: Option<String>,
    pub session_id: String,
    pub system_prompt_file: String,
    pub launch_cfg: LaunchConfig,
}

/// Result of [`AgentPlugin::compose_launch_prompt`]. Mirrors the TS method's
/// `{ launchArgs?, postLaunchInput?, postLaunchSubmit?, useShell?, shellLine? }`.
#[derive(Clone, Debug, Default)]
pub struct ComposePromptResult {
    pub launch_args: Option<Vec<String>>,
    pub post_launch_input: Option<String>,
    pub post_launch_submit: bool,
    pub use_shell: bool,
    pub shell_line: Option<String>,
}

/// Result of [`AgentPlugin::list_models`].
#[derive(Clone, Debug, Default)]
pub struct ListModelsResult {
    pub models: Vec<String>,
    pub error: Option<String>,
}

/// One entry in a CLI's starter mode bundle. `model_name` is a name to look
/// up in this CLI's OWN discovery/curated list at creation time (R13a) — e.g.
/// e.g. "sonnet" for claude, matched by plain membership against
/// `resolve_cli_models(cli).models`. `None` means "use `default_model()`
/// literally, no discovery lookup required" (the generic-CLI shape, R14).
pub struct StarterBundleEntry {
    pub name: String,
    pub model_name: Option<String>,
    pub context: String,
}

/// Args passed to the chat-id methods (`provide_chat_id` / `capture_chat_id` /
/// `refresh_chat_id_on_toggle`).
#[derive(Clone, Debug)]
pub struct CaptureArgs<'a> {
    pub session: &'a SessionRecord,
    pub home: &'a SessionHome,
    /// Root of the scope (worktree checkout, project path, or Vibe folder).
    pub scope_root: &'a str,
    /// The session's working directory (`scope_root` joined with `dir`).
    pub cwd: &'a str,
    /// Only present for `refresh_chat_id_on_toggle` (a worktree session's record).
    pub worktree: Option<&'a WorktreeRecord>,
    /// The session's account folder, or `None` for the System login (Decision 6).
    /// Every CLI-store lookup prefers it over `$HOME`/env.
    pub account_dir: Option<PathBuf>,
}

/// Args passed to `capture_native_chat_id`.
#[derive(Clone, Debug)]
pub struct CaptureNativeChatIdArgs<'a> {
    pub session: &'a SessionRecord,
    pub home: &'a SessionHome,
    pub cwd: &'a str,
    pub acp_session_id: &'a str,
    /// The session's account folder, or `None` for the System login (Decision 6).
    pub account_dir: Option<PathBuf>,
}

/// Args passed to `get_restore_command`.
#[derive(Clone, Debug)]
pub struct RestoreArgs<'a> {
    pub session: &'a SessionRecord,
    pub home: &'a SessionHome,
    pub scope_root: &'a str,
    pub cwd: &'a str,
    pub model: Option<&'a str>,
    /// The session's account folder, or `None` for the System login (Decision 6).
    pub account_dir: Option<PathBuf>,
    /// Resolved permission level for this restore (Ask vs AutoApprove).
    pub permission: PermissionLevel,
}

/// The user's message + attachments for one turn — ports `TurnInput` from
/// `spawn.ts`. Skill invocations are ALREADY RESOLVED by the caller
/// (`jsonAgent.ts`'s `runOneTurn` via `resolveSkillInvocations`); the plugin
/// only FORMATS them (`format_skill_directive`), never resolves.
#[derive(Clone, Debug)]
pub struct TurnInput {
    pub message: String,
    /// Absolute paths to attached files (already injected into `message` too).
    pub attachment_paths: Vec<String>,
    /// True for turn 1 — the plugin applies the system prompt (per-CLI
    /// transport). Resumed turns rely on the CLI's own session state.
    pub is_first_turn: bool,
    /// Zero, one, or many resolved skill invocations. `None` (not `[]`) when
    /// no token resolved.
    pub skill_invocations: Option<Vec<SkillInvocation>>,
}

/// Callback the plugin invokes with each spawned child PID (the child MUST be
/// its own process group so the core can group-kill orphans on boot/abort).
pub type OnSpawn = Arc<dyn Fn(u32) + Send + Sync>;
/// Fired once by `run_turn_acp` right after `send_prompt` — from then on the
/// turn has a prompt in flight, so a mid-turn steer can land on it.
pub type OnPromptDispatched = Arc<dyn Fn() + Send + Sync>;

/// The lazy create-or-return callback for this session's ONE persistent
/// `AcpConnection`. The plugin builds the launch spec (argv/env — CLI-specific,
/// docs/PLUGINS.md § Agent plugin) and an optional per-CLI `enrich` hook; the core
/// (`JsonAgentSession`) owns caching, `initialize`, `session/new`-or-`load`,
/// and disposal. Only present for plugins that call it.
///
/// The frozen `AcpTransport` trait is NOT dyn-compatible (it uses `impl
/// Future` return types, RPITIT), so the callback returns the concrete
/// [`AcpConnection`] (cheap to clone — it's `Arc<Inner>`) rather than a trait
/// object. This matches the TS, where `getAcpConnection` returns a concrete
/// `AcpConnection`.
pub type GetAcpConnection = Arc<
    dyn Fn(
            AcpLaunchSpec,
            Option<Arc<AcpEnrichHook>>,
        )
            -> Pin<Box<dyn Future<Output = Result<AcpConnection, AcpTransportError>> + Send>>
        + Send
        + Sync,
>;

/// Everything a plugin needs to run a JSON-channel turn for a worktree OR
/// direct session — ports `TurnContext` from `spawn.ts`. `cwd` is the worktree
/// path OR the project path (direct). `chatId` is reused across turns.
pub struct TurnContext {
    pub scope_root: PathBuf,
    pub cwd: PathBuf,
    pub home: SessionHome,
    pub worktree: Option<WorktreeRecord>,
    pub session: SessionRecord,
    /// The vibe-station turn this context was built for.
    pub turn_id: String,
    /// Harness chat/session id, when captured (turn ≥ 2).
    pub chat_id: Option<String>,
    /// Per-mode model override.
    pub model: Option<String>,
    /// Absolute path to the system-prompt file (applied on the first turn).
    pub system_prompt_file: PathBuf,
    pub daemon_port: u16,
    /// The session's account folder; `None` = System login (Decision 6).
    pub account_dir: Option<PathBuf>,
    pub on_spawn: Option<OnSpawn>,
    /// Called (once, CLI-agnostic) after the turn's prompt is dispatched.
    pub on_prompt_dispatched: Option<OnPromptDispatched>,
    /// Lazy create-or-return this session's persistent ACP connection.
    pub get_acp_connection: GetAcpConnection,
    /// Resolved permission level for this turn (Ask vs AutoApprove).
    pub permission: PermissionLevel,
}

/// What it takes to start a CLI's ACP agent for a session, for a turn or a fork.
pub struct AcpLaunch {
    /// argv/env before the session layer adds the vst env and the account.
    pub spec: AcpLaunchSpec,
    /// Per-CLI enrichment of streamed tool events.
    pub enrich: Option<Arc<AcpEnrichHook>>,
}

/// How a running Rich Chat agent is moved between permission levels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionSwitch {
    ConfigOption {
        id: &'static str,
        ask_values: &'static [&'static str],
        auto_value: Option<&'static str>,
    },
    Respawn,
}

/// The `VSTPRMT:<sessionId>` verification needle (`promptVerificationNeedle`).
pub fn prompt_verification_needle(session_id: &str) -> String {
    format!("VSTPRMT:{session_id}")
}

/// Async result helper — `Box<dyn Future>` (implicitly `'static`) is used for
/// dyn-compatibility of the trait's async methods with `Box<dyn AgentPlugin>`.
/// Implementations move owned data into their futures, so a `'static` bound is
/// sound (no method returns a future borrowing `&self`).
pub type AsyncResult<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// A provider-reported context occupancy, independent of billed turn usage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContextSnapshot {
    pub used: i64,
    pub capacity: i64,
}

/// Optional ACP request and pure parser for a provider's context occupancy.
#[derive(Clone, Copy)]
pub struct AcpContextProbe {
    pub method: &'static str,
    pub parse: fn(&serde_json::Value) -> Option<ContextSnapshot>,
}

/// A task the agent says it moved to the background, as its vendor
/// notification names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BackgroundedTask<'a> {
    /// The agent's task id: a `terminal/create` id when the agent uses one,
    /// otherwise its own id (grok: the tool-call id).
    pub task_id: &'a str,
    /// The command the task runs, for when `task_id` names no terminal.
    pub command: Option<&'a str>,
    /// Its working directory, if the notification says.
    pub cwd: Option<&'a str>,
}

/// How a CLI says which of its host terminals now run in the background
/// (`AgentPlugin::acp_backgrounded_terminal`). Both functions are pure.
#[derive(Clone, Copy)]
pub struct AcpBackgroundedTerminal {
    /// Reads one vendor ACP ext notification `(method, params)`.
    pub read: for<'a> fn(&str, &'a serde_json::Value) -> Option<BackgroundedTask<'a>>,
    /// Whether a `terminal/create` `(command, args)` ran exactly
    /// [`BackgroundedTask::command`]. Used only when the task id names no
    /// terminal; when it is not sure, it must say `false`.
    pub ran: fn(&str, &[String], &str) -> bool,
}

/// Shell (`!`), slash command (`/`) and omp's Python prompt (`$`). Also what a
/// harness that can't be determined is held to.
pub const DEFAULT_COMMAND_PREFIXES: &[char] = &['!', '/', '$'];

/// The agent-plugin extension point (`AgentPlugin` in `spawn.ts`).
///
/// Implementations are stateless singletons; `resolve_plugin` returns a fresh
/// boxed instance per call, matching the TS `createXPlugin()` factories.
pub trait AgentPlugin: Send + Sync {
    fn acp_context_probe(&self) -> Option<AcpContextProbe> {
        None
    }
    /// For a CLI that keeps a `terminal/wait_for_exit` pending on its
    /// background commands: how it says which terminals those are, so Stop
    /// (which kills the waited-on commands) spares them. A terminal is spared
    /// when the task id names it, or else when it is the only live terminal
    /// that `ran` the task's command; with none or several, nothing is spared
    /// (a foreground command must not outlive Stop). Default: `None`.
    fn acp_backgrounded_terminal(&self) -> Option<AcpBackgroundedTerminal> {
        None
    }
    fn name(&self) -> &str;
    /// Default model id for the UI when creating modes for this CLI.
    fn default_model(&self) -> &str;
    /// Default mode icon key derived from the mode's CLI and (for model-aware
    /// plugins like opencode) its model. claude/cursor/agy return a constant;
    /// opencode returns `"deepseek"` when the model names deepseek
    /// (case-insensitive), else `"opencode"`. Required — no default, matching
    /// the plan's Decision 1.
    fn default_mode_icon(&self, model: Option<&str>) -> &'static str;
    fn prompt_delivery(&self) -> PromptDelivery;
    /// Extra settle time after ready sentinel, before stdin paste.
    fn post_sentinel_delay_ms(&self) -> Option<u64> {
        None
    }

    /// Return argv (binary + flags) — tmux execs this directly, no shell.
    fn get_launch_command(&self, cfg: &LaunchConfig) -> Vec<String>;
    /// Extra env vars for the process.
    fn get_environment(&self, cfg: &LaunchConfig) -> BTreeMap<String, String>;
    fn get_ready_signal(&self) -> ReadySignal;
    /// Optional readiness probe for sending the initial Terminal prompt.
    fn terminal_launch_readiness(&self) -> Option<fn(&PaneSnapshot) -> TerminalReadiness> {
        None
    }
    fn compose_launch_prompt(&self, input: ComposePromptInput) -> ComposePromptResult;

    /// This CLI's hardwired base default execution channel, used when no
    /// explicit/inherited channel and no user override resolves otherwise.
    /// Required — every plugin must pick a channel. Invariant: a plugin whose
    /// `default_channel()` is `Channel::Json` must also `supports_json()`.
    fn default_channel(&self) -> Channel;

    /// One-time-per-worktree setup of CLI-specific workspace files (hook
    /// scripts, settings, plugin files). Idempotent — safe to re-run.
    fn setup_workspace_hooks(&self, _workspace_path: &str) -> AsyncResult<()> {
        Box::pin(async {})
    }

    /// Pre-spawn: obtain a chat id before launching (e.g. cursor-agent
    /// create-chat).
    fn provide_chat_id(&self, _args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        Box::pin(async { None })
    }

    /// Post-ready: capture the agent's chat id written to a token file.
    fn capture_chat_id(&self, _args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        Box::pin(async { None })
    }

    /// Self-heal the chat id on a tty→json toggle.
    fn refresh_chat_id_on_toggle(&self, _args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        Box::pin(async { None })
    }

    /// Return the list of models available for this CLI.
    fn list_models(&self) -> AsyncResult<ListModelsResult>;

    /// Read this CLI's subscription limit windows through the CLI's OWN binary
    /// (never tokens, credential files or user config). Default: `unsupported`
    /// (hidden by the scheduler). Contract: never panics, bounded by a timeout,
    /// failures are `LimitsResult.status`.
    fn get_limits(&self) -> AsyncResult<LimitsResult> {
        let harness = self.name().to_string();
        Box::pin(async move { LimitsResult::unsupported(&harness, &crate::util::now_iso_8601()) })
    }

    // -----------------------------------------------------------------
    // Accounts (multi-account plan, R1: every CLI-specific account fact
    // lives here or in this harness's one `*_accounts.rs` file)
    // -----------------------------------------------------------------

    /// Whether this CLI supports named accounts. Default `false`: a harness
    /// whose login can only be redirected by shadowing the whole home
    /// directory (agy) ships without accounts instead of hiding `~/.ssh` and
    /// `~/.gitconfig` from the agent (Decision 12/A8).
    fn supports_accounts(&self) -> bool {
        false
    }

    /// The env vars that point this CLI at `acct`'s own login directory.
    ///
    /// CONTRACT: empty for the System login (`acct.dir == None`) — the daemon's
    /// own environment already IS the System login, so nothing is overridden.
    /// Applied at every spawn site through
    /// [`crate::account_env::merge_account_env`], which is the only place an
    /// account reaches a process env (Decision 3).
    fn account_env(&self, _acct: &ResolvedAccount) -> BTreeMap<String, String> {
        BTreeMap::new()
    }

    /// The env var an API-key account's key is delivered through, or `None`
    /// when this CLI has no API-key method. The key is env-only: never argv
    /// (so never in `ps`), never logged, never serialized (R6).
    fn account_api_key_env(&self) -> Option<&'static str> {
        None
    }

    /// argv of the vendor's own sign-in command, run with the account's env
    /// inside its folder, or `None` when the CLI has no non-interactive login
    /// argv. The shell line is built by
    /// [`crate::account_cmd::login_shell_line`] (API keys are never included).
    fn account_login_command(&self, _acct: &ResolvedAccount) -> Option<Vec<String>> {
        None
    }

    /// argv of the vendor's read-only identity command ("who is signed in"),
    /// run with the account's env. `None` ⇒ the account's `auth` stays
    /// `unknown` and the display name falls back to label/id (Decision 12).
    fn account_identity_command(&self, _acct: &ResolvedAccount) -> Option<Vec<String>> {
        None
    }

    /// Parse [`Self::account_identity_command`]'s output (stdout, or stderr when
    /// stdout is blank) into an identity.
    ///
    /// CONTRACT: pure and tolerant — any shape mismatch (or a failed command)
    /// returns `AccountIdentity::default()`, i.e. `signed_in: None` = "unknown",
    /// which changes nothing. Never parses a credential file.
    fn parse_account_identity(&self, _stdout: &str, _exit_ok: bool) -> AccountIdentity {
        AccountIdentity::default()
    }

    /// The CLI's own system directory plus the entries symlinked into an
    /// account folder (skills, settings, ...). `None` ⇒ nothing is shared.
    /// Identity-bearing files are deliberately never shared (Decision 1).
    fn account_shared_entries(&self) -> Option<SharedEntries> {
        None
    }

    /// How the add-folder dialog describes this CLI's login folder: field
    /// label, helper note, example path, the harness's own folder and whether
    /// its identity command can verify sign-in (set by the daemon, so this
    /// returns `false`). Default: a generic "Folder" with no note.
    fn account_link_meta(&self) -> AccountLinkMeta {
        AccountLinkMeta {
            example_path: String::new(),
            field_label: "Folder".to_string(),
            field_note: None,
            system_dir: None,
            verifies_identity: false,
            first_run_note: None,
        }
    }

    /// Whether a folder whose direct entry NAMES are `names` looks like this
    /// CLI's login folder. CONTRACT: only file/dir names are passed in, never
    /// file contents; default `true` (no check).
    fn account_folder_looks_valid(&self, _names: &[String]) -> bool {
        true
    }

    /// The one sentence shown in place of the default step-2 label, for a CLI
    /// whose sign-in is finished inside its own UI. Default `None`.
    fn account_sign_in_hint(&self) -> Option<&'static str> {
        None
    }

    /// Env var names to REMOVE from the inherited environment for an account
    /// (so a token from the daemon's own login cannot leak into a named folder).
    /// CONTRACT: empty for the System login; applied by `env -u` wrapping, never
    /// by map entries (Decision 9). Default empty.
    fn account_env_unset(&self, _acct: &ResolvedAccount) -> Vec<&'static str> {
        Vec::new()
    }

    /// Why this CLI ships without accounts, for the Settings row. `Some` iff
    /// [`Self::supports_accounts`] is `false` for a reason the user must see;
    /// `account_switch_support()` is then `None` too.
    fn accounts_unsupported_reason(&self) -> Option<&'static str> {
        None
    }

    /// How an account switch can keep the model's own context: files to copy
    /// (or hard-link) into the target account folder, nothing to copy because
    /// the native store is account-independent, or no bridge at all.
    ///
    /// CONTRACT: pure (no I/O beyond the plugin's own store probing); the
    /// caller's planner downgrades this to Transcript/Fresh when the source
    /// account is gone, the CLI changed or no chat id exists.
    fn account_session_handover(&self, _args: &HandoverArgs<'_>) -> AccountHandover {
        AccountHandover::Unsupported
    }

    /// How `GET /api/supported-clis` advertises an account switch for this CLI
    /// (`native` / `transcript` / `none`). The UI learns it from data, never
    /// from a harness name (R3). Default `None`.
    fn account_switch_support(&self) -> AccountSwitchSupport {
        AccountSwitchSupport::None
    }

    /// [`Self::get_limits`] with the account's env applied, so the probe reads
    /// THAT account's windows. Default ignores `env` and calls `get_limits()`
    /// (correct for CLIs whose limits probe needs no login directory).
    fn get_limits_with_env(&self, _env: BTreeMap<String, String>) -> AsyncResult<LimitsResult> {
        self.get_limits()
    }

    /// One structured chat limit signal, or `None` (default). Feeders:
    /// `vst-agents` maps a vendor ext notification into a [`LimitSignal`] here
    /// and the session reports it through `AccountPort::report_limit`; it is
    /// never persisted as a transcript row (Decision 10).
    fn account_limit_signal(
        &self,
        _method: &str,
        _params: &serde_json::Value,
    ) -> Option<LimitSignal> {
        None
    }

    /// The binary name to check for on PATH (`which <binary_name()>`) when
    /// deciding whether this CLI is "detected" (R10). Defaults to `self.name()`
    /// — correct for claude/opencode/agy, whose plugin id IS their binary name.
    /// Cursor overrides this: its plugin id is `"cursor"` but the binary it
    /// actually spawns is `cursor-agent` (`get_launch_command`, cursor.rs:343).
    fn binary_name(&self) -> &str {
        self.name()
    }

    /// Starter bundle offered the first time this CLI is detected (R12) or via
    /// the explicit "create starter modes" action (R23). Default: one generic
    /// mode named "<cli>-default" with no discovery-dependent model (R14).
    /// Claude overrides with its 3 named modes (R13).
    fn starter_bundle(&self) -> Vec<StarterBundleEntry> {
        vec![StarterBundleEntry {
            name: format!("{}-default", self.name()),
            model_name: None,
            context: "You are a helpful coding assistant.".to_string(),
        }]
    }

    /// Return argv for resuming a prior session, or null for fresh launch.
    ///
    /// CONTRACT: MUST return `None` for a session with no stored id and no
    /// conversation of its own, so the caller falls back to a fresh launch that
    /// re-delivers the initial prompt. SHOULD also verify ≥1 user turn exists
    /// before returning `Some` — consult [`AgentPlugin::chat_established`].
    /// Known deviations: claude/cursor/opencode/agy return `Some` for any stored
    /// id, and claude/cursor/agy additionally fall back to the latest chat in cwd
    /// when no id is stored (`native_chat_id.rs`); pi gates on a real user turn.
    fn get_restore_command(&self, _args: RestoreArgs<'_>) -> AsyncResult<Option<Vec<String>>> {
        Box::pin(async { None })
    }

    /// Whether the session id in `agent_chat_id` corresponds to an actually
    /// established conversation, consulted by `resume_spawn`'s replay gate
    /// (Decision 5): `resume_spawn` re-delivers the initial prompt when
    /// `initial_prompt.is_some() && (agent_chat_id.is_none() || !chat_established)`.
    ///
    /// Default `true`: a stored id is assumed to have a conversation (the
    /// behaviour for claude/cursor/opencode/agy/codex). Plugins whose id can be
    /// recorded up front before any user turn (pi) override this to consult
    /// their native store.
    fn chat_established(&self, _args: RestoreArgs<'_>) -> AsyncResult<bool> {
        Box::pin(async { true })
    }

    /// Whether this plugin can run in the JSON (Rich Chat) channel.
    fn supports_json(&self) -> bool {
        false
    }

    /// How a scheduled message is delivered into this CLI's Terminal (tmux)
    /// pane, or `None` (default) when it cannot be: an unproven CLI is never
    /// pasted into. Return `Some` only once [`AgentPlugin::terminal_readiness`]
    /// is proven against captured pane fixtures for this CLI (ready, working and
    /// approval states) and a paste followed by Enter is known to submit.
    /// Surfaces as `supportsTerminalDelivery` on `GET /supported-clis`.
    fn terminal_delivery(&self) -> Option<TerminalDeliveryCaps> {
        None
    }

    /// Judge, from the visible pane and cursor, whether the CLI is at its
    /// prompt with an empty input box. Contract: pure and cheap (called every
    /// 500 ms), never `Ready` unless the input is provably empty and idle, and
    /// `AwaitingApproval` for any dialog waiting on the human (the daemon never
    /// answers it). Default `Unknown`: never ready.
    fn terminal_readiness(&self, _pane: &PaneSnapshot) -> TerminalReadiness {
        TerminalReadiness::Unknown
    }

    /// ACP migration marker: true once this plugin drives a persistent ACP
    /// connection. In this part this is only a boolean; the actual connection
    /// is `04b`'s territory.
    fn supports_acp(&self) -> bool {
        false
    }

    /// Leading characters this CLI runs as a command instead of sending to the
    /// model. A remote app without Full control can't start a message with one,
    /// so a CLI that adds its own must override this.
    fn command_prefixes(&self) -> &'static [char] {
        DEFAULT_COMMAND_PREFIXES
    }

    /// Whether this harness can prompt the human for approval on `channel`.
    /// Default `Unsupported` until verified live against the real CLI.
    fn ask_support(&self, _channel: Channel) -> AskSupport {
        AskSupport::Unsupported {
            reason: "This harness can't ask for approval yet.",
        }
    }

    /// What Ask does NOT cover on `channel` (e.g. only shell commands ask),
    /// for harnesses whose Ask is `Supported` but partial. Shown to the user
    /// wherever they pick Ask; never blocks. Default `None` (Ask is complete).
    fn ask_caveat(&self, _channel: Channel) -> Option<&'static str> {
        None
    }

    /// How a running Rich Chat agent is switched between permission levels.
    fn permission_switch(&self) -> PermissionSwitch {
        PermissionSwitch::Respawn
    }

    /// Optional extra wording shown on the approval card for `kind`.
    fn permission_card_note(&self, _kind: Option<ToolKind>) -> Option<&'static str> {
        None
    }

    /// Path-bearing file effects of a FINISHED (completed or failed) tool call,
    /// for artifact capture. A failed call yields effects only if it is a shell
    /// call (see `file_effects::ignores_failed`, applied by the session too).
    ///
    /// Contract: pure, no I/O; return paths exactly as the agent reported them
    /// (the daemon resolves relative paths against the session cwd, R16); one
    /// `Write` per file written or edited, `Delete` for a removed file,
    /// `Move` for a rename; `[]` for anything else. Shell commands are read
    /// by the tolerant `shell_effects` parser (artifacts plan, Decision 4). The default covers ACP-generic
    /// shapes (kind + locations + diffs); override only where a recorded
    /// fixture proves the default wrong.
    fn extract_file_effects(&self, call: &MergedToolCall) -> Vec<FileEffect> {
        default_acp_effects(call)
    }

    /// Plan entries carried by a FINISHED tool call (a harness whose todo feed is
    /// a tool, not an ACP `plan` update — opencode's `todowrite`).
    ///
    /// Contract: pure, tolerant, no I/O; `None` for any other call or one that
    /// is not finished; unstable vendor parsing lives in that harness's one
    /// plan file. The default (`None`) means "this harness has no plan tool".
    fn plan_from_tool(&self, _call: &MergedToolCall) -> Option<Vec<vst_types::PlanEntryRecord>> {
        None
    }

    /// Run ONE JSON-channel turn (Decision 2). The plugin spawns its CLI (own
    /// process group for orphan safety), drives the turn over the persistent
    /// ACP connection, and pushes each normalized event into the returned
    /// receiver. Rust has no native async generators, so a spawned task
    /// pushing into the `mpsc::UnboundedReceiver` (matching 04b's own
    /// `PromptTurn.updates` idiom) is the direct equivalent of the TS
    /// `AsyncIterable`.
    ///
    /// The default returns an already-closed receiver, meaning "not
    /// supported" — mirrors the TS optional `runTurn?` method.
    ///
    /// The stream terminates with either a `result` event (normal), an `error`
    /// event (transport/CLI failure), or closes silently on cancel.
    fn run_turn(
        &self,
        _input: TurnInput,
        _ctx: TurnContext,
        _cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        drop(tx); // closed = not supported
        rx
    }

    /// The launch of this CLI's ACP agent; `None` = the CLI has no ACP agent.
    /// Turns and forks both start it from here, so a fork reads the same
    /// account and config as the chat it copies.
    fn acp_launch(&self, _ctx: &TurnContext) -> Option<AcpLaunch> {
        None
    }

    /// Whether this CLI can copy a chat up to a past turn ([`Self::fork_chat`]).
    fn fork_support(&self) -> ForkSupport {
        ForkSupport::None
    }

    /// Copy a chat up to `req.point` into a new chat and return its ids. The
    /// source chat is left as it is. The default has no fork, so the caller
    /// takes the transcript route.
    fn fork_chat(&self, _req: ForkRequest) -> AsyncResult<Result<ChatIds, ForkError>> {
        Box::pin(async { Err(ForkError::PointNotFound) })
    }

    /// Drop the chat id a launch hook recorded for this session, so it cannot
    /// win over the chat a fork or revert just stored. Default: nothing is
    /// recorded.
    fn forget_recorded_chat_id(&self, _scope_root: &Path, _session_id: &str) {}

    /// A forked chat was given up (a failed Revert, or an Undo): make sure
    /// nothing resumes it in place of the chat that was kept. Default: a chat
    /// is only ever resumed by its stored id.
    fn discard_chat(&self, _cwd: &Path, _session_id: &str, _chat: &ChatIds) {}

    /// Format (never resolve) a `<skill-invocations>` directive. Presence is
    /// the gate for offering skills. Default: return the message unchanged.
    fn format_skill_directive(
        &self,
        message: &str,
        _skill_invocations: Option<&[SkillInvocation]>,
    ) -> String {
        message.to_string()
    }

    /// Whether this CLI's mid-turn steering is trusted to reach the model.
    fn supports_mid_turn_steering(&self) -> bool {
        false
    }

    /// The `bridged` / `unavailable` strategies: read the NATIVE chat id out of
    /// band. `identical` plugins (claude, opencode) deliberately do NOT
    /// implement this.
    fn capture_native_chat_id(
        &self,
        _args: CaptureNativeChatIdArgs<'_>,
    ) -> AsyncResult<Option<String>> {
        Box::pin(async { None })
    }

    /// The `unavailable` strategy's declaration: whether a json session can
    /// resume when toggled to the Terminal channel. Default `true`.
    fn supports_json_to_terminal_resume(&self) -> bool {
        true
    }

    /// Read this CLI's at-rest native store so terminal-phase turns can be
    /// backfilled into Rich Chat on a tty→json toggle (Decision 1).
    ///
    /// Default `None` ⇒ toggle reports `historyImported: false` and the UI warns.
    /// Every harness SHOULD override once its store is readable (docs/PLUGINS.md:
    /// importing history is preferred). See `native_history_importer::NativeHistoryImporter`.
    fn native_history_importer(&self) -> Option<&'static dyn NativeHistoryImporter> {
        None
    }

    /// Whether this plugin's `acp_session_id` (the ACP `session/new` id) IS its
    /// own native resume id (Decision 5). Default `false` — for most plugins the
    /// ACP id is a protocol-level handle that either differs from the native id
    /// (`bridged`/`unavailable` strategies) or is discovered post-turn; plugins
    /// that maintain an `agentChatId` equivalent overload it.
    ///
    /// When `true`, the tty→json toggle may reset a stale `acp_session_id` after
    /// refreshing `agent_chat_id`: reconnect prefers `acp_session_id`, but for an
    /// `identical`-strategy plugin (omp) the refreshed native id IS the ACP id, so
    /// a left-over `acp_session_id` from before the terminal moved ids must not
    /// win over it on the next reconnect. See `docs/RICH-CHAT-ACP.md` § Two
    /// session identities.
    fn acp_session_id_is_native(&self) -> bool {
        false
    }

    /// Optional extension metadata payload passed in `session/new` and `session/load`.
    /// Enables plugins (e.g. Claude) to pass CLI-specific options (model, extra CLI args, etc.)
    /// without calling code inspecting CLI IDs (docs/PLUGINS.md Plugin Invariant).
    fn acp_meta(&self, _model: &str) -> Option<serde_json::Value> {
        None
    }

    /// Session-scoped metadata for each establish round, including retries.
    fn acp_session_meta(
        &self,
        model: &str,
        _system_prompt_file: &Path,
    ) -> AsyncResult<Option<serde_json::Value>> {
        let meta = self.acp_meta(model);
        Box::pin(async move { meta })
    }

    /// Turn one vendor ACP extension notification (any method other than
    /// `session/update`, for the current ACP session) into a persisted
    /// `task_signal` row, or `None` to drop it (the default, as before).
    ///
    /// **Contract:** pure; returns a `NormalizedEventKind::TaskSignal` event
    /// carrying a whitelisted, size-clipped `task_signal` payload (the session
    /// stamps id / ts / turn). Vendor parsing lives in the harness's one task
    /// file (claude: `claude_tasks.rs`, raw SDK `task_*` messages opted into by
    /// `acp_meta`). The matching `task_observations` turns the row into task
    /// state.
    fn acp_ext_notification_event(
        &self,
        _method: &str,
        _params: &serde_json::Value,
    ) -> Option<NormalizedEvent> {
        None
    }

    /// Extra env vars for the ACP adapter process, derived from the model the
    /// connection is being set up for. Merged over the daemon's inherited env
    /// and the launch spec's own env (a var can be overridden, not removed).
    /// For a CLI that reads its model from the environment with a priority
    /// above the one requested over ACP (claude: `ANTHROPIC_MODEL`), so a
    /// value inherited from the user's shell cannot override the session's
    /// model. Default: none.
    fn acp_model_env(&self, _model: &str) -> BTreeMap<String, String> {
        BTreeMap::new()
    }

    /// Why the daemon's own environment keeps the launch env from carrying a
    /// session's model (and effort) to this CLI, or `None` when nothing stands
    /// in the way. grok: `GROK_CONFIG_PATH` is set without a valid
    /// `GROK_CONFIG`, so the model overlay is left out to keep the user's file
    /// in force; Terminal sessions lose the model, Rich Chat still sets it
    /// over ACP, and the text says both. Shown as a Rich Chat Status row when a
    /// connection for a session with a model starts, and as a warning in
    /// `/api/doctor` (Settings → Doctor), which covers Terminal; the CLI
    /// `vst doctor` does not list it. Never edits the user's config. Default:
    /// `None`.
    fn launch_env_warning(&self) -> Option<String> {
        None
    }

    /// `true` when `list_models()` is the live, authoritative model list (the
    /// CLI reports exactly what the account can use), so a model outside it
    /// — or a failure to fetch it — is a hard error. Default `false`: the
    /// list is best-effort and callers validate softly.
    fn model_list_is_authoritative(&self) -> bool {
        false
    }

    /// Map a starter-bundle model name (e.g. `"fable"`) onto an id from this
    /// CLI's LIVE model list, or `None` if the account has no such model.
    /// Default: exact membership. A plugin whose live ids are versioned
    /// (claude: `claude-fable-5-1`) overrides this to match by family.
    fn resolve_starter_model(&self, name: &str, live_models: &[String]) -> Option<String> {
        live_models.iter().find(|m| m.as_str() == name).cloned()
    }

    /// Optional `(config_id, value)` pair to set via a follow-up
    /// `session/set_config_option` call right after `session/new`/
    /// `session/load` succeeds, before the first prompt.
    ///
    /// `acp_meta` above is the *preferred* way to hand a model to an ACP
    /// adapter — it rides along on the same request that creates the
    /// session. This hook exists only for adapters that ignore `_meta` at
    /// session-creation time entirely and instead require an explicit
    /// follow-up request (an adapter that ignores `_meta` at session
    /// creation and only ever reads a model from a dedicated
    /// `session/set_config_option` call). Most plugins
    /// should leave this as `None` and use `acp_meta` instead.
    fn acp_initial_config_option(&self, _model: &str) -> Option<(String, String)> {
        None
    }

    /// `true` when this adapter's refusal of the model from
    /// [`Self::acp_initial_config_option`] is deterministic (an invalid value,
    /// never a lost startup race), so the session layer must not respawn to
    /// retry it. Default `false`: a refused model the adapter doesn't list is
    /// retried (opencode's startup race).
    fn acp_model_refusal_is_final(&self) -> bool {
        false
    }

    /// Extra `(config_id, value)` pairs applied via `session/set_config_option`
    /// after the ACP session is created/loaded and its model set, before any
    /// prompt. `model` is the model the connection is set up for. Best
    /// effort: a failure is logged and ignored. Unlike
    /// `acp_initial_config_option` these are never compared or retried.
    ///
    /// For adapter settings that a model change resets and must be re-applied
    /// (e.g. grok's `reasoning_effort`). The Ask/Auto-approve level is not set
    /// here: it goes through the plugin's permission-mode config. Default: none.
    fn acp_session_config_options(&self, _model: &str) -> Vec<(String, String)> {
        Vec::new()
    }

    /// Background-task observations for one persisted event (task tray).
    ///
    /// **Contract:** pure and tolerant — a function of the event's PERSISTED
    /// fields only (`tool_kind`, `tool_input`, `tool_result`, `tool_status`,
    /// `parent_tool_use_id`, ...), never of live adapter state, so rebuilding
    /// from the transcript yields exactly what live observation did. Must not
    /// panic on malformed input. Unstable harness text/format parsing belongs
    /// in ONE file per harness (claude: `claude_tasks.rs`). Default: none, so
    /// the tray stays hidden for harnesses without task support.
    ///
    /// `task_signal` rows (see `acp_ext_notification_event`) are persisted
    /// inputs too: they may yield `Confirmed` / `Ended`, which the registry
    /// treats as authoritative over its OS liveness probe.
    ///
    /// `TaskObservation::TurnSettled` (the event's turn ended, so its
    /// background subagents are done) may only be reported by harnesses whose
    /// turn is held open until its background subagents settle (claude).
    fn task_observations(&self, _ev: &NormalizedEvent) -> Vec<vst_tasks::TaskObservation> {
        Vec::new()
    }

    /// Whether disposing this adapter's ACP connection must also SIGKILL its
    /// descendant process tree, including children that `setsid()` out of the
    /// process group the transport already kills.
    ///
    /// Return `true` ONLY for adapters known to leak their own detached helper
    /// processes (opencode). The default is `false` because the tree walk
    /// cannot tell an adapter-internal helper from a process the AGENT
    /// deliberately detached (a `spawn({detached:true})` dev server, a
    /// background shell) — killing those on every dispose, including every
    /// model switch, would be a regression for adapters that don't leak.
    fn reap_detached_descendants(&self) -> bool {
        false
    }

    /// tmux key names that interrupt a running turn in a terminal session.
    ///
    /// Only the safe `Escape` default ships (plan OQ7): per-CLI overrides are
    /// deferred until the real TUIs are verified. Callers must only send these
    /// when the session is actually working (an Escape into an idle Claude Code
    /// TUI opens rewind).
    fn interrupt_keys(&self) -> Vec<&'static str> {
        vec!["Escape"]
    }

    /// Oldest CLI version vibe-station is verified against, or `None` if no
    /// floor is declared. Below-floor installs produce a doctor `Warn` only;
    /// nothing is blocked or withheld.
    fn version_floor(&self) -> Option<VersionFloor> {
        None
    }

    /// Start any slow, one-time probe this plugin's `ask_support` reads, off the
    /// caller's thread, and return immediately. The daemon calls it for every
    /// plugin at boot so the first `ask_support` already has its answer.
    /// Default: nothing to warm.
    fn warm_up(&self) {}
}

/// Build a [`vst_types::NormalizedEvent`] with the shared stamping fields set,
/// ready for the per-plugin parsers to fill in kind-specific fields. `ts` is
/// ISO-8601 via [`crate::util::now_iso_8601`]; `id` is a fresh uuid v4 via
/// [`crate::util::new_uuid_v4`] so same-millisecond events never collide.
pub(crate) fn base_event(
    session_id: &str,
    provider: vst_types::NormalizedEventProvider,
    kind: vst_types::NormalizedEventKind,
) -> vst_types::NormalizedEvent {
    vst_types::NormalizedEvent {
        id: crate::util::new_uuid_v4(),
        session_id: session_id.to_string(),
        ts: crate::util::now_iso_8601(),
        provider,
        kind,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::base_event;
    use std::collections::HashSet;
    use vst_types::{NormalizedEventKind, NormalizedEventProvider};

    #[test]
    fn base_event_ids_unique_for_same_ms() {
        let mut ids = HashSet::new();
        for _ in 0..1000 {
            let ev = base_event(
                "s",
                NormalizedEventProvider::Claude,
                NormalizedEventKind::Text,
            );
            assert!(ids.insert(ev.id.clone()), "duplicate id: {}", ev.id);
            assert_ne!(ev.id, ev.ts, "id must not equal ts");
        }
    }

    #[test]
    fn base_event_ts_is_iso8601() {
        let ev = base_event(
            "s",
            NormalizedEventProvider::Claude,
            NormalizedEventKind::Text,
        );
        assert!(
            chrono::DateTime::parse_from_rfc3339(&ev.ts).is_ok(),
            "ts not ISO8601: {}",
            ev.ts
        );
        assert!(ev.ts.ends_with('Z'), "ts must end with Z: {}", ev.ts);
    }

    #[test]
    fn interrupt_keys_default_is_escape_for_every_plugin() {
        for cli in [
            vst_types::CliId::Claude,
            vst_types::CliId::Cursor,
            vst_types::CliId::Opencode,
            vst_types::CliId::Agy,
            vst_types::CliId::Codex,
            vst_types::CliId::Pi,
        ] {
            let plugin = crate::resolve_plugin(cli);
            assert_eq!(
                plugin.interrupt_keys(),
                vec!["Escape"],
                "no per-CLI overrides ship yet (OQ7): {cli:?}"
            );
        }
    }

    #[test]
    fn version_floor_matches_expected_harnesses() {
        use crate::cli_version::Version;
        use vst_types::CliId;

        let expected = [
            (CliId::Agy, Some(Version::new(1, 6, 1))),
            (CliId::Grok, Some(Version::new(1, 0, 112))),
            (CliId::Pi, Some(Version::new(0, 73, 1))),
            (CliId::Omp, Some(Version::new(19, 7, 0))),
            (CliId::Codex, Some(Version::new(0, 178, 0))),
            (CliId::Opencode, Some(Version::new(2, 1, 2))),
            (CliId::Claude, None),
            (CliId::Cursor, None),
        ];

        for (cli, want) in expected {
            let plugin = crate::resolve_plugin(cli);
            let got = plugin.version_floor().map(|f| f.version);
            assert_eq!(got, want, "unexpected version_floor for {cli:?}");
            if let Some(floor) = plugin.version_floor() {
                assert!(
                    !floor.why.is_empty(),
                    "version_floor.why must be non-empty for {cli:?}"
                );
            }
        }
    }
}
