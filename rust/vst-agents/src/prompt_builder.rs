//! 3-layer prompt builder (ports `services/promptBuilder.ts`); see
//! `docs/ARCHITECTURE.md` for the layered-prompt design.
//!
//! L1 — base: `assets/agent-system-prompt.md` (embedded at compile
//! time, cached) + the Rich-Chat-only subagent fragment when `rich_chat`.
//! L2 — context: project + worktree + mode context.
//! L3 — rules: `<project>/AGENTS.md` or `<project>/.vibe-station/rules.md`.
//! Self-name — when `SelfName` is not `Off`, its section is the last block
//! (see `push_self_name_section`).
//!
//! The L1/subagent assets are embedded via `include_str!` so the crate is
//! self-contained and tests are deterministic. They previously lived under
//! the now-removed Node `daemon/src/assets/`; moved into this crate's own
//! `assets/` directory (source of truth) when the Node daemon was hard-removed.

use std::sync::Mutex;

use vst_types::{
    LifecycleState, ProjectRecord, SessionNameSource, SessionRecord, SessionType, WorktreeRecord,
};

// The agent prompt asset files, embedded once at compile time.
const SKILL_MD: &str = include_str!("../assets/agent-system-prompt.md");
const SUBAGENT_MD: &str = include_str!("../assets/agent-subagent-richchat.md");
const SUBAGENT_TERMINAL_MD: &str = include_str!("../assets/agent-subagent-terminal.md");
const SELF_NAME_MD: &str = include_str!("../assets/agent-self-name.md");
const SELF_NAME_WORKTREE_MD: &str = include_str!("../assets/agent-self-name-worktree.md");
const SELF_NAME_MAIN_MD: &str = include_str!("../assets/agent-self-name-main.md");

static CACHED_SKILL_MD: Mutex<Option<String>> = Mutex::new(None);
static CACHED_SUBAGENT_MD: Mutex<Option<String>> = Mutex::new(None);
static CACHED_SUBAGENT_TERMINAL_MD: Mutex<Option<String>> = Mutex::new(None);

fn load_skill_md() -> String {
    let mut cache = CACHED_SKILL_MD.lock().unwrap();
    if let Some(c) = cache.as_ref() {
        return c.clone();
    }
    let content = SKILL_MD.to_string();
    *cache = Some(content.clone());
    content
}

fn load_subagent_md() -> String {
    let mut cache = CACHED_SUBAGENT_MD.lock().unwrap();
    if let Some(c) = cache.as_ref() {
        return c.clone();
    }
    let content = SUBAGENT_MD.to_string();
    *cache = Some(content.clone());
    content
}

fn load_subagent_terminal_md() -> String {
    let mut cache = CACHED_SUBAGENT_TERMINAL_MD.lock().unwrap();
    if let Some(c) = cache.as_ref() {
        return c.clone();
    }
    let content = SUBAGENT_TERMINAL_MD.to_string();
    *cache = Some(content.clone());
    content
}

/// Force-reload the skill cache (useful for tests).
pub fn reset_skill_cache_for_test() {
    *CACHED_SKILL_MD.lock().unwrap() = None;
    *CACHED_SUBAGENT_MD.lock().unwrap() = None;
    *CACHED_SUBAGENT_TERMINAL_MD.lock().unwrap() = None;
}

/// Input to `build_prompt` (worktree context).
#[derive(Clone)]
pub struct BuildPromptInput {
    pub project: ProjectRecord,
    pub worktree: WorktreeRecord,
    pub mode_context: Option<String>,
    pub user_prompt: Option<String>,
    pub rich_chat: bool,
    pub self_name: SelfName,
}

/// Input to `build_direct_prompt` (direct context, no worktree).
#[derive(Clone)]
pub struct BuildDirectPromptInput {
    pub project: ProjectRecord,
    pub mode_context: Option<String>,
    pub user_prompt: Option<String>,
    pub rich_chat: bool,
    pub self_name: SelfName,
}

/// Output of either builder.
#[derive(Clone, Debug)]
pub struct BuiltPrompt {
    pub system_prompt: String,
    pub task_prompt: Option<String>,
}

/// Which self-naming section (if any) the system prompt carries.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SelfName {
    /// No section: the session is already named, a subagent, or restored.
    #[default]
    Off,
    /// `vst agent name "<title>"` only: a non-main or direct session.
    Session,
    /// `vst agent name "Main"` only: a worktree's main agent whose worktree is
    /// already named.
    MainSession,
    /// `vst agent name "Main"` + `vst worktree name`: the worktree's main
    /// agent while the worktree still has its placeholder name.
    SessionAndWorktree,
}

