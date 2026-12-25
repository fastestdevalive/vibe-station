//! When a Rich Chat turn is snapshotted, and what the chat can be reverted to.
//!
//! Every turn (the user's or a subagent notice) is bracketed: a snapshot before
//! the agent gets the prompt, one after it ends, and in between the file effects
//! of its tool calls, which tell the agent's edits from everyone else's. The
//! snapshots themselves live behind [`TurnCheckpoints`]; with none installed
//! every hook here does nothing.
//!
//! [`SessionMeta::revert`](vst_types::SessionMeta) is cached in the session
//! state (`get_meta` is synchronous) and recomputed when the answer can change:
//! when the session is created, after a turn, after a history import, and when
//! a Revert is made, undone or expires.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use tokio_util::sync::CancellationToken;
use vst_store::checkpoints::RevertState;
use vst_store::StoreHandle;
use vst_types::artifacts::FileEffect;
use vst_types::{
    CheckpointOff, CheckpointScope, NormalizedEvent, RevertMeta, SessionHome, ToolDiff,
    TurnCheckpoints,
};

use super::{read_user_rows_from_data_dir, JsonAgentSession};

/// A Vibe folder's own notes: not the work of a turn.
const VIBE_EXCLUDES: [&str; 4] = ["/VIBE.md", "/MEMORY.md", "/memory/", "/.shadow/"];

impl JsonAgentSession {
    /// Attach the checkpoint service (first call wins).
    pub fn attach_turn_checkpoints(&self, port: Arc<dyn TurnCheckpoints>) {
        let _ = self.0.checkpoints.set(port);
    }

    pub(super) fn turn_checkpoints(&self) -> Option<&Arc<dyn TurnCheckpoints>> {
        self.0.checkpoints.get()
    }

    fn session_id(&self) -> String {
        self.0.session_id.clone()
    }

    fn checkpoint_scope(&self) -> CheckpointScope {
        let (repo_key, excludes) = match &self.0.state.lock().unwrap().home {
            SessionHome::Project(p) => (format!("project-{}", p.id), Vec::new()),
            SessionHome::Vibe(v) => (
                format!("vibe-{}", v.id),
                VIBE_EXCLUDES.map(String::from).to_vec(),
            ),
        };
        CheckpointScope {
            repo_key,
            root: self.0.scope_root.clone(),
            cwd: self.0.cwd.clone(),
            excludes,
        }
    }

    /// Snapshot before the prompt is sent. A Stop gives up on the snapshot.
    pub(super) async fn begin_checkpoint(&self, turn_id: &str, cancel: &CancellationToken) {
        let Some(port) = self.turn_checkpoints() else {
            return;
        };
        let begin = port.begin(
            self.checkpoint_scope(),
            self.session_id(),
            turn_id.to_string(),
        );
        tokio::select! {
            biased;
            _ = cancel.cancelled() => {}
            _ = begin => {}
        }
    }

    /// Snapshot after the turn, however it ended.
    pub(super) async fn finish_checkpoint(&self, turn_id: &str) {
        let Some(port) = self.turn_checkpoints() else {
            return;
        };
        port.finish(self.session_id(), turn_id.to_string()).await;
        self.refresh_revert_meta().await;
    }

    /// Note what one tool call of the running turn did to files.
    pub(super) fn record_checkpoint_effects(&self, effects: &[FileEffect], diffs: &[ToolDiff]) {
        let Some(port) = self.turn_checkpoints() else {
            return;
        };
        if effects.is_empty() && diffs.is_empty() {
            return;
        }
        let turn_id = {
            let s = self.0.state.lock().unwrap();
            s.active_turn.as_ref().map(|t| t.turn_id.clone())
        };
        if let Some(turn_id) = turn_id {
            port.record(&self.0.session_id, &turn_id, &self.0.cwd, effects, diffs);
        }
    }

    /// Recompute the cached `SessionMeta.revert`.
    pub async fn refresh_revert_meta(&self) {
        let Some(port) = self.turn_checkpoints() else {
            return;
        };
        let turns = port.turns(self.session_id()).await;
        let rows = self.with_store(|st| Some(st.read_user_rows()), None);
        let Some(rows) = rows else { return };
        let mut meta = revert_meta(&rows, &turns);
        meta.undo_revert_id = undo_revert_id(&self.0.store_handle, &self.0.session_id).await;
        self.0.state.lock().unwrap().revert = Some(meta);
    }

    /// Fill the meta of a just created session, without delaying its creation.
    pub(super) fn start_revert_meta(&self) {
        if self.turn_checkpoints().is_none() {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let this = self.clone();
        handle.spawn(async move {
            this.refresh_revert_meta().await;
            this.emit_meta();
        });
    }
}

/// `SessionMeta.revert` of a session that is not live.
pub(crate) async fn read_revert_meta(
    port: &dyn TurnCheckpoints,
    store: &StoreHandle,
    data_dir: &Path,
    session_id: &str,
) -> RevertMeta {
    let turns = port.turns(session_id.to_string()).await;
    let rows = read_user_rows_from_data_dir(data_dir, session_id);
    let mut meta = revert_meta(&rows, &turns);
    meta.undo_revert_id = undo_revert_id(store, session_id).await;
    meta
}

/// The Revert that can still be undone.
async fn undo_revert_id(store: &StoreHandle, session_id: &str) -> Option<String> {
    let latest = store.latest_revert(session_id).await.unwrap_or_else(|e| {
        tracing::warn!(session_id, error = %e, "revert record not read");
        None
    });
    latest
        .filter(|record| record.state == RevertState::Active)
        .map(|record| record.id)
}

/// Walk the user's messages newest first: the chat can be reverted back to the
/// oldest one of the unbroken run of turns that have a checkpoint.
fn revert_meta(
    newest_first: &[NormalizedEvent],
    turns: &[(String, Option<CheckpointOff>)],
) -> RevertMeta {
    let turns: HashMap<&str, Option<CheckpointOff>> =
        turns.iter().map(|(id, off)| (id.as_str(), *off)).collect();
    let mut meta = RevertMeta::default();
    for row in newest_first {
        // Neither is a turn of its own.
        if row.steered_into.is_some() || row.cancelled == Some(true) {
            continue;
        }
        match row.turn_id.as_deref().and_then(|id| turns.get(id)) {
            Some(None) => meta.from_seq = row.log_seq,
            Some(Some(off)) => {
                meta.off_reason = Some((*off).into());
                break;
            }
            None => {
                meta.off_reason = Some(vst_types::RevertOffReason::OlderChat);
                break;
            }
        }
    }
    meta
}
