//! `vst agent mode <id> <mode|none>`

use vst_types::rest::sessions::{PatchSessionModeBody, PatchSessionModeResult};

use crate::client::{daemon_patch, DaemonResult};
use crate::output::success;
use crate::preflight::preflight;

#[derive(Clone, Debug, PartialEq)]
pub struct AgentModeOptions {
    pub session_id: String,
    pub mode_id: Option<String>,
}

pub fn parse_agent_mode_options(args: &[String]) -> Result<AgentModeOptions, String> {
    if args.len() != 2 {
        return Err("Usage: vst agent mode <session-id> <mode|none>".to_string());
    }
    let session_id = args[0].trim().to_string();
    let raw_mode = args[1].trim();
    if session_id.is_empty() || raw_mode.is_empty() {
        return Err("Usage: vst agent mode <session-id> <mode|none>".to_string());
    }
    let mode_id = if raw_mode == "none" {
        None
    } else {
        Some(raw_mode.to_string())
    };
    Ok(AgentModeOptions {
        session_id,
        mode_id,
    })
}

pub async fn run_agent_mode(opts: AgentModeOptions) -> Result<(), (String, i32)> {
    preflight().await;
    let body = PatchSessionModeBody {
        mode_id: opts.mode_id.clone(),
    };
    let path = format!("/sessions/{}/mode", opts.session_id);
    let result = daemon_patch::<PatchSessionModeResult, _>(&path, Some(&body))
        .await
        .map_err(|e| (e.to_string(), 1))?;

    match result {
        DaemonResult::Ok { data, .. } => {
            let label = opts.mode_id.as_deref().unwrap_or("none");
            if data.applies_on_next_spawn {
                success(&format!(
                    "Updated mode for {} to '{}' (applies on next spawn)",
                    opts.session_id, label
                ));
            } else {
                success(&format!(
                    "Updated mode for {} to '{}'",
                    opts.session_id, label
                ));
            }
            Ok(())
        }
        DaemonResult::Err { status, error, .. } => {
            let code = match status {
                404 => 2,
                409 => 3,
                401 => 5,
                _ => 1,
            };
            Err((error, code))
        }
    }
}
