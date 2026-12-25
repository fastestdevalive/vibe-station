//! `JsonAgentSession` ACP connection methods — get_or_create_connection,
//! maybe_capture_native_chat_id, persist_acp_session_id, persist_chat_id.
//!
//! **Invariant:** `is_alive()` is re-checked on every call (self-healing
//! respawn) — a cached-but-dead connection must never be reused.

use std::sync::Arc;

use vst_types::NormalizedEventKind;

use super::model_race::{
    alt_prior_session_id, establish_with_recovery, native_id_sync, pick_prior_session_id,
    select_budget, setup_verdict, should_persist_session_id, EstablishParams, ModelState,
    SetupVerdict,
};
use super::JsonAgentSession;
use crate::context::{ensure_home_folder, home_folder_id};
use crate::{
    acp_connection::{AcpConnection, AcpLaunchSpec},
    acp_transport::{AcpTransport, AcpTransportError},
    context::{build_vst_env, BuildVstEnvOptions},
    normalize::AcpEnrichHook,
};

/// Extra setup rounds allowed when the desired model changed mid-setup.
const MAX_MODEL_CHANGE_REDOS: usize = 2;

/// The stable prefix a spawn-blocking account error carries, so callers can map
/// it onto the session routes' typed 409s (Decision 3/R7).
///
/// `NotFound` on a session's STORED id means the account was removed ⇒
/// `account_removed`; an id the caller picked never reaches this path (routes
/// resolve it first, where `NotFound` is 404 `account_not_found`).
fn account_error_prefix(err: vst_types::AccountResolveError) -> &'static str {
    use vst_types::AccountResolveError;
    match err {
        AccountResolveError::NotFound => "account_removed",
        AccountResolveError::SignedOut => "account_signed_out",
        AccountResolveError::Pending => "account_pending",
    }
}

/// `<prefix>: <human message>` — never carries an API key or account secret.
fn account_error_message(
    cli: &str,
    account_id: Option<&str>,
    err: vst_types::AccountResolveError,
) -> String {
    let account = account_id.unwrap_or("system");
    format!(
        "{}: the {cli} account `{account}` cannot run this session",
        account_error_prefix(err)
    )
}

impl JsonAgentSession {
    /// Get the live ACP connection, creating it if necessary.
    ///
    /// First call: spawns + `initialize`s, then `session/load`s the existing
    /// `acpSessionId` (if `initialize` advertised `loadSession` AND an id already
    /// exists) or else `session/new`s. A failed/unsupported load falls through to
    /// a fresh session with a `status` event, never silently. Subsequent calls
    /// return the cached connection after an `is_alive()` check.
    pub async fn get_or_create_connection(
        &self,
        spec: AcpLaunchSpec,
        enrich: Option<Arc<AcpEnrichHook>>,
    ) -> Result<AcpConnection, AcpTransportError> {
        self.connect(spec, enrich, false).await
    }

