//! `VibeService` — owner of Vibe CRUD, per-Vibe memory locks, and guarded delete.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use thiserror::Error;
use tokio::sync::Mutex as AsyncMutex;
use vst_store::{StoreError, StoreHandle};
use vst_types::domain::{LifecycleState, SessionRecord, VibeRecord};
use vst_types::events::Broadcaster;
use vst_types::rest::vibes::{
    is_valid_vibe_icon, CreateVibeBody, MemoryEntry, PatchVibeBody, Vibe, VibeAboutResponse,
    VibeDeletePreview, VibeDeletePreviewFolder, VibeDeletePreviewMemory, VibeTopicResponse,
    VibeTopicSummary, DEFAULT_VIBE_ICON,
};
use vst_types::ServerEvent;

use crate::folder_guard::{
    create_unique_vibe_folder, inspect_vibe_folder, remove_vibe_folder_guarded, slugify_vibe_name,
};
use crate::memory::{
    add_memory_entry_sync, delete_memory_entry_sync, delete_topic_sync, get_about_sync,
    get_topic_sync, init_vibe_memory_dir, keep_external_sync, list_memory_sync, list_topics_sync,
    put_about_sync, put_topic_sync, replace_memory_entry_sync, revert_external_sync,
};

#[derive(Debug, Error)]
pub enum VibeError {
    #[error("vibe '{0}' not found")]
    NotFound(String),
    #[error("invalid vibe icon: {0}")]
    InvalidIcon(String),
    #[error("invalid topic name: {0}")]
    InvalidTopic(String),
    #[error("topic '{0}' not found")]
    TopicNotFound(String),
    #[error("invalid file key: {0}")]
    InvalidFileKey(String),
    #[error("memory entry '{0}' no longer exists")]
    MemoryEntryGone(String),
    #[error("memory cap reached ({0} lines)")]
    MemoryCapReached(usize),
    #[error("vibe folder collision: {0}")]
    FolderTaken(String),
    #[error("{0}")]
    Validation(String),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("internal error: {0}")]
    Internal(String),
}

#[derive(Clone)]
pub struct VibeService {
    store: StoreHandle,
    broadcaster: Broadcaster,
    vibes_root: PathBuf,
    data_vibes_root: PathBuf,
    memory_locks: Arc<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
}

