//! The 11 MCP tools: names and argument shapes. The public process publishes
//! these schemas and forwards the raw arguments; the daemon deserialises them
//! into the same structs and executes.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const LIST_PROJECTS: &str = "list_projects";
pub const LIST_VIBES: &str = "list_vibes";
pub const LIST_WORKTREES: &str = "list_worktrees";
pub const LIST_AGENTS: &str = "list_agents";
pub const LIST_MODES: &str = "list_modes";
pub const CREATE_WORKTREE: &str = "create_worktree";
pub const START_AGENT: &str = "start_agent";
pub const SEND_MESSAGE: &str = "send_message";
pub const READ_REPLIES: &str = "read_replies";
pub const STOP_AGENT: &str = "stop_agent";
pub const RESUME_AGENT: &str = "resume_agent";

/// Every tool name, in `tools/list` order.
pub const TOOL_NAMES: [&str; 11] = [
    LIST_PROJECTS,
    LIST_VIBES,
    LIST_WORKTREES,
    LIST_AGENTS,
    LIST_MODES,
    CREATE_WORKTREE,
    START_AGENT,
    SEND_MESSAGE,
    READ_REPLIES,
    STOP_AGENT,
    RESUME_AGENT,
];

/// `read_replies.waitSeconds` when not given.
pub const DEFAULT_WAIT_SECONDS: u32 = 30;
/// `read_replies.waitSeconds` upper bound.
pub const MAX_WAIT_SECONDS: u32 = 50;

/// The permission level an app may ask for when it starts an agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ToolPermission {
    /// The agent asks the user before acting.
    Ask,
    /// The agent acts without asking. Needs Full control.
    AutoApprove,
}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListProjectsArgs {}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListVibesArgs {}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListWorktreesArgs {
    /// Only this project's worktrees.
    pub project_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListAgentsArgs {
    /// Only this project's agents.
    pub project_id: Option<String>,
    /// Only this worktree's agents.
    pub worktree_id: Option<String>,
    /// Only this Vibe's chats.
    pub vibe_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListModesArgs {}

#[derive(Clone, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeArgs {
    /// From list_projects.
    pub project_id: String,
    /// From list_modes. Give this or harness.
    pub mode_id: Option<String>,
    /// A CLI without a mode, such as claude or codex. Give this or modeId.
    pub harness: Option<String>,
    /// The first message to the new agent.
    pub prompt: String,
    /// New branch name; generated when omitted.
    pub branch: Option<String>,
    /// Display name of the worktree.
    pub name: Option<String>,
    /// Defaults to what your access level and the project allow.
    pub permission: Option<ToolPermission>,
}

/// Exactly one of `project_id`, `worktree_id` and `vibe_id`.
#[derive(Clone, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StartAgentArgs {
    /// Start in the project folder. Give only one of projectId, worktreeId and vibeId.
    pub project_id: Option<String>,
    /// Start in an existing worktree.
    pub worktree_id: Option<String>,
    /// Start a chat in a Vibe, from list_vibes.
    pub vibe_id: Option<String>,
    /// From list_modes. Give this or harness; a Vibe has its own default.
    pub mode_id: Option<String>,
    /// A CLI without a mode, such as claude or codex. Give this or modeId.
    pub harness: Option<String>,
    /// The first message to the new agent.
    pub prompt: String,
    /// Display name of the agent.
    pub name: Option<String>,
    /// Defaults to what your access level and the project allow.
    pub permission: Option<ToolPermission>,
}

#[derive(Clone, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageArgs {
    /// From list_agents.
    pub agent_id: String,
    pub text: String,
}

#[derive(Clone, Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadRepliesArgs {
    /// From list_agents.
    pub agent_id: String,
    /// The cursor from the previous call; omit for the latest messages.
    pub after: Option<String>,
    /// How long to wait for a reply, 0 to 50 seconds (default 30).
    pub wait_seconds: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopAgentArgs {
    /// From list_agents.
    pub agent_id: String,
}

#[derive(Clone, Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResumeAgentArgs {
    /// From list_agents.
    pub agent_id: String,
}

// Message text and prompts never reach a log through `Debug`.
macro_rules! redacted_debug {
    ($($name:ident),+) => {$(
        impl std::fmt::Debug for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.debug_struct(stringify!($name)).finish_non_exhaustive()
            }
        }
    )+};
}
redacted_debug!(CreateWorktreeArgs, StartAgentArgs, SendMessageArgs);