    /// [`get_or_create_connection`](Self::get_or_create_connection);
    /// `require_load` makes a failed `session/load` an error even on an
    /// ordinary chat.
    pub(super) async fn connect(
        &self,
        spec: AcpLaunchSpec,
        enrich: Option<Arc<AcpEnrichHook>>,
        require_load: bool,
    ) -> Result<AcpConnection, AcpTransportError> {
        // A released session never starts an agent process.
        if self.is_released() {
            return Err(AcpTransportError::RequestFailed(
                "session was released".to_string(),
            ));
        }
        // A deleted Vibe folder is recreated. A cached process may still sit in
        // the deleted directory, whoever recreated it (another chat, a terminal),
        // so it is replaced (the path below `session/load`s).
        let home = self.0.state.lock().unwrap().home.clone();
        ensure_home_folder(&home).map_err(AcpTransportError::RequestFailed)?;
        let folder_id = home_folder_id(&home);
        let stale = {
            let mut s = self.0.state.lock().unwrap();
            if s.connection_folder_id != folder_id {
                s.connection.take()
            } else {
                None
            }
        };
        if let Some(conn) = stale {
            conn.dispose().await;
        }
        // Resolve the live permission level before checking the cached connection
        // so an Auto -> Ask change is enforced on the very next turn.
        let desired_level = self
            .desired_launch_level()
            .await
            .map_err(AcpTransportError::RequestFailed)?;
        let switch = self.0.plugin.permission_switch();

        // Check liveness of any cached connection.
        let existing = {
            let s = self.0.state.lock().unwrap();
            s.connection.clone()
        };
        if let Some(conn) = existing {
            if conn.is_alive() {
                match super::permissions::ensure_applied_cached(
                    &conn,
                    desired_level,
                    switch,
                    super::permissions::APPLY_PERMISSION_TIMEOUT,
                )
                .await
                {
                    Ok(super::permissions::EnsureAppliedOutcome::Ready) => return Ok(conn),
                    Ok(super::permissions::EnsureAppliedOutcome::NeedRespawn) => {
                        self.0.state.lock().unwrap().connection = None;
                        conn.dispose().await;
                    }
                    Err(e) => {
                        self.0.state.lock().unwrap().connection = None;
                        conn.dispose().await;
                        return Err(e);
                    }
                }
            } else {
                // Dead connection — clear it (self-healing respawn path).
                self.0.state.lock().unwrap().connection = None;
            }
        }

        // Reconnect id. Non-native plugins keep `acpSessionId` first (Option B)
        // with `agentChatId` as fallback (Option A). An `identical` plugin
        // (its ACP session id IS its native chat id) must prefer
        // `agentChatId` — that is what the CLI itself resumes by — and pass the
        // other stored id as a one-shot load fallback (see model_race).
        let (prior_acp_id, alt_prior_id) = {
            let s = self.0.state.lock().unwrap();
            let native = self.0.plugin.acp_session_id_is_native();
            (
                pick_prior_session_id(
                    native,
                    s.session.acp_session_id.as_deref(),
                    s.session.agent_chat_id.as_deref(),
                ),
                alt_prior_session_id(
                    native,
                    s.session.acp_session_id.as_deref(),
                    s.session.agent_chat_id.as_deref(),
                ),
            )
        };

        let require_load = require_load || self.chat_origin().is_some_and(|o| o.must_load);

        // A model switch (`set_model`) made while setup is in flight finds no
        // connection to dispose. So the final check — generation unchanged and
        // desired model == the one we set up with — runs under the SAME lock
        // acquisition that stores the connection, leaving no window for a
        // switch to land between check and store. Bounded so a flapping
        // selector cannot spin.
        let mut rounds_left = MAX_MODEL_CHANGE_REDOS;
        loop {
            let (active_model, started_generation, last_unrecovered) = {
                let s = self.0.state.lock().unwrap();
                (
                    self.desired_model_of(&s),
                    s.model_generation,
                    s.last_unrecovered_model.clone(),
                )
            };
            // ACP meta for the agent adapter (forward model & options without branching on CLI id).
            let acp_meta = self
                .0
                .plugin
                .acp_session_meta(&active_model, &self.0.system_prompt_file)
                .await;
            // Model env from the same model as `_meta`, so a redone round
            // never spawns with a stale one.
            let round_spec = self.resolve_launch(spec.clone(), &active_model)?;
            // Some adapters ignore `_meta` and only take a model through an
            // explicit `session/set_config_option`, and some lose a startup race
            // and silently pick another model — see `AgentPlugin::
            // acp_initial_config_option` and `model_race`. A plugin returning
            // `None` here is never checked or retried.
            let model_option = self.0.plugin.acp_initial_config_option(&active_model);
            let wanted = model_option.as_ref().map(|(_, v)| v.clone());
            let budget = select_budget(last_unrecovered.as_deref(), wanted.as_deref());

            let cwd = self.0.cwd.clone();
            let notify_retry = |wanted: &str, actual: &str| {
                self.emit_status(&format!(
                    "requested model \"{wanted}\" not loaded yet (got \"{actual}\"), retrying…"
                ));
            };
            let params = EstablishParams {
                cwd: &cwd,
                prior_session_id: prior_acp_id.as_deref(),
                alt_prior_session_id: alt_prior_id.as_deref(),
                acp_meta,
                model_option,
                extra_options: self.0.plugin.acp_session_config_options(&active_model),
                require_load,
                refusal_is_final: self.0.plugin.acp_model_refusal_is_final(),
                on_first_retry: Some(&notify_retry),
            };
            let backgrounded = self.0.plugin.acp_backgrounded_terminal();
            let broker = self.0.permissions.broker_arc();
            let est = establish_with_recovery(
                || {
                    let spec = round_spec.clone();
                    let broker = Arc::clone(&broker);
                    async move {
                        let conn = AcpConnection::new(spec, Some(broker));
                        conn.set_backgrounded_terminal_reader(backgrounded);
                        match conn.initialize().await {
                            Ok(init) => Ok((conn, init)),
                            Err(e) => {
                                conn.dispose().await;
                                Err(e)
                            }
                        }
                    }
                },
                &params,
                budget,
            )
            .await?;
            let conn = est.conn.clone();

            if let Err(e) = super::permissions::ensure_applied_fresh(
                &conn,
                desired_level,
                switch,
                super::permissions::APPLY_PERMISSION_TIMEOUT,
            )
            .await
            {
                conn.dispose().await;
                return Err(e);
            }

            // Final check + store under one lock. No awaits inside.
            let mut stale_kept = false;
            let stored = {
                let mut s = self.0.state.lock().unwrap();
                let verdict = setup_verdict(
                    started_generation,
                    s.model_generation,
                    &self.desired_model_of(&s),
                    &active_model,
                );
                if verdict == SetupVerdict::Redo && rounds_left > 0 {
                    false
                } else {
                    stale_kept = verdict == SetupVerdict::Redo;
                    match &est.model {
                        ModelState::Mismatch { .. } => s.last_unrecovered_model = wanted.clone(),
                        ModelState::Confirmed => s.last_unrecovered_model = None,
                        ModelState::Unchecked => {}
                    }
                    s.connection = Some(conn.clone());
                    s.connection_folder_id = folder_id.clone();
                    s.last_busy_at = std::time::Instant::now();
                    s.connection_first_turn_pending = true;
                    true
                }
            };
            if !stored {
                // A discarded round never persists its session id (nothing to
                // double-apply across redone rounds), nor emits statuses.
                rounds_left -= 1;
                conn.dispose().await;
                continue;
            }

            // The previous adapter process (if any) is gone: its background
            // tasks can no longer be tracked.
            self.0.tasks.bump_epoch();

            if stale_kept {
                self.emit_status(&format!(
                    "the model changed during startup; the agent is running on the earlier \
                     selection \"{active_model}\" — re-select the model to switch"
                ));
            }
            if let (true, Some(from)) = (est.resumed, &est.corrected_from) {
                // `session/load` reported a different model than requested
                // (the transcript's, or one the adapter re-asserted from its
                // env) and the requested one was re-applied. Said out loud: a
                // silent swap here is how
                // sessions ended up on a smaller-context model unnoticed. The
                // reported value may be a full id naming the same model as the
                // requested alias, so this says "re-applied", not "switched".
                self.emit_status(&format!(
                    "resumed session reported model \"{from}\" — re-applied the \
                     requested \"{}\"",
                    wanted.as_deref().unwrap_or(&active_model),
                ));
            }
            if est.load_fell_back {
                self.emit_status(
                    "resumed with a fresh agent session — prior context may not be visible to the CLI",
                );
            }
            // The daemon env keeps the model out of the CLI's launch env: said
            // in the chat too (the plugin's text names what is affected).
            if !active_model.is_empty() {
                if let Some(warning) = self.0.plugin.launch_env_warning() {
                    self.emit_status(&warning);
                }
            }

            if let ModelState::Mismatch { actual } = &est.model {
                // Final failure: proceed rather than error. Erroring would make
                // the session unusable for as long as the adapter keeps losing
                // the race, whereas the user can still chat (and switch model,
                // which respawns) — provided they are told, loudly, that it is
                // not the model they asked for.
                self.emit_status(&format!(
                    "requested model \"{}\" was unavailable after {} attempts — \
                     the agent is running on \"{actual}\" instead",
                    wanted.as_deref().unwrap_or(&active_model),
                    est.attempts,
                ));
            }
            // Persisted only for the KEPT connection (after the store above),
            // so a redone round's abandoned session id is never written. A
            // fresh session's id is persisted even on a final mismatch: a
            // wrong-model session can be repaired later (`session/load` +
            // `set_config_option`), whereas dropping the id loses the
            // conversation on the next respawn. A `set_model` landing after
            // the store disposes this connection; the id still names the
            // right conversation for its `session/load`.
            // Both ids of an `identical` plugin must end up equal to the
            // established one: after a load fallback (or on a legacy record)
            // leaving either behind forks the conversation again on the next
            // toggle. Non-native plugins keep the old rule.
            if self.0.plugin.acp_session_id_is_native() {
                let (stored_acp, stored_chat) = {
                    let s = self.0.state.lock().unwrap();
                    (
                        s.session.acp_session_id.clone(),
                        s.session.agent_chat_id.clone(),
                    )
                };
                let sync = native_id_sync(
                    true,
                    &est.session_id,
                    stored_acp.as_deref(),
                    stored_chat.as_deref(),
                );
                if sync.persist_acp {
                    self.persist_acp_session_id(est.session_id.clone()).await;
                }
                if sync.persist_chat {
                    {
                        let mut s = self.0.state.lock().unwrap();
                        s.session.agent_chat_id = Some(est.session_id.clone());
                    }
                    self.persist_chat_id(est.session_id.clone()).await;
                }
            } else if should_persist_session_id(est.resumed, &est.model) {
                self.persist_acp_session_id(est.session_id).await;
            }

            // Attach the out-of-band sink ONLY now, after `session/load` has
            // completed (Decision 2 — load replays the whole history as
            // `session/update` notifications, which must not be ingested).
            self.attach_out_of_band_sink(&conn, enrich);
            // Same ordering rule for the vendor ext-notification sink (task signals).
            self.attach_ext_notification_sink(&conn);
            self.attach_fs_write_observer(&conn);

            if let (Some(probe), Some(id)) =
                (self.0.plugin.acp_context_probe(), conn.current_session_id())
            {
                conn.refresh_context(probe, &id).await;
                self.emit_meta();
            }

            return Ok(conn);
        }
    }