impl VibeService {
    #[must_use]
    pub fn new(
        store: StoreHandle,
        broadcaster: Broadcaster,
        vibes_root: PathBuf,
        data_vibes_root: PathBuf,
    ) -> Self {
        Self {
            store,
            broadcaster,
            vibes_root,
            data_vibes_root,
            memory_locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    #[must_use]
    pub fn vibes_root(&self) -> &PathBuf {
        &self.vibes_root
    }

    #[must_use]
    pub fn data_vibes_root(&self) -> &PathBuf {
        &self.data_vibes_root
    }

    fn memory_lock(&self, vibe_id: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.memory_locks.lock().expect("memory_locks poisoned");
        map.entry(vibe_id.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    fn vibe_data_dir(&self, vibe_id: &str) -> PathBuf {
        self.data_vibes_root.join(vibe_id)
    }

    /// Assemble a wire [`Vibe`] from a [`VibeRecord`] + its permission choice.
    pub async fn assemble_vibe(&self, rec: &VibeRecord) -> Result<Vibe, VibeError> {
        let perm = self
            .store
            .get_worktree_permission_choice(&format!("vibe:{}", rec.id))
            .await?;
        let permission_choice = match perm {
            vst_types::PermissionChoice::Inherit => None,
            other => Some(other),
        };
        let active = active_chats(rec);
        let chat_count = active
            .iter()
            .filter(|c| c.r#type == vst_types::SessionType::Agent)
            .count();
        let needs_you = active
            .iter()
            .filter(|c| c.lifecycle.state == LifecycleState::WaitingForHuman)
            .count();
        let last_activity_at = rec
            .chats
            .iter()
            .filter_map(|c| c.last_activity_at.as_deref())
            .chain(rec.last_activity_at.as_deref())
            .max()
            .map(ToString::to_string);

        let vibe_dir = self.vibe_data_dir(&rec.id);
        let vibes_root = self.vibes_root.clone();
        let folder = PathBuf::from(&rec.folder);
        let (memory_count, folder_file_count, external_pending) =
            tokio::task::spawn_blocking(move || {
                let mem_raw =
                    std::fs::read_to_string(vibe_dir.join("MEMORY.md")).unwrap_or_default();
                let entries = crate::memory::parse_memory_entries(&mem_raw).len();
                let topics = list_topics_sync(&vibe_dir).map(|t| t.len()).unwrap_or(0);
                let folder_insp = inspect_vibe_folder(&vibes_root, &folder, 1000);
                let ext = crate::memory::has_any_external_pending(&vibe_dir);
                (entries + topics, folder_insp.file_count, ext)
            })
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))?;

        Ok(Vibe {
            id: rec.id.clone(),
            name: rec.name.clone(),
            icon: rec.icon.clone(),
            folder: rec.folder.clone(),
            default_cli: rec.default_cli,
            default_mode_id: rec.default_mode_id.clone(),
            default_model: rec.default_model.clone(),
            permission_choice,
            pinned_at: rec.pinned_at.clone(),
            created_at: rec.created_at.clone(),
            last_activity_at,
            chat_count,
            needs_you,
            memory_count,
            folder_file_count,
            external_pending,
        })
    }

    pub async fn list(&self) -> Result<Vec<Vibe>, VibeError> {
        let mut recs = self.store.get_all_vibes().await;
        recs.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
        let mut out = Vec::with_capacity(recs.len());
        for rec in &recs {
            out.push(self.assemble_vibe(rec).await?);
        }
        Ok(out)
    }

    pub async fn get(&self, id: &str) -> Result<Option<Vibe>, VibeError> {
        let Some(rec) = self.store.get_vibe(id).await else {
            return Ok(None);
        };
        Ok(Some(self.assemble_vibe(&rec).await?))
    }

    pub async fn create(&self, body: CreateVibeBody) -> Result<Vibe, VibeError> {
        let name = validate_vibe_name(&body.name)?;
        let icon = match body.icon {
            Some(ref k) => {
                if !is_valid_vibe_icon(k) {
                    return Err(VibeError::InvalidIcon(k.clone()));
                }
                k.clone()
            }
            None => DEFAULT_VIBE_ICON.to_string(),
        };

        let existing = self.store.get_all_vibes().await;
        let taken: HashSet<String> = existing.into_iter().map(|v| v.folder).collect();
        let slug = slugify_vibe_name(&name);
        let vibes_root = self.vibes_root.clone();
        let folder_path = tokio::task::spawn_blocking(move || {
            create_unique_vibe_folder(&vibes_root, &slug, &taken)
        })
        .await
        .map_err(|e| VibeError::Internal(e.to_string()))??;
        let folder = folder_path.to_string_lossy().to_string();

        let id = format!("v-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let vibe_dir = self.vibe_data_dir(&id);
        let vibe_dir_clone = vibe_dir.clone();
        if let Err(e) = tokio::task::spawn_blocking(move || init_vibe_memory_dir(&vibe_dir_clone))
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))?
        {
            let _ = remove_vibe_folder_guarded(&self.vibes_root, &folder_path);
            return Err(e);
        }

        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let record = VibeRecord {
            id: id.clone(),
            name,
            icon,
            folder,
            default_cli: body.default_cli,
            default_mode_id: body.default_mode_id,
            default_model: body.default_model,
            pinned_at: None,
            created_at: now,
            last_activity_at: None,
            chats: Vec::new(),
        };
        if let Err(e) = self.store.add_vibe(record.clone()).await {
            let _ = remove_vibe_folder_guarded(&self.vibes_root, &folder_path);
            let _ = std::fs::remove_dir_all(&vibe_dir);
            return Err(VibeError::Store(e));
        }

        let wire = self.assemble_vibe(&record).await?;
        self.broadcaster
            .send(ServerEvent::VibeUpserted { vibe: wire.clone() });
        Ok(wire)
    }

    pub async fn patch(&self, id: &str, body: PatchVibeBody) -> Result<Vibe, VibeError> {
        let name_opt = match body.name {
            Some(n) => Some(validate_vibe_name(&n)?),
            None => None,
        };
        let icon_opt = match body.icon {
            Some(k) => {
                if !is_valid_vibe_icon(&k) {
                    return Err(VibeError::InvalidIcon(k));
                }
                Some(k)
            }
            None => None,
        };

        let id_owned = id.to_string();
        let updated = self
            .store
            .mutate_vibe(&id_owned, move |rec| {
                if let Some(n) = name_opt {
                    rec.name = n;
                }
                if let Some(i) = icon_opt {
                    rec.icon = i;
                }
                if let Some(cli) = body.default_cli {
                    rec.default_cli = cli;
                }
                if let Some(mode_id) = body.default_mode_id {
                    rec.default_mode_id = mode_id;
                }
                if let Some(model) = body.default_model {
                    rec.default_model = model;
                }
                Ok(rec.clone())
            })
            .await
            .map_err(|e| match e {
                StoreError::NotFound(_) => VibeError::NotFound(id.to_string()),
                other => VibeError::Store(other),
            })?;

        let wire = self.assemble_vibe(&updated).await?;
        self.broadcaster
            .send(ServerEvent::VibeUpserted { vibe: wire.clone() });
        Ok(wire)
    }

    pub async fn pin(&self, id: &str, pinned: bool) -> Result<Option<String>, VibeError> {
        let current = self
            .store
            .get_vibe(id)
            .await
            .ok_or_else(|| VibeError::NotFound(id.to_string()))?;
        if current.pinned_at.is_some() == pinned {
            return Ok(current.pinned_at);
        }
        let pinned_at = if pinned {
            Some(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        } else {
            None
        };
        let pinned_at_clone = pinned_at.clone();
        let updated = self
            .store
            .mutate_vibe(id, move |rec| {
                rec.pinned_at = pinned_at_clone;
                Ok(rec.clone())
            })
            .await
            .map_err(|e| match e {
                StoreError::NotFound(_) => VibeError::NotFound(id.to_string()),
                other => VibeError::Store(other),
            })?;

        let wire = self.assemble_vibe(&updated).await?;
        self.broadcaster
            .send(ServerEvent::VibeUpserted { vibe: wire });
        Ok(updated.pinned_at)
    }

    pub async fn delete_preview(&self, id: &str) -> Result<VibeDeletePreview, VibeError> {
        let rec = self
            .store
            .get_vibe(id)
            .await
            .ok_or_else(|| VibeError::NotFound(id.to_string()))?;
        let active = active_chats(&rec);
        let chat_count = active
            .iter()
            .filter(|c| c.r#type == vst_types::SessionType::Agent)
            .count();
        let running_count = active
            .iter()
            .filter(|c| {
                matches!(
                    c.lifecycle.state,
                    LifecycleState::Working
                        | LifecycleState::Idle
                        | LifecycleState::WaitingForHuman
                )
            })
            .count();

        let vibe_dir = self.vibe_data_dir(id);
        let vibes_root = self.vibes_root.clone();
        let folder = PathBuf::from(&rec.folder);
        let folder_str = rec.folder.clone();
        let (entries, topics, folder_insp) = tokio::task::spawn_blocking(move || {
            let mem_raw = std::fs::read_to_string(vibe_dir.join("MEMORY.md")).unwrap_or_default();
            let entries = crate::memory::parse_memory_entries(&mem_raw).len();
            let topics = list_topics_sync(&vibe_dir).map(|t| t.len()).unwrap_or(0);
            let folder_insp = inspect_vibe_folder(&vibes_root, &folder, 1000);
            (entries, topics, folder_insp)
        })
        .await
        .map_err(|e| VibeError::Internal(e.to_string()))?;

        Ok(VibeDeletePreview {
            chat_count,
            running_count,
            memory: VibeDeletePreviewMemory { entries, topics },
            folder: VibeDeletePreviewFolder {
                path: folder_str,
                file_count: folder_insp.file_count,
                is_symlink: folder_insp.is_symlink,
            },
        })
    }

    /// Erase the Vibe record, its chats and its permission rows, returning what
    /// was removed. Stop those chats, then call [`Self::delete_files`].
    pub async fn delete_record(&self, id: &str) -> Result<VibeRecord, VibeError> {
        let rec = self.store.delete_vibe(id).await.map_err(|e| match e {
            StoreError::NotFound(_) => VibeError::NotFound(id.to_string()),
            other => VibeError::Store(other),
        })?;

        let chat_ids: Vec<String> = rec.chats.iter().map(|c| c.id.clone()).collect();
        // Clear permission row for `vibe:<id>` and its chat overrides.
        let base_id = format!("vibe:{id}");
        if let Err(e) = self
            .store
            .clear_worktree_permissions(&base_id, &chat_ids)
            .await
        {
            tracing::warn!("[vst] clear_worktree_permissions({base_id}) failed: {e}");
        }
        Ok(rec)
    }

    /// Remove a deleted Vibe's memory directory and its working folder (under
    /// the `~/vibes` direct-child non-symlink guard), then announce it.
    pub async fn delete_files(&self, rec: &VibeRecord) -> Result<(), VibeError> {
        let id = rec.id.as_str();
        let vibe_dir = self.vibe_data_dir(id);
        let vibes_root = self.vibes_root.clone();
        let folder = PathBuf::from(&rec.folder);
        tokio::task::spawn_blocking(move || {
            if vibe_dir.exists() {
                let _ = std::fs::remove_dir_all(&vibe_dir);
            }
            if let Err(msg) = remove_vibe_folder_guarded(&vibes_root, &folder) {
                tracing::warn!("[vst] Vibe folder delete guard: {msg}");
            }
        })
        .await
        .map_err(|e| VibeError::Internal(e.to_string()))?;

        self.memory_locks
            .lock()
            .expect("memory_locks poisoned")
            .remove(id);
        self.broadcaster.send(ServerEvent::VibeDeleted {
            vibe_id: id.to_string(),
        });

        Ok(())
    }

    // ── Memory operations (per-Vibe locked) ───────────────────────────────────

    async fn ensure_vibe(&self, id: &str) -> Result<(), VibeError> {
        if self.store.get_vibe(id).await.is_none() {
            return Err(VibeError::NotFound(id.to_string()));
        }
        Ok(())
    }

    async fn emit_upserted(&self, id: &str) {
        if let Ok(Some(vibe)) = self.get(id).await {
            self.broadcaster.send(ServerEvent::VibeUpserted { vibe });
        }
    }

    pub async fn get_about(&self, id: &str) -> Result<VibeAboutResponse, VibeError> {
        self.ensure_vibe(id).await?;
        let lock = self.memory_lock(id);
        let _guard = lock.lock().await;
        let vibe_id = id.to_string();
        let vibe_dir = self.vibe_data_dir(id);
        let broadcaster = self.broadcaster.clone();
        tokio::task::spawn_blocking(move || get_about_sync(&vibe_id, &vibe_dir, &broadcaster))
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))?
    }

    pub async fn put_about(&self, id: &str, text: String) -> Result<VibeAboutResponse, VibeError> {
        self.ensure_vibe(id).await?;
        let (res, flag_changed) = {
            let lock = self.memory_lock(id);
            let _guard = lock.lock().await;
            let vibe_id = id.to_string();
            let vibe_dir = self.vibe_data_dir(id);
            let broadcaster = self.broadcaster.clone();
            tokio::task::spawn_blocking(move || {
                let was_ext = crate::memory::has_any_external_pending(&vibe_dir);
                let out = put_about_sync(&vibe_id, &vibe_dir, &text, &broadcaster)?;
                let is_ext = crate::memory::has_any_external_pending(&vibe_dir);
                Ok::<_, VibeError>((out, was_ext != is_ext))
            })
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))??
        };
        if flag_changed {
            self.emit_upserted(id).await;
        }
        Ok(res)
    }