impl SelfName {
    /// The section's markdown, `None` for `Off`.
    #[must_use]
    pub fn section(self) -> Option<&'static str> {
        match self {
            Self::Off => None,
            Self::Session => Some(SELF_NAME_MD),
            Self::MainSession => Some(SELF_NAME_MAIN_MD),
            Self::SessionAndWorktree => Some(SELF_NAME_WORKTREE_MD),
        }
    }
}

/// Pick the self-naming section for a spawn. `worktree` is the session's
/// worktree, `None` for a direct session (which is never "Main", whatever its
/// `is_main` says).
#[must_use]
pub fn resolve_self_name(s: &SessionRecord, worktree: Option<&WorktreeRecord>) -> SelfName {
    match worktree {
        _ if !wants_self_name(s) => SelfName::Off,
        Some(w) if s.is_main && w.is_auto_named() => SelfName::SessionAndWorktree,
        Some(_) if s.is_main => SelfName::MainSession,
        _ => SelfName::Session,
    }
}

/// True when the agent should be told to name itself: a fresh top-level Agent
/// session whose name is still a placeholder (heuristic or "Agent N").
///
/// - Subagents are excluded: the parent's `--prompt` already describes them.
///   A worktree's MAIN agent is not a subagent here even when it has a parent:
///   `vst worktree create` run by an agent links it to that agent, and it still
///   owns a new worktree that only has a placeholder name.
/// - "Fresh" = no native or ACP conversation yet. A restored or reconnected
///   session is mid-task; renaming it (and its worktree) then would rename
///   something the user already recognises.
#[must_use]
pub fn wants_self_name(s: &SessionRecord) -> bool {
    s.r#type == SessionType::Agent
        && (s.parent_session_id.is_none() || (s.is_main && s.worktree_id.is_some()))
        && s.agent_chat_id.is_none()
        && s.acp_session_id.is_none()
        && !s.name_source.is_some_and(SessionNameSource::is_explicit)
}

/// Build the layered prompt for a worktree agent spawn.
pub fn build_prompt(input: &BuildPromptInput) -> BuiltPrompt {
    let l1 = if input.rich_chat {
        format!("{}\n{}", load_skill_md(), load_subagent_md())
    } else {
        format!("{}\n{}", load_skill_md(), load_subagent_terminal_md())
    };

    let wt_path = format!(
        "{}/projects/{}/worktrees/{}",
        crate::home::home_dir().display(),
        input.project.id,
        input.worktree.id
    );
    let mut l2_lines: Vec<String> = vec![
        String::new(),
        "## Context".into(),
        String::new(),
        format!("**Your working directory (worktree):** {wt_path}"),
        "> This is where you must read and write all files. Do NOT work in the project base directory.".into(),
        String::new(),
        format!("**Project:** {}", input.project.id),
        format!("**Project base directory:** {} — for reference only; do not edit files here", input.project.absolute_path),
        format!("**Default branch:** {}", input.project.default_branch.as_deref().unwrap_or("main")),
        format!("**Worktree:** {}", input.worktree.id),
        format!("**Branch:** {}", input.worktree.branch),
        format!("**Base branch:** {} @ {}", input.worktree.base_branch, input.worktree.base_sha),
    ];

    if !input.worktree.sessions.is_empty() {
        l2_lines.push(String::new());
        l2_lines.push("**Sibling sessions in this worktree:**".into());
        for s in &input.worktree.sessions {
            let ty = session_type_str(s.r#type);
            let state = lifecycle_state_str(s.lifecycle.state);
            l2_lines.push(format!(
                "- {} ({}, type={}, state={})",
                s.id,
                if s.is_main { "main" } else { ty },
                ty,
                state
            ));
        }
    }

    if let Some(mode_context) = &input.mode_context {
        l2_lines.push(String::new());
        l2_lines.push("## Mode Instructions".into());
        l2_lines.push(String::new());
        l2_lines.push(mode_context.clone());
    }

    let l2 = l2_lines.join("\n");
    let l3 = read_project_rules(&input.project.absolute_path);

    let mut system_prompt = l1;
    system_prompt.push('\n');
    system_prompt.push_str(&l2);
    if let Some(rules) = l3 {
        system_prompt.push('\n');
        system_prompt.push_str(&rules);
    }
    push_self_name_section(&mut system_prompt, input.self_name);

    BuiltPrompt {
        system_prompt,
        task_prompt: input.user_prompt.clone().filter(|s| !s.is_empty()),
    }
}

/// Build the layered prompt for a direct (no-worktree) agent spawn.
pub fn build_direct_prompt(input: &BuildDirectPromptInput) -> BuiltPrompt {
    let l1 = if input.rich_chat {
        format!("{}\n{}", load_skill_md(), load_subagent_md())
    } else {
        format!("{}\n{}", load_skill_md(), load_subagent_terminal_md())
    };

    let mut l2_lines: Vec<String> = vec![
        String::new(),
        "## Context".into(),
        String::new(),
        format!(
            "**Your working directory:** {}",
            input.project.absolute_path
        ),
        "> This is a direct session running in the project directory (no worktree isolation)."
            .into(),
        String::new(),
        format!("**Project:** {}", input.project.id),
    ];

    if input.project.is_git && input.project.default_branch.is_some() {
        l2_lines.push(format!(
            "**Default branch:** {}",
            input.project.default_branch.as_deref().unwrap()
        ));
        l2_lines.push(String::new());
        l2_lines.push("> Note: You are editing files directly in the project directory.".into());
        l2_lines
            .push("> Changes will affect the current working tree (no branch isolation).".into());
    } else {
        l2_lines.push(String::new());
        l2_lines.push("> This is a non-git project. No version control is active.".into());
    }

    if let Some(mode_context) = &input.mode_context {
        l2_lines.push(String::new());
        l2_lines.push("## Mode Instructions".into());
        l2_lines.push(String::new());
        l2_lines.push(mode_context.clone());
    }

    let l2 = l2_lines.join("\n");
    let l3 = read_project_rules(&input.project.absolute_path);

    let mut system_prompt = l1;
    system_prompt.push('\n');
    system_prompt.push_str(&l2);
    if let Some(rules) = l3 {
        system_prompt.push('\n');
        system_prompt.push_str(&rules);
    }
    push_self_name_section(&mut system_prompt, input.self_name);

    BuiltPrompt {
        system_prompt,
        task_prompt: input.user_prompt.clone().filter(|s| !s.is_empty()),
    }
}

/// Append the self-naming section (if any) as the last block of the system
/// prompt, after L3: buried mid-prompt, agents answering a plain question
/// skipped it. The blank line keeps it off an AGENTS.md with no trailing
/// newline.
fn push_self_name_section(system_prompt: &mut String, self_name: SelfName) {
    if let Some(section) = self_name.section() {
        system_prompt.push_str("\n\n");
        system_prompt.push_str(section);
    }
}

fn read_project_rules(project_path: &str) -> Option<String> {
    let candidates = [
        std::path::Path::new(project_path).join("AGENTS.md"),
        std::path::Path::new(project_path)
            .join(".vibe-station")
            .join("rules.md"),
    ];
    for candidate in &candidates {
        if let Ok(content) = std::fs::read_to_string(candidate) {
            return Some(content);
        }
    }
    None
}

fn session_type_str(t: SessionType) -> &'static str {
    match t {
        SessionType::Agent => "agent",
        SessionType::Terminal => "terminal",
    }
}