    /// The plugin's launch spec as this session really spawns it: vst env,
    /// model env and account on top. Turns and forks share it, so a fork
    /// reads the same login and config as the chat it copies.
    pub(super) fn resolve_launch(
        &self,
        spec: AcpLaunchSpec,
        model: &str,
    ) -> Result<AcpLaunchSpec, AcpTransportError> {
        let (home, worktree, session) = {
            let s = self.0.state.lock().unwrap();
            (s.home.clone(), s.worktree.clone(), s.session.clone())
        };
        let account_id = session.account_id.clone();
        let mut env = build_vst_env(&BuildVstEnvOptions {
            home,
            worktree,
            session,
            daemon_port: self.0.daemon_port,
        });
        // spec.env wins (plugin keeps the last word on its own vars).
        env.extend(spec.env.clone());
        env.extend(self.0.plugin.acp_model_env(model));
        let mut spec = AcpLaunchSpec { env, ..spec };
        // The account LAST: the CLI's own login dir must win over the daemon
        // env, the launch spec and the model env (Decision 3). A
        // resolved-account error means this session must NOT spawn (R7) — no
        // silent fallback to another login.
        let account_port = self.account_port();
        let account_cli = super::provider_str(self.0.cli);
        let resolved = crate::account_env::merge_account_env(
            self.0.plugin.as_ref(),
            account_port.as_deref(),
            &account_cli,
            account_id.as_deref(),
            &mut spec.env,
        )
        .map_err(|err| {
            AcpTransportError::RequestFailed(account_error_message(
                &account_cli,
                account_id.as_deref(),
                err,
            ))
        })?;
        // Inherited tokens a named folder must not see: `env -u` wraps the argv.
        let unset = crate::account_env::account_unset(self.0.plugin.as_ref(), &resolved);
        let mut argv = vec![spec.command.clone()];
        argv.extend(spec.args.iter().cloned());
        let wrapped = crate::account_env::wrap_unset(argv, &unset);
        if let Some((command, args)) = wrapped.split_first() {
            spec.command = command.clone();
            spec.args = args.to_vec();
        }
        Ok(spec)
    }

