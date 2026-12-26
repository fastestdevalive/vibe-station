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
    LifecycleState, ProjectRecord, SessionNameSource, SessionRecord, SessionType, VibeRecord,
    WorktreeRecord,
};

// The agent prompt asset files, embedded once at compile time.
const SKILL_MD: &str = include_str!("../assets/agent-system-prompt.md");
const SUBAGENT_MD: &str = include_str!("../assets/agent-subagent-richchat.md");
const SUBAGENT_TERMINAL_MD: &str = include_str!("../assets/agent-subagent-terminal.md");
const SELF_NAME_MD: &str = include_str!("../assets/agent-self-name.md");
const SELF_NAME_WORKTREE_MD: &str = include_str!("../assets/agent-self-name-worktree.md");
const SELF_NAME_MAIN_MD: &str = include_str!("../assets/agent-self-name-main.md");
const PROJECT_ICON_MD: &str = include_str!("../assets/project-icon.md");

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
    pub dir: String,
    pub mode_context: Option<String>,
    pub user_prompt: Option<String>,
    pub rich_chat: bool,
    pub self_name: SelfName,
    pub project_icon: bool,
}

/// Input to `build_direct_prompt` (direct context, no worktree).
#[derive(Clone)]
pub struct BuildDirectPromptInput {
    pub project: ProjectRecord,
    pub dir: String,
    pub mode_context: Option<String>,
    pub user_prompt: Option<String>,
    pub rich_chat: bool,
    pub self_name: SelfName,
    pub project_icon: bool,
}

/// Input to `build_vibe_prompt` (Vibe chat, both Rich Chat and Terminal channels).
#[derive(Clone)]
pub struct BuildVibePromptInput {
    pub vibe: VibeRecord,
    pub data_vibes_root: std::path::PathBuf,
    pub mode_context: Option<String>,
    pub user_prompt: Option<String>,
    pub rich_chat: bool,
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

/// True when the agent should be asked to find and set the project's icon:
/// same eligibility as [`wants_self_name`] (fresh top-level Agent or worktree
/// main agent, never subagents, first prompt only), while the project has
/// neither `icon` nor `icon_placeholder` set and holds something to take an icon from.
#[must_use]
pub fn wants_project_icon(s: &SessionRecord, project: &ProjectRecord) -> bool {
    s.r#type == SessionType::Agent
        && (s.parent_session_id.is_none() || (s.is_main && s.worktree_id.is_some()))
        && s.agent_chat_id.is_none()
        && s.acp_session_id.is_none()
        && project.icon.is_none()
        && project.icon_placeholder.is_none()
        && has_project_files(&project.absolute_path)
}

/// False for an empty or just-created project. Asking there would only get a placeholder, which then stops
/// every later agent from looking once the real icon exists.
fn has_project_files(root: &str) -> bool {
    std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            !name.starts_with('.') && !name.starts_with("readme") && !name.starts_with("license")
        })
}

