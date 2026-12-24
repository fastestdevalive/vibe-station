//! Thin REST handlers for Vibes (`/vibes`) and Vibe memory (`/vibes/:id/memory`).
//! Business rules, locks, redaction, and folder guards live in `vst-vibes`.

use std::sync::Arc;

use axum::http::StatusCode;
use axum::Json;
use serde_json::{json, Value};
use vst_agents::agent_setup::load_modes;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_agents::paths::Paths;
use vst_proc::tmux::Tmux;
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::events::Broadcaster;
use vst_types::rest::sessions::PinResult;
use vst_types::rest::vibes::{
    CreateVibeBody, MemoryEntry, PatchVibeBody, Vibe, VibeAboutResponse, VibeDeletePreview,
    VibeTopicResponse, VibeTopicSummary,
};
use vst_types::ServerEvent;
use vst_vibes::{VibeError, VibeService};

use crate::cleanup::{purge_after_delete, DeleteTarget};
use crate::session_teardown::{detached, purge_removed_rows, teardown_session, LiveSessions};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VibeRouteError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl VibeRouteError {
    #[must_use]
    pub fn bad_request(code: &str, message: impl Into<String>) -> Self {
        Self {
            status: 400,
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn into_http_pair(self) -> (StatusCode, Json<Value>) {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (
            status,
            Json(json!({ "error": self.code, "message": self.message })),
        )
    }
}

impl From<VibeError> for VibeRouteError {
    fn from(err: VibeError) -> Self {
        match err {
            VibeError::NotFound(m) => Self {
                status: 404,
                code: "not_found".to_string(),
                message: m,
            },
            VibeError::InvalidIcon(m) => Self {
                status: 400,
                code: "icon_unknown".to_string(),
                message: m,
            },
            VibeError::InvalidTopic(m)
            | VibeError::InvalidFileKey(m)
            | VibeError::Validation(m) => Self {
                status: 400,
                code: "bad_request".to_string(),
                message: m,
            },
            VibeError::TopicNotFound(m) => Self {
                status: 404,
                code: "topic_not_found".to_string(),
                message: format!("Topic '{m}' not found"),
            },
            VibeError::MemoryEntryGone(m) => Self {
                status: 409,
                code: "memory_entry_gone".to_string(),
                message: format!("Memory entry '{m}' no longer exists"),
            },
            VibeError::MemoryCapReached(cap) => Self {
                status: 409,
                code: "memory_cap_reached".to_string(),
                message: format!("MEMORY.md is at the {cap}-line limit"),
            },
            VibeError::FolderTaken(m) => Self {
                status: 409,
                code: "vibe_folder_taken".to_string(),
                message: m,
            },
            VibeError::Store(e) => Self {
                status: 500,
                code: "internal".to_string(),
                message: e.to_string(),
            },
            VibeError::Io(e) => Self {
                status: 500,
                code: "internal".to_string(),
                message: e.to_string(),
            },
            VibeError::Internal(m) => Self {
                status: 500,
                code: "internal".to_string(),
                message: m,
            },
        }
    }
}

#[derive(Clone)]
pub struct VibeRoutes {
    pub service: VibeService,
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    pub json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    /// Shared with `SessionRoutes`.
    pub live: LiveSessions,
    pub tmux: Tmux,
    pub paths: Paths,
    pub artifacts: Option<vst_artifacts::ArtifactsHandle>,
    /// `None` in tests that never schedule into a Terminal agent.
    pub terminal_delivery: Option<vst_review::TerminalDeliveryHandle>,
}

impl VibeRoutes {
    pub async fn list(&self) -> Result<Vec<Vibe>, VibeRouteError> {
        Ok(self.service.list().await?)
    }

    pub async fn get(&self, id: &str) -> Result<Vibe, VibeRouteError> {
        self.service
            .get(id)
            .await?
            .ok_or_else(|| VibeRouteError::from(VibeError::NotFound(id.to_string())))
    }

    pub async fn create(&self, body: CreateVibeBody) -> Result<Vibe, VibeRouteError> {
        if let Some(ref mode_id) = body.default_mode_id {
            let modes = load_modes()
                .await
                .map_err(|e| VibeRouteError::from(VibeError::Internal(e)))?;
            let mode = modes.iter().find(|m| m.id == *mode_id).ok_or_else(|| {
                VibeRouteError::bad_request("mode_not_found", format!("Mode '{mode_id}' not found"))
            })?;
            if mode.cli != body.default_cli {
                return Err(VibeRouteError::bad_request(
                    "mode_cli_mismatch",
                    format!(
                        "Mode '{}' uses '{}' which does not match defaultCli '{}'",
                        mode.id,
                        mode.cli.as_str(),
                        body.default_cli.as_str()
                    ),
                ));
            }
        }
        Ok(self.service.create(body).await?)
    }

    pub async fn patch(&self, id: &str, mut body: PatchVibeBody) -> Result<Vibe, VibeRouteError> {
        let existing = self
            .store
            .get_vibe(id)
            .await
            .ok_or_else(|| VibeRouteError::from(VibeError::NotFound(id.to_string())))?;
        let target_cli = body.default_cli.unwrap_or(existing.default_cli);

        let needs_mode_check = body.default_mode_id.is_some()
            || (body.default_cli.is_some() && existing.default_mode_id.is_some());

        if needs_mode_check {
            let modes = load_modes()
                .await
                .map_err(|e| VibeRouteError::from(VibeError::Internal(e)))?;

            match &body.default_mode_id {
                Some(Some(mode_id)) => {
                    let mode = modes.iter().find(|m| m.id == *mode_id).ok_or_else(|| {
                        VibeRouteError::bad_request(
                            "mode_not_found",
                            format!("Mode '{mode_id}' not found"),
                        )
                    })?;
                    if mode.cli != target_cli {
                        return Err(VibeRouteError::bad_request(
                            "mode_cli_mismatch",
                            format!(
                                "Mode '{}' uses '{}' which does not match defaultCli '{}'",
                                mode.id,
                                mode.cli.as_str(),
                                target_cli.as_str()
                            ),
                        ));
                    }
                }
                Some(None) => {}
                None => {
                    // `defaultCli` changed without an explicit `defaultModeId`:
                    // clear `defaultModeId` if the current mode is on another harness.
                    if let Some(ref cur_mode_id) = existing.default_mode_id {
                        let same_harness = modes
                            .iter()
                            .find(|m| m.id == *cur_mode_id)
                            .is_some_and(|m| m.cli == target_cli);
                        if !same_harness {
                            body.default_mode_id = Some(None);
                        }
                    }
                }
            }
        }

        Ok(self.service.patch(id, body).await?)
    }

    pub async fn pin(&self, id: &str, pinned: bool) -> Result<PinResult, VibeRouteError> {
        let was_pinned = self.store.get_vibe(id).await.map(|v| v.pinned_at.is_some());
        let pinned_at = self.service.pin(id, pinned).await?;
        if was_pinned != Some(pinned) {
            let pin_key = format!("vibe:{id}");
            if pinned {
                crate::ordered_lists::pin_to_top(&self.store, &self.broadcaster, &pin_key).await;
            } else {
                crate::ordered_lists::unpin_remove(&self.store, &self.broadcaster, &pin_key).await;
            }
        }
        Ok(PinResult {
            ok: true,
            pinned_at,
        })
    }

    pub async fn delete_preview(&self, id: &str) -> Result<VibeDeletePreview, VibeRouteError> {
        Ok(self.service.delete_preview(id).await?)
    }

    pub async fn delete(&self, id: &str) -> Result<(), VibeRouteError> {
        let (routes, id) = (self.clone(), id.to_string());
        detached(async move { routes.delete_inner(&id).await }, |e| {
            VibeRouteError::from(VibeError::Internal(e))
        })
        .await
    }

    async fn delete_inner(&self, id: &str) -> Result<(), VibeRouteError> {
        // Rows first: what is torn down is exactly what was removed, and nothing
        // can add a chat afterwards.
        let rec = self.service.delete_record(id).await?;
        for chat in &rec.chats {
            teardown_session(
                chat,
                &self.json_registry,
                &self.live,
                &self.tmux,
                self.terminal_delivery.as_ref(),
            )
            .await;
        }
        self.service.delete_files(&rec).await?;
        let vibe_sessions_dir = self.paths.vibe_sessions_dir(id);
        let _ = tokio::task::spawn_blocking(move || {
            if vibe_sessions_dir.exists() {
                let _ = std::fs::remove_dir_all(&vibe_sessions_dir);
            }
        })
        .await;
        for chat in &rec.chats {
            let _ = self.store.clear_session_permissions(&chat.id).await;
        }
        purge_removed_rows(
            &self.store,
            &self.json_registry,
            self.artifacts.as_ref(),
            &[ScopeKey::vibe(id)],
        )
        .await;
        purge_after_delete(
            &self.store,
            &self.broadcaster,
            DeleteTarget::Vibe {
                vibe_id: id,
                chat_ids: &rec.chats.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
            },
        )
        .await;
        for chat in &rec.chats {
            self.broadcaster.send(ServerEvent::SessionDeleted {
                session_id: chat.id.clone(),
            });
        }
        Ok(())
    }

    pub async fn get_about(&self, id: &str) -> Result<VibeAboutResponse, VibeRouteError> {
        Ok(self.service.get_about(id).await?)
    }

    pub async fn put_about(
        &self,
        id: &str,
        text: String,
    ) -> Result<VibeAboutResponse, VibeRouteError> {
        Ok(self.service.put_about(id, text).await?)
    }

    pub async fn list_memory(&self, id: &str) -> Result<Vec<MemoryEntry>, VibeRouteError> {
        Ok(self.service.list_memory(id).await?)
    }

    pub async fn add_memory(&self, id: &str, text: String) -> Result<MemoryEntry, VibeRouteError> {
        Ok(self.service.add_memory(id, text).await?)
    }

    pub async fn replace_memory(
        &self,
        id: &str,
        entry_id: &str,
        text: String,
    ) -> Result<MemoryEntry, VibeRouteError> {
        Ok(self.service.replace_memory(id, entry_id, text).await?)
    }

    pub async fn delete_memory(&self, id: &str, entry_id: &str) -> Result<(), VibeRouteError> {
        Ok(self.service.delete_memory(id, entry_id).await?)
    }

    pub async fn list_topics(&self, id: &str) -> Result<Vec<VibeTopicSummary>, VibeRouteError> {
        Ok(self.service.list_topics(id).await?)
    }

    pub async fn get_topic(
        &self,
        id: &str,
        name: &str,
    ) -> Result<VibeTopicResponse, VibeRouteError> {
        Ok(self.service.get_topic(id, name).await?)
    }

    pub async fn put_topic(
        &self,
        id: &str,
        name: &str,
        text: String,
    ) -> Result<VibeTopicResponse, VibeRouteError> {
        Ok(self.service.put_topic(id, name, text).await?)
    }

    pub async fn delete_topic(&self, id: &str, name: &str) -> Result<(), VibeRouteError> {
        Ok(self.service.delete_topic(id, name).await?)
    }

    pub async fn keep_external(&self, id: &str, file: &str) -> Result<(), VibeRouteError> {
        Ok(self.service.keep_external(id, file).await?)
    }

    pub async fn revert_external(&self, id: &str, file: &str) -> Result<(), VibeRouteError> {
        Ok(self.service.revert_external(id, file).await?)
    }
}