    /// The model the session should currently run: override, else the
    /// requested one, else the plugin default.
    pub(super) fn desired_model_of(&self, s: &super::State) -> String {
        s.session
            .model_override
            .clone()
            .or_else(|| s.requested_model.clone())
            .unwrap_or_else(|| self.0.plugin.default_model().to_string())
    }

    /// Emit + persist a visible `status` event.
    pub(super) fn emit_status(&self, text: &str) {
        let mut ev = vst_types::NormalizedEvent::default();
        ev.text = Some(text.to_string());
        let mut ev = self.new_event(NormalizedEventKind::Status, &mut ev);
        self.persist_event(&mut ev);
        self.0.stream.emit_message(&ev);
    }

    /// Decision 6 Option B: called once per connection, at the `result` event
    /// of that connection's FIRST turn (never earlier). Write-once: never
    /// overwrites an `agentChatId` already captured by the terminal path.
    pub(super) async fn maybe_capture_native_chat_id(&self) {
        let should_run = {
            let s = self.0.state.lock().unwrap();
            s.connection_first_turn_pending
        };
        if !should_run {
            return;
        }
        {
            let mut s = self.0.state.lock().unwrap();
            s.connection_first_turn_pending = false;
        }

        let (acp_session_id, agent_chat_id_already_set) = {
            let s = self.0.state.lock().unwrap();
            let sid = s.connection.as_ref().and_then(|c| c.current_session_id());
            let already = s.session.agent_chat_id.is_some();
            (sid, already)
        };
        let Some(acp_session_id) = acp_session_id else {
            return;
        };
        if agent_chat_id_already_set {
            return; // write-once
        }

        let (session, home, cwd) = {
            let s = self.0.state.lock().unwrap();
            (s.session.clone(), s.home.clone(), self.0.cwd.clone())
        };
        let account_dir = self.account_dir();

        let captured = self
            .0
            .plugin
            .capture_native_chat_id(crate::plugin::CaptureNativeChatIdArgs {
                session: &session,
                home: &home,
                cwd: cwd.to_str().unwrap_or(""),
                acp_session_id: &acp_session_id,
                account_dir,
            })
            .await;

        if let Some(captured_id) = captured {
            {
                let mut s = self.0.state.lock().unwrap();
                s.session.agent_chat_id = Some(captured_id.clone());
            }
            self.persist_chat_id(captured_id).await;
        }
    }