/// Build the layered prompt for a worktree agent spawn.
pub fn build_prompt(input: &BuildPromptInput) -> BuiltPrompt {
    let l1 = if input.rich_chat {
        format!("{}\n{}", load_skill_md(), load_subagent_md())
    } else {
        format!("{}\n{}", load_skill_md(), load_subagent_terminal_md())
    };

    let wt_root =
        crate::paths::Paths::default().worktree_path(&input.project.id, &input.worktree.id);
    let cwd_pb = crate::context::join_scope_dir(&wt_root, &input.dir);
    let wt_path = cwd_pb.display();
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
    if !input.dir.is_empty() {
        l2_lines.push(format!("**Working folder:** {}", input.dir));
    }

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
    let folder_l3 = (!input.dir.is_empty())
        .then(|| std::fs::read_to_string(cwd_pb.join("AGENTS.md")).ok())
        .flatten();

    let mut system_prompt = l1;
    system_prompt.push('\n');
    system_prompt.push_str(&l2);
    if let Some(rules) = l3 {
        system_prompt.push('\n');
        system_prompt.push_str(&rules);
    }
    if let Some(folder_rules) = folder_l3 {
        system_prompt.push('\n');
        system_prompt.push_str(&folder_rules);
    }
    push_self_name_section(&mut system_prompt, input.self_name);
    push_project_icon_section(&mut system_prompt, input.project_icon);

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

    let cwd_pb = crate::context::join_scope_dir(
        std::path::Path::new(&input.project.absolute_path),
        &input.dir,
    );
    let mut l2_lines: Vec<String> = vec![
        String::new(),
        "## Context".into(),
        String::new(),
        format!("**Your working directory:** {}", cwd_pb.display()),
        "> This is a direct session running in the project directory (no worktree isolation)."
            .into(),
        String::new(),
        format!("**Project:** {}", input.project.id),
    ];
    if !input.dir.is_empty() {
        l2_lines.push(format!("**Working folder:** {}", input.dir));
    }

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
    let folder_l3 = (!input.dir.is_empty())
        .then(|| std::fs::read_to_string(cwd_pb.join("AGENTS.md")).ok())
        .flatten();

    let mut system_prompt = l1;
    system_prompt.push('\n');
    system_prompt.push_str(&l2);
    if let Some(rules) = l3 {
        system_prompt.push('\n');
        system_prompt.push_str(&rules);
    }
    if let Some(folder_rules) = folder_l3 {
        system_prompt.push('\n');
        system_prompt.push_str(&folder_rules);
    }
    push_self_name_section(&mut system_prompt, input.self_name);
    push_project_icon_section(&mut system_prompt, input.project_icon);

    BuiltPrompt {
        system_prompt,
        task_prompt: input.user_prompt.clone().filter(|s| !s.is_empty()),
    }
}

/// Build the layered prompt for a Vibe chat (Rich Chat or Terminal).
/// No git rules and no project-icon paragraph; includes `VIBE.md`, capped
/// `MEMORY.md` (≤ 200 lines), and a one-line-per-topic list.
pub fn build_vibe_prompt(input: &BuildVibePromptInput) -> BuiltPrompt {
    let l1 = if input.rich_chat {
        format!("{}\n{}", load_skill_md(), load_subagent_md())
    } else {
        load_skill_md()
    };

    let mut l2_lines: Vec<String> = vec![
        String::new(),
        "## Context".into(),
        String::new(),
        format!("**Your working directory:** {}", input.vibe.folder),
        "> This is a Vibe chat running in a plain working folder (not a git repository).".into(),
        String::new(),
        format!("**Vibe:** {} (id={})", input.vibe.name, input.vibe.id),
    ];

    if let Some(mode_context) = &input.mode_context {
        l2_lines.push(String::new());
        l2_lines.push("## Mode Instructions".into());
        l2_lines.push(String::new());
        l2_lines.push(mode_context.clone());
    }

    let mem = vst_vibes::memory::read_vibe_prompt_memory(&input.data_vibes_root, &input.vibe.id);
    if !mem.about.trim().is_empty() || !mem.memory_lines.is_empty() || !mem.topics.is_empty() {
        l2_lines.push(String::new());
        l2_lines.push("## Vibe Memory".into());
        if !mem.about.trim().is_empty() {
            l2_lines.push(String::new());
            l2_lines.push("### About (VIBE.md)".into());
            l2_lines.push(mem.about.trim().to_string());
        }
        if !mem.memory_lines.is_empty() {
            l2_lines.push(String::new());
            l2_lines.push("### Memory (MEMORY.md)".into());
            for line in &mem.memory_lines {
                l2_lines.push(format!("- {line}"));
            }
        }
        if !mem.topics.is_empty() {
            l2_lines.push(String::new());
            l2_lines.push("### Memory Topics (open with `vst memory read <topic>`)".into());
            for topic in &mem.topics {
                if topic.first_line.is_empty() {
                    l2_lines.push(format!("- `{}`", topic.name));
                } else {
                    l2_lines.push(format!("- `{}`: {}", topic.name, topic.first_line));
                }
            }
        }
    }

    let mut system_prompt = l1;
    system_prompt.push('\n');
    system_prompt.push_str(&l2_lines.join("\n"));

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

fn push_project_icon_section(system_prompt: &mut String, ask: bool) {
    if ask {
        system_prompt.push_str("\n\n");
        system_prompt.push_str(PROJECT_ICON_MD.trim_end());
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
