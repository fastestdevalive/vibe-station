//! Single resolver for an agent session's harness (`cli`), model, and mode instructions.
//!
//! Every spawn, resume, `reset_session`, account switch, channel default, and
//! permission ask-support check goes through [`resolve_agent_setup`] rather than
//! reading `mode.cli` or `mode.model` directly.

use vst_types::rest::shared::Mode;
use vst_types::{CliId, SessionRecord};

use crate::paths::Paths;

/// Resolved harness, model, and instructions for an agent session.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentSetup {
    pub cli: CliId,
    /// `false` only when `session.cli`, the mode, and `live_cli` are all absent
    /// and resolution fell back to `CliId::Claude`.
    pub harness_known: bool,
    /// `session.model_override` → `mode.model` (only when `mode.cli == cli`) → `None`.
    pub model: Option<String>,
    /// Mode instructions (`mode.context` when non-empty), even if `mode.cli != cli`.
    pub instructions: Option<String>,
    /// `Some(mode)` when `session.mode_id` matches a mode in `modes`; `None` when unset or deleted.
    pub mode: Option<Mode>,
}

/// Resolve an agent session's setup from its stored fields, the current modes
/// list, and an optional live runtime's CLI. Pure and synchronous.
pub fn resolve_agent_setup(
    session: &SessionRecord,
    modes: &[Mode],
    live_cli: Option<CliId>,
) -> AgentSetup {
    let mode = session
        .mode_id
        .as_deref()
        .and_then(|id| modes.iter().find(|m| m.id == id))
        .cloned();

    let (cli, harness_known) = if let Some(cli) = session.cli {
        (cli, true)
    } else if let Some(ref m) = mode {
        (m.cli, true)
    } else if let Some(live) = live_cli {
        (live, true)
    } else {
        (CliId::Claude, false)
    };

    let model = session.model_override.clone().or_else(|| {
        mode.as_ref()
            .filter(|m| m.cli == cli)
            .and_then(|m| m.model.clone())
    });

    let instructions = mode
        .as_ref()
        .filter(|m| !m.context.is_empty())
        .map(|m| m.context.clone());

    AgentSetup {
        cli,
        harness_known,
        model,
        instructions,
        mode,
    }
}

/// Error returned by [`resolve_create_setup`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CreateSetupError {
    ModeNotFound(String),
    CliMismatch { mode_cli: CliId, body_cli: CliId },
    MissingModeOrCli,
}

/// Resolved setup for creating a new agent session or worktree main agent.
#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedCreateSetup {
    pub cli: CliId,
    /// Effective model for the first launch (`model_override` → `mode.model` → `None`).
    pub model: Option<String>,
    /// Explicit model override to persist on `SessionRecord.model_override`.
    pub model_override: Option<String>,
    pub mode_id: Option<String>,
    pub mode_icon: Option<String>,
    pub instructions: Option<String>,
}

/// A mode taken from a parent agent or a Vibe's defaults is only a preference:
/// drop it (keeping the CLI) when it was deleted or now uses another CLI. A
/// mode the caller sent goes straight to [`resolve_create_setup`], which is strict.
pub fn usable_default_mode(
    modes: &[Mode],
    mode_id: Option<String>,
    cli: Option<CliId>,
) -> Option<String> {
    match cli {
        Some(cli) => mode_id.filter(|id| modes.iter().any(|m| m.id == *id && m.cli == cli)),
        None => mode_id,
    }
}

/// Resolve create-time agent setup from `modeId` (canonical id or name) and/or `cli` + `model`.
pub fn resolve_create_setup(
    modes: &[Mode],
    mode_id_or_name: Option<&str>,
    cli: Option<CliId>,
    model: Option<String>,
) -> Result<ResolvedCreateSetup, CreateSetupError> {
    let mode_ref = mode_id_or_name.map(str::trim).filter(|s| !s.is_empty());
    if let Some(raw) = mode_ref {
        let mode = modes
            .iter()
            .find(|m| m.id == raw)
            .or_else(|| modes.iter().find(|m| m.name == raw))
            .ok_or_else(|| CreateSetupError::ModeNotFound(raw.to_string()))?;
        if let Some(body_cli) = cli {
            if body_cli != mode.cli {
                return Err(CreateSetupError::CliMismatch {
                    mode_cli: mode.cli,
                    body_cli,
                });
            }
        }
        let effective_model = model.clone().or_else(|| mode.model.clone());
        return Ok(ResolvedCreateSetup {
            cli: mode.cli,
            model: effective_model,
            model_override: model,
            mode_id: Some(mode.id.clone()),
            mode_icon: mode.icon.clone(),
            instructions: (!mode.context.is_empty()).then(|| mode.context.clone()),
        });
    }

    let Some(cli) = cli else {
        return Err(CreateSetupError::MissingModeOrCli);
    };
    Ok(ResolvedCreateSetup {
        cli,
        model: model.clone(),
        model_override: model,
        mode_id: None,
        mode_icon: None,
        instructions: None,
    })
}

