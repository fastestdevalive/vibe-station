//! Vibe-home session operations (Phase 6) — extracted from `sessions.rs` so
//! `sessions.rs` stays thin and Vibe chat lifecycle is self-contained.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use vst_agents::agent_setup::{resolve_create_setup, CreateSetupError, ResolvedCreateSetup};
use vst_agents::context::ensure_home_folder;
use vst_agents::json_agent_chat::{start_json_create_turn, StartJsonCreateTurnOpts};
use vst_agents::prompt_builder::{build_vibe_prompt, BuildVibePromptInput};
use vst_agents::registry::resolve_plugin;
use vst_git::session_id::generate_session_id;
use vst_lifecycle::channel::session_channel;
use vst_proc::pty::{spawn_child, SpawnChildOptions};
use vst_proc::tmux::NewSessionOptions;
use vst_store::StoreError;
use vst_types::domain::{
    Channel, HomeId, LifecycleState, SessionHome, SessionLifecycle, SessionRecord, SessionType,
    TranscriptKind, TranscriptRef, VibeRecord,
};
use vst_types::rest::sessions::{
    CreateSessionBody, PatchSessionModeBody, PatchSessionModeResult, PinResult, SessionOrDraft,
};
use vst_types::ServerEvent;

use crate::modes::{load_modes, mode_not_found_message};
use crate::reset_carry::Launch;
use crate::session_teardown::begin_spawn;
use crate::sessions::{
    derive_name, ms_now, now_iso, serialize_session, session_type_str, spawn_session_for_home,
    CreateError, MutateError, PatchSessionModeError, SessionRoutes,
};
use crate::terminal_reaper::lock_if_guarded;

pub(crate) fn data_vibes_root() -> PathBuf {
    vst_agents::paths::Paths::default().vst_home().join("vibes")
}

pub(crate) fn transcript_ref_for_vibe(
    vibe_id: &str,
    session_id: &str,
    is_json: bool,
) -> Option<TranscriptRef> {
    if is_json {
        Some(TranscriptRef {
            kind: TranscriptKind::VstJson,
            path: Some(
                vst_agents::paths::Paths::default()
                    .vibe_session_data_dir(vibe_id, session_id)
                    .join("transcript.jsonl")
                    .display()
                    .to_string(),
            ),
        })
    } else {
        None
    }
}

fn resolve_vibe_superseded_head(vibe: &VibeRecord, start_id: &str) -> Option<String> {
    let mut cur = start_id.to_string();
    for _ in 0..64 {
        let s = vibe.chats.iter().find(|s| s.id == cur)?;
        match &s.superseded_by {
            Some(next) if !next.is_empty() && next != &cur => cur = next.clone(),
            _ => return Some(cur),
        }
    }
    Some(cur)
}