pub(crate) fn lifecycle_state_str(s: LifecycleState) -> &'static str {
    match s {
        LifecycleState::NotStarted => "not_started",
        LifecycleState::Working => "working",
        LifecycleState::Idle => "idle",
        LifecycleState::WaitingForHuman => "waiting_for_human",
        LifecycleState::Done => "done",
        LifecycleState::Exited => "exited",
        LifecycleState::Drafting => "drafting",
    }
}

#[cfg(test)]
mod mention_docs_tests {
    use super::SKILL_MD;

    /// The prompt asset must keep documenting every mention form the web-ui emits.
    #[test]
    fn asset_documents_all_mention_forms() {
        for needle in [
            "@agent:Fix",
            "@agent:\"Fix login\"",
            "@worktree:\"",
            "@project:\"",
            "@\"my dir/a b.ts\"",
            "\\\\",
            "\\\"",
            "(id=",
            "[Mentions:",
            "MAY be appended",
        ] {
            assert!(SKILL_MD.contains(needle), "asset missing `{needle}`");
        }
    }

    /// The L1 prompt must forbid kill-by-name/pattern (a `pkill -f` matches other
    /// agents' full command lines, which carry their system prompts).
    #[test]
    fn asset_forbids_kill_by_name() {
        assert!(SKILL_MD.contains("pkill -f"));
        assert!(SKILL_MD.contains("$!"));
    }
}

#[cfg(test)]
mod chat_image_docs_tests {
    use super::SUBAGENT_MD;

    /// The Rich Chat prompt must tell agents how to make an image appear (web-ui `ChatImage`).
    #[test]
    fn rich_chat_prompt_documents_chat_images() {
        assert!(SUBAGENT_MD.contains("## Showing images in chat"));
        for needle in ["vst artifact add <absolute-path>", "10 MiB", "data:image/"] {
            assert!(SUBAGENT_MD.contains(needle), "asset missing `{needle}`");
        }
    }
}