/// Load all modes from `~/.vibe-station/modes.json`. A missing file is an
/// empty list; any other read or parse error is returned, never hidden.
pub async fn load_modes() -> Result<Vec<Mode>, String> {
    let modes_path = Paths::default().vst_home().join("modes.json");
    match tokio::fs::read_to_string(&modes_path).await {
        Ok(text) => serde_json::from_str::<Vec<Mode>>(&text)
            .map_err(|e| format!("{}: {e}", modes_path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(format!("{}: {e}", modes_path.display())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vst_types::{Channel, LifecycleState, SessionLifecycle, SessionRecord, SessionType};

    fn base_session() -> SessionRecord {
        SessionRecord {
            id: "s-1".to_string(),
            worktree_id: Some("w-1".to_string()),
            home: vst_types::HomeId::Project("p-1".to_string()),
            is_main: true,
            sort_order: 1.0,
            r#type: SessionType::Agent,
            mode_id: Some("m-1".to_string()),
            mode_icon: None,
            account_id: None,
            name: None,
            name_source: None,
            tmux_name: "vst-s-1".to_string(),
            use_tmux: false,
            channel: Some(Channel::Json),
            lifecycle: SessionLifecycle {
                state: LifecycleState::Idle,
                reason: None,
                last_transition_at: "2026-01-01T00:00:00Z".to_string(),
            },
            transcript_ref: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: None,
            pinned_at: None,
            initial_prompt: None,
            draft_prompt: None,
            draft_config: None,
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            parent_session_id: None,
            superseded_by: None,
            pr: None,
            last_activity_at: Some("2026-01-01T00:00:00Z".to_string()),
            last_line: None,
            last_tool: None,
            dir: String::new(),
            cli: None,
            last_turn_ended_at: None,
            last_viewed_at: None,
        }
    }

    fn mode(id: &str, cli: CliId, model: Option<&str>, context: &str) -> Mode {
        Mode {
            id: id.to_string(),
            name: format!("Mode {id}"),
            cli,
            context: context.to_string(),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            model: model.map(str::to_string),
            icon: None,
        }
    }

    #[test]
    fn resolve_agent_setup_cases() {
        struct Case {
            name: &'static str,
            mode_id: Option<&'static str>,
            session_cli: Option<CliId>,
            model_override: Option<&'static str>,
            modes: Vec<Mode>,
            live_cli: Option<CliId>,
            want_cli: CliId,
            want_known: bool,
            want_model: Option<&'static str>,
            want_instr: Option<&'static str>,
            want_mode: bool,
        }

        let cases = [
            Case {
                name: "mode present",
                mode_id: Some("m-1"),
                session_cli: None,
                model_override: None,
                modes: vec![mode("m-1", CliId::Codex, Some("o3"), "be concise")],
                live_cli: None,
                want_cli: CliId::Codex,
                want_known: true,
                want_model: Some("o3"),
                want_instr: Some("be concise"),
                want_mode: true,
            },
            Case {
                name: "model override takes precedence",
                mode_id: Some("m-1"),
                session_cli: Some(CliId::Codex),
                model_override: Some("gpt-5"),
                modes: vec![mode("m-1", CliId::Codex, Some("o3"), "be concise")],
                live_cli: None,
                want_cli: CliId::Codex,
                want_known: true,
                want_model: Some("gpt-5"),
                want_instr: Some("be concise"),
                want_mode: true,
            },
            Case {
                name: "mode deleted with session cli",
                mode_id: Some("m-1"),
                session_cli: Some(CliId::Opencode),
                model_override: Some("sonnet"),
                modes: vec![],
                live_cli: None,
                want_cli: CliId::Opencode,
                want_known: true,
                want_model: Some("sonnet"),
                want_instr: None,
                want_mode: false,
            },
            Case {
                name: "mode deleted without session cli uses live cli",
                mode_id: Some("m-1"),
                session_cli: None,
                model_override: None,
                modes: vec![],
                live_cli: Some(CliId::Cursor),
                want_cli: CliId::Cursor,
                want_known: true,
                want_model: None,
                want_instr: None,
                want_mode: false,
            },
            Case {
                name: "mode deleted without session or live cli is unknown",
                mode_id: Some("m-1"),
                session_cli: None,
                model_override: None,
                modes: vec![],
                live_cli: None,
                want_cli: CliId::Claude,
                want_known: false,
                want_model: None,
                want_instr: None,
                want_mode: false,
            },
            Case {
                name: "mode edited to other harness ignores mode model",
                mode_id: Some("m-1"),
                session_cli: Some(CliId::Claude),
                model_override: None,
                modes: vec![mode("m-1", CliId::Codex, Some("o3"), "stay sharp")],
                live_cli: None,
                want_cli: CliId::Claude,
                want_known: true,
                want_model: None,
                want_instr: Some("stay sharp"),
                want_mode: true,
            },
            Case {
                name: "modeless session",
                mode_id: None,
                session_cli: Some(CliId::Agy),
                model_override: Some("gemini-pro"),
                modes: vec![],
                live_cli: None,
                want_cli: CliId::Agy,
                want_known: true,
                want_model: Some("gemini-pro"),
                want_instr: None,
                want_mode: false,
            },
        ];

        for c in cases {
            let mut s = base_session();
            s.mode_id = c.mode_id.map(str::to_string);
            s.cli = c.session_cli;
            s.model_override = c.model_override.map(str::to_string);
            let setup = resolve_agent_setup(&s, &c.modes, c.live_cli);
            assert_eq!(setup.cli, c.want_cli, "{}", c.name);
            assert_eq!(setup.harness_known, c.want_known, "{}", c.name);
            assert_eq!(setup.model.as_deref(), c.want_model, "{}", c.name);
            assert_eq!(setup.instructions.as_deref(), c.want_instr, "{}", c.name);
            assert_eq!(setup.mode.is_some(), c.want_mode, "{}", c.name);
        }
    }
}