    /// [`Self::try_mutate_session_field`], where a failed write can be lost.
    pub(super) async fn mutate_session_field<F>(&self, mutator: F)
    where
        F: Fn(&mut vst_types::SessionRecord) + Send + Sync + 'static,
    {
        // The next change writes the record again.
        let _ = self.try_mutate_session_field(mutator).await;
    }

    pub(super) async fn try_mutate_session_field<F>(&self, mutator: F) -> vst_store::StoreResult<()>
    where
        F: Fn(&mut vst_types::SessionRecord) + Send + Sync + 'static,
    {
        let (home, worktree_id, session_id) = {
            let s = self.0.state.lock().unwrap();
            (
                s.session.home.clone(),
                s.worktree.as_ref().map(|w| w.id.clone()),
                s.session.id.clone(),
            )
        };
        match home {
            vst_types::HomeId::Project(project_id) => {
                self.0
                    .store_handle
                    .mutate_project(&project_id, move |p| {
                        if let Some(wid) = &worktree_id {
                            for wt in p.worktrees.iter_mut() {
                                if wt.id == *wid {
                                    for sess in wt.sessions.iter_mut() {
                                        if sess.id == session_id {
                                            mutator(sess);
                                        }
                                    }
                                }
                            }
                        } else {
                            for sess in p.direct_sessions.iter_mut() {
                                if sess.id == session_id {
                                    mutator(sess);
                                }
                            }
                        }
                        Ok(p.clone())
                    })
                    .await?;
            }
            vst_types::HomeId::Vibe(vibe_id) => {
                self.0
                    .store_handle
                    .mutate_vibe(&vibe_id, move |v| {
                        for sess in v.chats.iter_mut() {
                            if sess.id == session_id {
                                mutator(sess);
                            }
                        }
                        Ok(v.clone())
                    })
                    .await?;
            }
        }
        Ok(())
    }

    /// Decision 6 Option B: persist `sessions.acpSessionId` to the store.
    pub(super) async fn persist_acp_session_id(&self, acp_session_id: String) {
        let already_current = {
            let s = self.0.state.lock().unwrap();
            s.session.acp_session_id.as_deref() == Some(acp_session_id.as_str())
        };
        if already_current {
            return;
        }
        {
            let mut s = self.0.state.lock().unwrap();
            s.session.acp_session_id = Some(acp_session_id.clone());
        }
        self.mutate_session_field(move |sess| {
            sess.acp_session_id = Some(acp_session_id.clone());
        })
        .await;
    }

    /// Persist the `agentChatId` to the store (terminal path).
    pub(super) async fn persist_chat_id(&self, chat_id: String) {
        self.mutate_session_field(move |sess| {
            sess.agent_chat_id = Some(chat_id.clone());
        })
        .await;
    }
}