    pub async fn list_memory(&self, id: &str) -> Result<Vec<MemoryEntry>, VibeError> {
        self.ensure_vibe(id).await?;
        let lock = self.memory_lock(id);
        let _guard = lock.lock().await;
        let vibe_id = id.to_string();
        let vibe_dir = self.vibe_data_dir(id);
        let broadcaster = self.broadcaster.clone();
        tokio::task::spawn_blocking(move || list_memory_sync(&vibe_id, &vibe_dir, &broadcaster))
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))?
    }

    pub async fn add_memory(&self, id: &str, text: String) -> Result<MemoryEntry, VibeError> {
        self.ensure_vibe(id).await?;
        let entry = {
            let lock = self.memory_lock(id);
            let _guard = lock.lock().await;
            let vibe_id = id.to_string();
            let vibe_dir = self.vibe_data_dir(id);
            let broadcaster = self.broadcaster.clone();
            tokio::task::spawn_blocking(move || {
                add_memory_entry_sync(&vibe_id, &vibe_dir, &text, &broadcaster)
            })
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))??
        };
        self.emit_upserted(id).await;
        Ok(entry)
    }

    pub async fn replace_memory(
        &self,
        id: &str,
        entry_id: &str,
        text: String,
    ) -> Result<MemoryEntry, VibeError> {
        self.ensure_vibe(id).await?;
        let entry = {
            let lock = self.memory_lock(id);
            let _guard = lock.lock().await;
            let vibe_id = id.to_string();
            let vibe_dir = self.vibe_data_dir(id);
            let eid = entry_id.to_string();
            let broadcaster = self.broadcaster.clone();
            tokio::task::spawn_blocking(move || {
                replace_memory_entry_sync(&vibe_id, &vibe_dir, &eid, &text, &broadcaster)
            })
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))??
        };
        self.emit_upserted(id).await;
        Ok(entry)
    }

    pub async fn delete_memory(&self, id: &str, entry_id: &str) -> Result<(), VibeError> {
        self.ensure_vibe(id).await?;
        {
            let lock = self.memory_lock(id);
            let _guard = lock.lock().await;
            let vibe_id = id.to_string();
            let vibe_dir = self.vibe_data_dir(id);
            let eid = entry_id.to_string();
            let broadcaster = self.broadcaster.clone();
            tokio::task::spawn_blocking(move || {
                delete_memory_entry_sync(&vibe_id, &vibe_dir, &eid, &broadcaster)
            })
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))??
        }
        self.emit_upserted(id).await;
        Ok(())
    }

    pub async fn list_topics(&self, id: &str) -> Result<Vec<VibeTopicSummary>, VibeError> {
        self.ensure_vibe(id).await?;
        let lock = self.memory_lock(id);
        let _guard = lock.lock().await;
        let vibe_dir = self.vibe_data_dir(id);
        tokio::task::spawn_blocking(move || list_topics_sync(&vibe_dir))
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))?
    }

    pub async fn get_topic(&self, id: &str, name: &str) -> Result<VibeTopicResponse, VibeError> {
        self.ensure_vibe(id).await?;
        let lock = self.memory_lock(id);
        let _guard = lock.lock().await;
        let vibe_id = id.to_string();
        let vibe_dir = self.vibe_data_dir(id);
        let topic = name.to_string();
        let broadcaster = self.broadcaster.clone();
        tokio::task::spawn_blocking(move || {
            get_topic_sync(&vibe_id, &vibe_dir, &topic, &broadcaster)
        })
        .await
        .map_err(|e| VibeError::Internal(e.to_string()))?
    }

    pub async fn put_topic(
        &self,
        id: &str,
        name: &str,
        text: String,
    ) -> Result<VibeTopicResponse, VibeError> {
        self.ensure_vibe(id).await?;
        let res = {
            let lock = self.memory_lock(id);
            let _guard = lock.lock().await;
            let vibe_id = id.to_string();
            let vibe_dir = self.vibe_data_dir(id);
            let topic = name.to_string();
            let broadcaster = self.broadcaster.clone();
            tokio::task::spawn_blocking(move || {
                put_topic_sync(&vibe_id, &vibe_dir, &topic, &text, &broadcaster)
            })
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))??
        };
        self.emit_upserted(id).await;
        Ok(res)
    }

    pub async fn delete_topic(&self, id: &str, name: &str) -> Result<(), VibeError> {
        self.ensure_vibe(id).await?;
        {
            let lock = self.memory_lock(id);
            let _guard = lock.lock().await;
            let vibe_id = id.to_string();
            let vibe_dir = self.vibe_data_dir(id);
            let topic = name.to_string();
            let broadcaster = self.broadcaster.clone();
            tokio::task::spawn_blocking(move || {
                delete_topic_sync(&vibe_id, &vibe_dir, &topic, &broadcaster)
            })
            .await
            .map_err(|e| VibeError::Internal(e.to_string()))??
        }
        self.emit_upserted(id).await;
        Ok(())
    }

    pub async fn keep_external(&self, id: &str, file: &str) -> Result<(), VibeError> {
        self.ensure_vibe(id).await?;
        {
            let lock = self.memory_lock(id);
            let _guard = lock.lock().await;
            let vibe_dir = self.vibe_data_dir(id);
            let file_owned = file.to_string();
            tokio::task::spawn_blocking(move || keep_external_sync(&vibe_dir, &file_owned))
                .await
                .map_err(|e| VibeError::Internal(e.to_string()))??
        }
        self.emit_upserted(id).await;
        Ok(())
    }

    pub async fn revert_external(&self, id: &str, file: &str) -> Result<(), VibeError> {
        self.ensure_vibe(id).await?;
        {
            let lock = self.memory_lock(id);
            let _guard = lock.lock().await;
            let vibe_dir = self.vibe_data_dir(id);
            let file_owned = file.to_string();
            tokio::task::spawn_blocking(move || revert_external_sync(&vibe_dir, &file_owned))
                .await
                .map_err(|e| VibeError::Internal(e.to_string()))??
        }
        self.emit_upserted(id).await;
        Ok(())
    }
}