impl SessionRoutes {
    /// Create a Vibe chat (agent or terminal) under `vibe_id`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn create_vibe_session(
        &self,
        data: &CreateSessionBody,
        r#type: SessionType,
        mode_id: Option<String>,
        create_setup: Option<&ResolvedCreateSetup>,
        prompt: Option<String>,
        use_tmux: bool,
        channel: Channel,
        is_json: bool,
        caller_session_id: Option<&str>,
    ) -> Result<SessionOrDraft, CreateError> {
        if data.project_id.is_some() || data.worktree_id.is_some() {
            return Err(CreateError::Validation("home_conflict".to_string()));
        }
        let vibe_id = data.vibe_id.clone().ok_or_else(|| {
            CreateError::Validation("vibeId is required for Vibe sessions".to_string())
        })?;
        let vibe = self
            .store
            .get_vibe(&vibe_id)
            .await
            .ok_or_else(|| CreateError::NotFound(format!("Vibe '{vibe_id}' not found")))?;

        if data.dir.as_deref().is_some_and(|d| !d.is_empty()) {
            return Err(CreateError::Validation(
                "dir is not supported for Vibe sessions".to_string(),
            ));
        }

        let guarded = r#type == SessionType::Terminal && data.only_if_none == Some(true);
        let _create_guard = lock_if_guarded(guarded).await;
        if guarded {
            if let Some(existing) = vibe.chats.iter().find(|s| {
                s.r#type == SessionType::Terminal
                    && s.archived_at.is_none()
                    && s.superseded_by.is_none()
                    && s.lifecycle.state != LifecycleState::Exited
                    && s.lifecycle.state != LifecycleState::Done
            }) {
                return Ok(SessionOrDraft::Session(serialize_session(
                    None, &vibe.id, existing,
                )));
            }
        }

        let (stored_permission_choice, permission_clamped) = if r#type == SessionType::Agent {
            if let Some(s) = create_setup {
                let base_id = HomeId::Vibe(vibe.id.clone()).permission_base_id(None);
                crate::permission_routes::validate_new_launch_permissions(
                    &self.store,
                    caller_session_id,
                    data.permission_choice.unwrap_or_default(),
                    base_id.as_deref(),
                    resolve_plugin(s.cli).as_ref(),
                    channel,
                )
                .await
                .map_err(|e| match e {
                    crate::permission_routes::PermissionRouteError::AskUnsupported(m) => {
                        CreateError::AskUnsupported(m)
                    }
                    other => CreateError::Internal(format!("{other:?}")),
                })?
            } else {
                (vst_types::PermissionChoice::Inherit, false)
            }
        } else {
            (vst_types::PermissionChoice::Inherit, false)
        };

        let session_id = generate_session_id(&vibe.id, r#type);
        let tmux_name = if use_tmux {
            vst_git::session_id::tmux_name_for_session(&session_id)
        } else {
            format!("__direct__-{session_id}")
        };
        let prefix = if r#type == SessionType::Terminal {
            "Terminal "
        } else {
            "Chat "
        };
        let next_seq = vibe
            .chats
            .iter()
            .filter(|c| c.r#type == r#type)
            .filter_map(|c| c.name.as_deref()?.strip_prefix(prefix)?.parse::<i64>().ok())
            .max()
            .unwrap_or(0)
            + 1;
        let (session_name, name_source) = derive_name(
            &data.name,
            r#type,
            &prompt,
            crate::sessions::NameFallback::VibeChat(next_seq),
        );
        let account_id = self.new_session_account(
            r#type,
            create_setup.map(|s| s.cli),
            data.account_id.as_deref(),
            None,
        )?;

        let home = HomeId::Vibe(vibe.id.clone());
        let mut record = SessionRecord {
            id: session_id.clone(),
            worktree_id: None,
            home: home.clone(),
            is_main: false,
            sort_order: ms_now() as f64,
            r#type,
            mode_id: if r#type == SessionType::Agent {
                mode_id.clone()
            } else {
                None
            },
            mode_icon: if r#type == SessionType::Agent {
                create_setup.and_then(|s| s.mode_icon.clone())
            } else {
                None
            },
            account_id,
            name: Some(session_name),
            name_source,
            tmux_name,
            use_tmux,
            channel: Some(channel),
            lifecycle: SessionLifecycle {
                state: LifecycleState::NotStarted,
                reason: None,
                last_transition_at: now_iso(),
            },
            draft_prompt: None,
            draft_config: None,
            initial_prompt: if r#type == SessionType::Agent {
                prompt.clone()
            } else {
                None
            },
            parent_session_id: data.source_agent_id.clone(),
            transcript_ref: transcript_ref_for_vibe(&vibe.id, &session_id, is_json),
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: if r#type == SessionType::Agent {
                create_setup.and_then(|s| s.model_override.clone())
            } else {
                None
            },
            pinned_at: None,
            superseded_by: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: String::new(),
            cli: if r#type == SessionType::Agent {
                create_setup.map(|s| s.cli)
            } else {
                None
            },
            last_turn_ended_at: None,
            last_viewed_at: None,
        };

        if r#type == SessionType::Terminal {
            self.spawn_vibe_terminal(&vibe, &record, use_tmux)
                .await
                .map_err(|e| CreateError::Internal(format!("Failed to spawn terminal: {e}")))?;
            record.lifecycle = SessionLifecycle {
                state: LifecycleState::Working,
                reason: None,
                last_transition_at: now_iso(),
            };
        }

        let rec = record.clone();
        self.store
            .mutate_vibe(&vibe.id, move |v| {
                v.chats.push(rec);
                Ok(v.clone())
            })
            .await
            .inspect_err(|_| self.live.stop_processes(&record, &self.tmux))
            .map_err(|e| CreateError::Internal(e.to_string()))?;

        if stored_permission_choice != vst_types::PermissionChoice::Inherit {
            self.store
                .set_session_permission_choice(&session_id, stored_permission_choice)
                .await
                .map_err(|e| CreateError::Internal(e.to_string()))?;
        }

        crate::session_spawns::record_spawn_for(&self.store, &record, None, false).await;

        let mut serialized = serialize_session(None, &vibe.id, &record);
        if permission_clamped {
            serialized.permission_clamped = Some(true);
        }
        self.broadcaster.send(ServerEvent::SessionCreated {
            session_id: session_id.clone(),
            project_id: None,
            vibe_id: Some(vibe.id.clone()),
            worktree_id: None,
            session_type: session_type_str(r#type).to_string(),
            mode: mode_id,
            snapshot: Some((&serialized).into()),
            parent_session_id: record.parent_session_id.clone(),
        });

        if data.space_id.is_some() || record.parent_session_id.is_some() {
            let spaces =
                vst_spaces::SpaceService::new(self.store.clone(), self.broadcaster.clone());
            if let Some(ref sid) = data.space_id {
                spaces.join_session(sid, &session_id).await;
            }
            if let Some(ref pid) = record.parent_session_id {
                spaces.join_parent_spaces(pid, &session_id).await;
            }
        }

        if r#type == SessionType::Agent {
            self.spawn_new_vibe_session_for_channel(
                vibe,
                record,
                prompt,
                data.skip_auto_turn.unwrap_or(false),
                vst_agents::permissions::LaunchKind::New,
            )
            .await;
        }

        Ok(SessionOrDraft::Session(serialized))
    }

    pub(crate) async fn spawn_vibe_terminal(
        &self,
        vibe: &VibeRecord,
        session: &SessionRecord,
        use_tmux: bool,
    ) -> Result<(), String> {
        ensure_home_folder(&SessionHome::Vibe(vibe.clone()))?;
        let cwd = PathBuf::from(&vibe.folder);
        if use_tmux {
            self.tmux
                .new_session(&NewSessionOptions {
                    name: session.tmux_name.clone(),
                    cwd: Some(cwd),
                    env: HashMap::new(),
                    command: None,
                    remain_on_exit: false,
                })
                .map_err(|e| e.to_string())
        } else {
            let handle = spawn_child(SpawnChildOptions {
                command: std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string()),
                args: vec![],
                cwd,
                env: HashMap::new(),
                cols: 80,
                rows: 24,
                session_id: session.id.clone(),
                home: session.home.clone(),
                worktree_id: None,
            })
            .map_err(|e| e.to_string())?;
            self.live.register_direct_pty(&session.id, handle);
            Ok(())
        }
    }

    async fn spawn_new_vibe_session_for_channel(
        &self,
        vibe: VibeRecord,
        session: SessionRecord,
        prompt: Option<String>,
        skip_auto_turn: bool,
        launch_kind: vst_agents::permissions::LaunchKind,
    ) {
        let is_json = session.channel == Some(Channel::Json);
        if is_json {
            if skip_auto_turn {
                return;
            }
            let routes = self.clone();
            let registry = self.json_registry.clone();
            tokio::spawn(async move {
                start_json_create_turn(
                    StartJsonCreateTurnOpts {
                        comments: None,
                        silent: false,
                        session_id: session.id.clone(),
                        prompt,
                        daemon_port: routes.daemon_port,
                        store: routes.store.clone(),
                        broadcaster: routes.broadcaster.clone(),
                    },
                    &registry,
                )
                .await;
            });
            return;
        }
        let routes = self.clone();
        tokio::spawn(async move {
            // The outcome is persisted and broadcast by the job itself.
            let _ = routes
                .run_vibe_agent_spawn_job(&vibe, &session, prompt.as_deref(), launch_kind)
                .await;
        });
    }

    /// Spawn a Vibe terminal-channel agent, then persist and announce the
    /// resulting state. Returns how the launch ended.
    pub(crate) async fn run_vibe_agent_spawn_job(
        &self,
        vibe: &VibeRecord,
        session: &SessionRecord,
        prompt: Option<&str>,
        launch_kind: vst_agents::permissions::LaunchKind,
    ) -> Result<Launch, String> {
        let Some(_lock) = begin_spawn(&self.store, &self.live, &self.tmux, session).await else {
            return Ok(Launch::NotDelivered);
        };
        let result = self
            .try_run_vibe_agent_spawn_job(vibe, session, prompt, launch_kind)
            .await;
        self.finish_spawn_job(session, result).await
    }

    async fn try_run_vibe_agent_spawn_job(
        &self,
        vibe: &VibeRecord,
        session: &SessionRecord,
        prompt: Option<&str>,
        launch_kind: vst_agents::permissions::LaunchKind,
    ) -> Result<(), String> {
        let setup = self.resolve_session_setup(session);
        if !setup.harness_known {
            return Err("Session has no mode or cli".to_string());
        }
        let plugin = resolve_plugin(setup.cli);
        let built = build_vibe_prompt(&BuildVibePromptInput {
            vibe: vibe.clone(),
            data_vibes_root: data_vibes_root(),
            mode_context: setup.instructions,
            user_prompt: prompt.map(str::to_string),
            rich_chat: false,
        });
        let channel = session_channel(session.channel, Some(session.use_tmux));
        let base_id = HomeId::Vibe(vibe.id.clone()).permission_base_id(None);
        let permission = vst_agents::permissions::resolve_launch_level(
            &self.store,
            &session.id,
            base_id.as_deref(),
            plugin.ask_support(channel),
            launch_kind,
        )
        .await?;
        let home = SessionHome::Vibe(vibe.clone());
        let captured = spawn_session_for_home(
            &home,
            None,
            session,
            &*plugin,
            self.daemon_port,
            built.system_prompt,
            built.task_prompt,
            setup.model,
            &self.tmux,
            &self.live,
            self.accounts_port(),
            permission,
        )
        .await?;
        let _ = self
            .store
            .set_launched_permission_level(&session.id, permission)
            .await;
        if let Some(id) = captured {
            self.persist_agent_chat_id(&session.id, id).await;
        }
        Ok(())
    }

    pub(crate) async fn pin_vibe_session(
        &self,
        vibe: &VibeRecord,
        id: &str,
        pinned: bool,
    ) -> Result<PinResult, MutateError> {
        if let Some(head) = resolve_vibe_superseded_head(vibe, id)
            .and_then(|hid| vibe.chats.iter().find(|s| s.id == hid))
        {
            if head.pinned_at.is_some() == pinned {
                return Ok(PinResult {
                    ok: true,
                    pinned_at: head.pinned_at.clone(),
                });
            }
        }
        let start_id = id.to_string();
        let now = now_iso();
        let changed = Arc::new(AtomicBool::new(false));
        let changed_in = changed.clone();
        let updated = self
            .store
            .mutate_vibe(&vibe.id, move |v| {
                let head_id = resolve_vibe_superseded_head(v, &start_id).ok_or_else(|| {
                    StoreError::Mutation(format!("Session '{start_id}' not found"))
                })?;
                if let Some(head) = v.chats.iter_mut().find(|s| s.id == head_id) {
                    if pinned {
                        if head.pinned_at.is_none() {
                            head.pinned_at = Some(now.clone());
                            changed_in.store(true, Ordering::Relaxed);
                        }
                    } else if head.pinned_at.take().is_some() {
                        changed_in.store(true, Ordering::Relaxed);
                    }
                }
                Ok(v.clone())
            })
            .await
            .map_err(|e| MutateError::Internal(e.to_string()))?;

        let head_id = resolve_vibe_superseded_head(&updated, id).unwrap_or_else(|| id.to_string());
        let head_chat = updated.chats.iter().find(|s| s.id == head_id);
        let pinned_at = head_chat.and_then(|s| s.pinned_at.clone());
        let head_is_agent = head_chat.is_some_and(|s| s.r#type == SessionType::Agent);
        if changed.load(Ordering::Relaxed) {
            if pinned {
                if head_is_agent {
                    crate::ordered_lists::pin_to_top(&self.store, &self.broadcaster, &head_id)
                        .await;
                }
            } else {
                crate::ordered_lists::unpin_remove(&self.store, &self.broadcaster, &head_id).await;
            }
            self.broadcaster.send(ServerEvent::SessionUpdated {
                session_id: head_id,
                pinned_at: Some(pinned_at.clone()),
                channel: None,
                name: None,
                archived_at: None,
                sort_order: None,
                pr: None,
                superseded_by: None,
                is_main: None,
                mode_id: None,
                mode_icon: None,
                parent_session_id: None,
                worktree_id: None,
                draft_prompt: None,
                draft_config: None,
            });
        }
        Ok(PinResult {
            ok: true,
            pinned_at,
        })
    }

    pub(crate) async fn patch_vibe_session_mode(
        &self,
        vibe: &VibeRecord,
        session: &SessionRecord,
        body: PatchSessionModeBody,
    ) -> Result<PatchSessionModeResult, PatchSessionModeError> {
        if session.r#type != SessionType::Agent {
            return Err(PatchSessionModeError::BadRequest(
                "Only agent sessions can have a mode".to_string(),
            ));
        }
        let modes = load_modes();
        let before_setup = self.resolve_session_setup(session);
        let session_cli = session
            .cli
            .or_else(|| before_setup.harness_known.then_some(before_setup.cli));
        let (new_mode_id, new_mode_icon, new_mode_name) = match body
            .mode_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) => {
                let setup =
                    resolve_create_setup(&modes, Some(raw), None, None).map_err(|e| match e {
                        CreateSetupError::ModeNotFound(m) => {
                            PatchSessionModeError::BadRequest(mode_not_found_message(&m))
                        }
                        CreateSetupError::CliMismatch { .. } => {
                            PatchSessionModeError::BadRequest("mode_cli_mismatch".to_string())
                        }
                        CreateSetupError::MissingModeOrCli => {
                            PatchSessionModeError::BadRequest("modeId is invalid".to_string())
                        }
                    })?;
                if let Some(expected_cli) = session_cli {
                    if setup.cli != expected_cli {
                        return Err(PatchSessionModeError::BadRequest(
                            "mode_cli_mismatch".to_string(),
                        ));
                    }
                }
                let mode_name = modes
                    .iter()
                    .find(|m| Some(m.id.as_str()) == setup.mode_id.as_deref())
                    .map(|m| m.name.clone());
                (setup.mode_id, setup.mode_icon, mode_name)
            }
            None => (None, None, None),
        };

        let sid = session.id.clone();
        let mid_c = new_mode_id.clone();
        let micon_c = new_mode_icon.clone();
        let updated_vibe = self
            .store
            .mutate_vibe(&vibe.id, move |v| {
                for s in &mut v.chats {
                    if s.id == sid {
                        s.mode_id = mid_c.clone();
                        s.mode_icon = micon_c.clone();
                        s.cli = s.cli.or(session_cli);
                        return Ok(v.clone());
                    }
                }
                Err(StoreError::Mutation(format!("Session '{sid}' not found")))
            })
            .await
            .map_err(|e| PatchSessionModeError::Internal(e.to_string()))?;

        if let Some(live) = self.json_registry.get(&session.id) {
            live.set_mode(new_mode_id.clone(), new_mode_name);
        }

        let updated_session = updated_vibe
            .chats
            .iter()
            .find(|s| s.id == session.id)
            .ok_or_else(|| {
                PatchSessionModeError::NotFound(format!("Session '{}' not found", session.id))
            })?;
        let after_setup = self.resolve_session_setup(updated_session);
        let applies_on_next_spawn = before_setup.instructions != after_setup.instructions
            || before_setup.model != after_setup.model;

        self.broadcaster.send(ServerEvent::SessionUpdated {
            session_id: session.id.clone(),
            pinned_at: None,
            channel: None,
            name: None,
            archived_at: None,
            sort_order: None,
            pr: None,
            superseded_by: None,
            is_main: None,
            mode_id: Some(new_mode_id),
            mode_icon: Some(new_mode_icon),
            parent_session_id: None,
            worktree_id: None,
            draft_prompt: None,
            draft_config: None,
        });

        Ok(PatchSessionModeResult {
            ok: true,
            session: serialize_session(None, &vibe.id, updated_session),
            applies_on_next_spawn,
        })
    }
}
