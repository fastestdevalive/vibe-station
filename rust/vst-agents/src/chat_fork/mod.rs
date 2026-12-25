//! Copying a chat up to a past turn, for Fork and Revert. A plugin's
//! `AgentPlugin::fork_chat` picks the call its harness understands; this
//! module holds what they share. No vibe-station state is touched here.

pub mod acp_air;
pub mod grok;
pub mod omp;
pub mod opencode;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use crate::acp_connection::{AcpConnection, AcpLaunchSpec};
use vst_types::ChatIds;

/// Whether a harness can copy a chat up to a past turn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ForkSupport {
    /// No native fork: the new chat gets the earlier one as a transcript.
    None,
    AtTurn,
}

/// Where the copy ends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ForkPoint {
    /// The kept turn is the newest one.
    Whole,
    AfterTurn {
        turn_id: String,
        /// The harness id of the turn's last agent message, when it sent one.
        message_id: Option<String>,
        /// The stored texts of the user messages up to the cut, oldest first,
        /// and of the first one after it: for harnesses whose ids never
        /// reach us ([`first_removed_entry`]).
        kept_user_texts: Vec<String>,
        removed_user_text: String,
    },
}

#[derive(Debug)]
pub struct ForkRequest {
    pub point: ForkPoint,
    /// The chat to copy.
    pub source: ChatIds,
    /// Live connection with the source chat loaded.
    pub conn: AcpConnection,
    /// The source session's launch, for harnesses that fork in a side process.
    pub launch: AcpLaunchSpec,
    /// The plugin's `acp_session_meta` for the source session.
    pub meta: Option<serde_json::Value>,
    pub cwd: PathBuf,
    pub account_dir: Option<PathBuf>,
    pub source_session_id: String,
    pub target_session_id: String,
}

#[derive(Debug, thiserror::Error)]
pub enum ForkError {
    /// The harness cannot cut there; the chat can still go the transcript route.
    #[error("the chat cannot be cut at that point")]
    PointNotFound,
    #[error("chat fork failed: {0}")]
    Failed(String),
}

impl ForkRequest {
    /// The harness id of the chat to copy.
    pub(crate) fn source_id(&self) -> Result<&str, ForkError> {
        self.source
            .acp_session_id
            .as_deref()
            .or(self.source.agent_chat_id.as_deref())
            .ok_or_else(|| ForkError::Failed("the chat has no id to fork".to_string()))
    }
}

/// The ids of a copied chat: the harness resumes it by the same id everywhere.
pub(crate) fn chat_ids(id: &str) -> ChatIds {
    ChatIds {
        acp_session_id: Some(id.to_string()),
        agent_chat_id: Some(id.to_string()),
    }
}

/// Which of the harness's user messages (`entries`, oldest first) is the first
/// one the copy leaves out. The same text may repeat, so earlier kept copies of
/// it are skipped by order. A harness entry is the stored text, possibly
/// followed by appended blocks (attachments, mentions, comments).
pub(crate) fn first_removed_entry(
    entries: &[&str],
    kept: &[String],
    removed: &str,
) -> Option<usize> {
    let removed = removed.trim();
    if removed.is_empty() {
        return None;
    }
    let same = |entry: &str| {
        entry
            .trim()
            .strip_prefix(removed)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('\n'))
    };
    let earlier = kept.iter().filter(|text| same(text)).count();
    entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| same(entry))
        .nth(earlier)
        .map(|(index, _)| index)
}

/// The session's own launch with `args` in place of the program's: same
/// program and, for a named account, the same `env -u` wrapper.
pub(crate) fn with_args(launch: &AcpLaunchSpec, args: Vec<String>) -> Vec<String> {
    let program = crate::account_env::program_index(&launch.command, &launch.args);
    let mut all = launch.args[..program].to_vec();
    all.extend(args);
    all
}

/// The program's own args in a launch, without the `env -u` wrapper.
pub(crate) fn program_args(launch: &AcpLaunchSpec) -> &[String] {
    &launch.args[crate::account_env::program_index(&launch.command, &launch.args)..]
}

/// Run a harness command that has to run beside the live agent and return its
/// stdout. The child is killed on timeout or when the caller goes away. Errors
/// carry the exit status only: the output can quote chat text.
pub async fn run_side_command(
    command: &str,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
    timeout: Duration,
) -> Result<String, ForkError> {
    let child = tokio::process::Command::new(command)
        .args(args)
        .current_dir(cwd)
        .envs(env)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(timeout, child)
        .await
        .map_err(|_| ForkError::Failed(format!("{command}: no answer in {timeout:?}")))?
        .map_err(|e| ForkError::Failed(format!("{command}: {e}")))?;
    if !output.status.success() {
        return Err(ForkError::Failed(format!("{command}: {}", output.status)));
    }
    String::from_utf8(output.stdout)
        .map_err(|_| ForkError::Failed(format!("{command}: output is not UTF-8")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_side_command_keeps_the_account_wrapper() {
        let mut launch = AcpLaunchSpec {
            command: "/usr/bin/env".to_string(),
            args: ["-u", "TOKEN", "opencode", "acp"]
                .map(String::from)
                .to_vec(),
            cwd: "/w".into(),
            env: HashMap::new(),
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        };
        assert_eq!(program_args(&launch), ["acp"]);
        assert_eq!(
            with_args(&launch, vec!["api".to_string()]),
            ["-u", "TOKEN", "opencode", "api"]
        );
        launch.command = "opencode".to_string();
        launch.args = vec!["acp".to_string()];
        assert_eq!(with_args(&launch, vec!["api".to_string()]), ["api"]);
    }
}