fn active_chats(rec: &VibeRecord) -> Vec<&SessionRecord> {
    rec.chats
        .iter()
        .filter(|c| c.superseded_by.is_none() && c.archived_at.is_none())
        .collect()
}

fn validate_vibe_name(raw: &str) -> Result<String, VibeError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 120 || trimmed.chars().any(char::is_control) {
        return Err(VibeError::Validation(
            "vibe name must be 1..=120 non-control characters".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use vst_types::domain::CliId;

    #[tokio::test]
    async fn concurrent_memory_writes_preserve_all_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let store = StoreHandle::open(&tmp.path().join("db.sqlite")).unwrap();
        let broadcaster = Broadcaster::new(32);
        let svc = VibeService::new(
            store,
            broadcaster,
            tmp.path().join("vibes"),
            tmp.path().join("data_vibes"),
        );

        let vibe = svc
            .create(CreateVibeBody {
                name: "Scout".to_string(),
                icon: None,
                default_cli: CliId::Claude,
                default_mode_id: None,
                default_model: None,
            })
            .await
            .unwrap();
        assert!(Path::new(&vibe.folder).exists());

        let mut handles = Vec::new();
        for i in 0..10 {
            let s = svc.clone();
            let vid = vibe.id.clone();
            handles.push(tokio::spawn(async move {
                s.add_memory(&vid, format!("concurrent entry {i}")).await
            }));
        }
        for h in handles {
            h.await.unwrap().unwrap();
        }
        let entries = svc.list_memory(&vibe.id).await.unwrap();
        assert_eq!(entries.len(), 10);

        let preview = svc.delete_preview(&vibe.id).await.unwrap();
        assert_eq!(preview.memory.entries, 10);
        assert!(!preview.folder.is_symlink);

        let rec = svc.delete_record(&vibe.id).await.unwrap();
        svc.delete_files(&rec).await.unwrap();
        assert!(!Path::new(&vibe.folder).exists());
        assert!(svc.get(&vibe.id).await.unwrap().is_none());
    }
}
