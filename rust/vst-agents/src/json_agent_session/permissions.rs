//! Per-session permission wiring (`PermissionBroker` + `ensure_applied`).

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use vst_store::StoreHandle;
use vst_types::{
    AskSupport, Broadcaster, Channel, NormalizedEvent, NormalizedEventKind, PermissionAnswerChoice,
    PermissionLevel, PermissionOutcomeLine, ServerEvent, ToolKind,
};

use super::JsonAgentSession;
use crate::acp_transport::{AcpTransport, AcpTransportError};
use crate::permissions::{
    decision_level, launch_decision, resolve_for_session, LaunchKind, PermissionBackend,
    PermissionBroker,
};
use crate::plugin::{AgentPlugin, PermissionSwitch};

/// Default timeout for switching a connection's permission config option.
pub const APPLY_PERMISSION_TIMEOUT: Duration = Duration::from_secs(10);

struct SessionPermissionBackend {
    store_handle: StoreHandle,
    session_id: String,
    worktree_id: Option<String>,
    /// Held, not snapshotted: a version probe can settle after the session
    /// opened, and every decision must see the settled answer.
    plugin: Arc<dyn AgentPlugin>,
}

impl PermissionBackend for SessionPermissionBackend {
    fn live_level(&self) -> Pin<Box<dyn Future<Output = PermissionLevel> + Send + '_>> {
        Box::pin(async move {
            match resolve_for_session(
                &self.store_handle,
                &self.session_id,
                self.worktree_id.as_deref(),
            )
            .await
            {
                Ok(effective) => {
                    let decision = launch_decision(
                        effective,
                        self.plugin.ask_support(Channel::Json),
                        LaunchKind::Relaunch,
                    );
                    decision_level(decision).unwrap_or(PermissionLevel::Ask)
                }
                // Fail closed: an unreadable store must not silently auto-approve.
                Err(_) => PermissionLevel::Ask,
            }
        })
    }

    fn is_kind_allowed(&self, kind: ToolKind) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async move {
            self.store_handle
                .list_allowed_kinds(&self.session_id)
                .await
                .is_ok_and(|kinds| kinds.contains(&kind))
        })
    }

    fn allow_kind(
        &self,
        kind: ToolKind,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async move {
            self.store_handle
                .add_allowed_kind(&self.session_id, kind)
                .await
                .map_err(|e| e.to_string())
        })
    }
}

/// Per-session permission handle owned by `JsonAgentSession::Inner`.
pub(crate) struct SessionPermissions {
    broker: Arc<PermissionBroker>,
}

impl SessionPermissions {
    pub(super) fn new(
        store_handle: StoreHandle,
        session_id: String,
        worktree_id: Option<String>,
        plugin: Arc<dyn AgentPlugin>,
        broadcaster: Broadcaster,
    ) -> Self {
        let switch = plugin.permission_switch();
        let backend = Arc::new(SessionPermissionBackend {
            store_handle: store_handle.clone(),
            session_id: session_id.clone(),
            worktree_id: worktree_id.clone(),
            plugin: Arc::clone(&plugin),
        });
        let broker = Arc::new(PermissionBroker::new(backend, switch).with_card_note({
            let plugin = Arc::clone(&plugin);
            Arc::new(move |kind| plugin.permission_card_note(kind))
        }));
        let mut rx = broker.subscribe_activity();
        let watch_broker = Arc::downgrade(&broker);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                while rx.changed().await.is_ok() {
                    let Some(watch_broker) = watch_broker.upgrade() else {
                        break;
                    };
                    let effective = match resolve_for_session(
                        &store_handle,
                        &session_id,
                        worktree_id.as_deref(),
                    )
                    .await
                    {
                        Ok(e) => e,
                        Err(_) => continue,
                    };
                    let ask_support = plugin.ask_support(Channel::Json);
                    let cannot_ask_reason = if effective.level == PermissionLevel::Ask {
                        ask_support.unsupported_reason().map(str::to_string)
                    } else {
                        None
                    };
                    let ask_caveat = (ask_support == AskSupport::Supported)
                        .then(|| plugin.ask_caveat(Channel::Json).map(str::to_string))
                        .flatten();
                    if let Ok(snap) = crate::permissions::build_session_permissions_snapshot(
                        &store_handle,
                        &session_id,
                        worktree_id.as_deref(),
                        cannot_ask_reason,
                        ask_caveat,
                        Some(watch_broker.as_ref()),
                    )
                    .await
                    {
                        broadcaster.send(ServerEvent::SessionPermissions(snap));
                    }
                }
            });
        }
        Self { broker }
    }

    pub(super) fn broker_arc(&self) -> Arc<PermissionBroker> {
        Arc::clone(&self.broker)
    }

    pub(super) fn has_pending(&self) -> bool {
        self.broker.has_pending()
    }

    pub(super) fn cancel_all(&self) {
        self.broker.cancel_all();
    }
}

impl JsonAgentSession {
    /// Access this session's permission broker.
    pub fn permission_broker(&self) -> Arc<PermissionBroker> {
        self.0.permissions.broker_arc()
    }

    /// Whether any approval request is currently waiting for a human answer.
    pub fn has_pending_permissions(&self) -> bool {
        self.0.permissions.has_pending()
    }

    /// Number of approval requests currently waiting for a human answer.
    pub fn pending_permissions_count(&self) -> usize {
        self.0.permissions.broker_arc().pending_count()
    }

    /// Persist and emit a `Status` transcript line recording a human's answer
    /// to an approval card.
    pub fn emit_permission_outcome(
        &self,
        choice: PermissionAnswerChoice,
        kind: Option<ToolKind>,
        title: &str,
        tool_call_id: &str,
    ) {
        let label = match choice {
            PermissionAnswerChoice::AllowOnce => "Allowed once".to_string(),
            PermissionAnswerChoice::AllowKind => match kind {
                Some(k) => format!("Allowed {} for this agent", format_kind_label(k)),
                None => "Allowed for this agent".to_string(),
            },
            PermissionAnswerChoice::Deny => "Denied".to_string(),
        };
        let mut ev = NormalizedEvent::default();
        ev.text = Some(label);
        ev.permission = Some(PermissionOutcomeLine {
            choice,
            kind,
            title: title.to_string(),
            tool_call_id: Some(tool_call_id.to_string()),
        });
        let mut ev = self.new_event(NormalizedEventKind::Status, &mut ev);
        self.persist_event(&mut ev);
        self.0.stream.emit_message(&ev);
    }
}

fn format_kind_label(kind: ToolKind) -> &'static str {
    match kind {
        ToolKind::Execute => "commands",
        ToolKind::Edit => "edits",
        ToolKind::Delete => "deletes",
        ToolKind::Move => "moves",
        ToolKind::Read => "reads",
        ToolKind::Search => "searches",
        ToolKind::Fetch => "fetches",
        ToolKind::Think => "thinking",
        ToolKind::SwitchMode => "mode switches",
        ToolKind::Other => "tools",
    }
}

/// Outcome of checking a cached, alive connection against the desired level.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EnsureAppliedOutcome {
    Ready,
    /// Cached connection was set up for AutoApprove and the plugin switches via
    /// `Respawn` — caller must dispose it and reconnect.
    NeedRespawn,
}

async fn apply_config_option<T: AcpTransport>(
    conn: &T,
    config_id: &str,
    value: &str,
    timeout: Duration,
) -> Result<(), AcpTransportError> {
    match tokio::time::timeout(timeout, conn.set_config_option(config_id, value)).await {
        Ok(res) => res,
        Err(_) => Err(AcpTransportError::RequestFailed(format!(
            "timed out after {}ms applying permission option {config_id}={value}",
            timeout.as_millis()
        ))),
    }
}

/// Ensure a cached, alive connection matches `desired`.
///
/// Called by `get_or_create_connection` before the `is_alive()` early return.
/// On failure or timeout into Ask, the caller must dispose the connection and
/// fail the turn without sending a prompt.
pub async fn ensure_applied_cached<T: AcpTransport>(
    conn: &T,
    desired: PermissionLevel,
    switch: PermissionSwitch,
    timeout: Duration,
) -> Result<EnsureAppliedOutcome, AcpTransportError> {
    match desired {
        PermissionLevel::Ask => match conn.applied_permission_level() {
            Some(PermissionLevel::Ask) => {
                if let PermissionSwitch::ConfigOption { id, ask_values, .. } = switch {
                    let current = conn.current_mode();
                    let drifted = current.as_deref().is_some_and(|m| !ask_values.contains(&m));
                    if drifted {
                        if let Some(&target) = ask_values.first() {
                            apply_config_option(conn, id, target, timeout).await?;
                        }
                    }
                }
                Ok(EnsureAppliedOutcome::Ready)
            }
            Some(PermissionLevel::AutoApprove) | None => match switch {
                PermissionSwitch::Respawn => Ok(EnsureAppliedOutcome::NeedRespawn),
                PermissionSwitch::ConfigOption { id, ask_values, .. } => {
                    let already_ask = conn
                        .current_mode()
                        .as_deref()
                        .is_some_and(|m| ask_values.contains(&m));
                    if !already_ask {
                        if let Some(&target) = ask_values.first() {
                            apply_config_option(conn, id, target, timeout).await?;
                        }
                    }
                    conn.set_applied_permission_level(PermissionLevel::Ask);
                    Ok(EnsureAppliedOutcome::Ready)
                }
            },
        },
        PermissionLevel::AutoApprove => {
            if conn.applied_permission_level() == Some(PermissionLevel::Ask) {
                if let PermissionSwitch::ConfigOption {
                    id,
                    auto_value: Some(auto_val),
                    ..
                } = switch
                {
                    let _ = apply_config_option(conn, id, auto_val, timeout).await;
                }
            }
            conn.set_applied_permission_level(PermissionLevel::AutoApprove);
            Ok(EnsureAppliedOutcome::Ready)
        }
    }
}

/// Apply `desired` to a freshly established connection (`session/new` or
/// `session/load`) before storing it.
pub async fn ensure_applied_fresh<T: AcpTransport>(
    conn: &T,
    desired: PermissionLevel,
    switch: PermissionSwitch,
    timeout: Duration,
) -> Result<(), AcpTransportError> {
    match desired {
        PermissionLevel::Ask => {
            if let PermissionSwitch::ConfigOption { id, ask_values, .. } = switch {
                let already_ask = conn
                    .current_mode()
                    .as_deref()
                    .is_some_and(|m| ask_values.contains(&m));
                if !already_ask {
                    if let Some(&target) = ask_values.first() {
                        apply_config_option(conn, id, target, timeout).await?;
                    }
                }
            }
        }
        PermissionLevel::AutoApprove => {
            if let PermissionSwitch::ConfigOption {
                id,
                auto_value: Some(auto_val),
                ..
            } = switch
            {
                let _ = apply_config_option(conn, id, auto_val, timeout).await;
            }
        }
    }
    conn.set_applied_permission_level(desired);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    use agent_client_protocol::schema::v1::ContentBlock;

    use crate::acp_transport::{
        InitializeOutcome, LoadSessionOutcome, NewSessionOutcome, PromptTurn, SteerOutcome,
    };

    const CLAUDE_SWITCH: PermissionSwitch = PermissionSwitch::ConfigOption {
        id: "mode",
        ask_values: &["default", "plan"],
        auto_value: None,
    };

    enum SetBehavior {
        Ok,
        Fail,
        Hang,
    }

    struct FakeTransport {
        current_mode: Mutex<Option<String>>,
        applied_level: Mutex<Option<PermissionLevel>>,
        set_behavior: Mutex<SetBehavior>,
        set_calls: Mutex<Vec<(String, String)>>,
        prompt_sent: AtomicBool,
    }

    impl FakeTransport {
        fn new(current_mode: Option<&str>, set_behavior: SetBehavior) -> Self {
            Self {
                current_mode: Mutex::new(current_mode.map(str::to_string)),
                applied_level: Mutex::new(None),
                set_behavior: Mutex::new(set_behavior),
                set_calls: Mutex::new(Vec::new()),
                prompt_sent: AtomicBool::new(false),
            }
        }
    }

    impl AcpTransport for FakeTransport {
        async fn initialize(&self) -> Result<InitializeOutcome, AcpTransportError> {
            Ok(InitializeOutcome {
                load_session_supported: true,
            })
        }
        async fn new_session(
            &self,
            _cwd: &Path,
            _meta: Option<serde_json::Value>,
        ) -> Result<NewSessionOutcome, AcpTransportError> {
            Ok(NewSessionOutcome {
                session_id: "s1".into(),
                models: vec![],
                current_model: None,
            })
        }
        async fn load_session(
            &self,
            _cwd: &Path,
            _prior_session_id: &str,
            _meta: Option<serde_json::Value>,
        ) -> Result<LoadSessionOutcome, AcpTransportError> {
            Ok(LoadSessionOutcome::default())
        }
        fn current_session_id(&self) -> Option<String> {
            Some("s1".into())
        }
        fn send_prompt(&self, _session_id: &str, _prompt: Vec<ContentBlock>) -> PromptTurn {
            self.prompt_sent.store(true, Ordering::SeqCst);
            let (_tx, updates) = tokio::sync::mpsc::unbounded_channel();
            let (_rtx, result) = tokio::sync::oneshot::channel();
            let (_stx, started) = tokio::sync::oneshot::channel();
            PromptTurn {
                updates,
                result,
                started,
            }
        }
        fn cancel_active_prompt(&self) {}
        fn supports_steering(&self) -> bool {
            false
        }
        async fn steer(&self, _blocks: Vec<ContentBlock>) -> SteerOutcome {
            SteerOutcome::Unsupported
        }
        async fn set_config_option(
            &self,
            config_id: &str,
            value: &str,
        ) -> Result<(), AcpTransportError> {
            self.set_calls
                .lock()
                .unwrap()
                .push((config_id.to_string(), value.to_string()));
            let mode = match &*self.set_behavior.lock().unwrap() {
                SetBehavior::Ok => 0,
                SetBehavior::Fail => 1,
                SetBehavior::Hang => 2,
            };
            match mode {
                0 => {
                    *self.current_mode.lock().unwrap() = Some(value.to_string());
                    Ok(())
                }
                1 => Err(AcpTransportError::RequestFailed("rejected".into())),
                _ => {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    Ok(())
                }
            }
        }
        fn is_alive(&self) -> bool {
            true
        }
        fn current_mode(&self) -> Option<String> {
            self.current_mode.lock().unwrap().clone()
        }
        fn applied_permission_level(&self) -> Option<PermissionLevel> {
            *self.applied_level.lock().unwrap()
        }
        fn set_applied_permission_level(&self, level: PermissionLevel) {
            *self.applied_level.lock().unwrap() = Some(level);
        }
        async fn dispose(&self) {}
    }

    #[tokio::test]
    async fn failed_switch_into_ask_fails_closed() {
        let timeout = Duration::from_millis(30);

        // 1. Fresh session/new in bypassPermissions: set_config_option fails -> Err, no prompt.
        let t_new = FakeTransport::new(Some("bypassPermissions"), SetBehavior::Fail);
        let err = ensure_applied_fresh(&t_new, PermissionLevel::Ask, CLAUDE_SWITCH, timeout)
            .await
            .unwrap_err();
        assert!(matches!(err, AcpTransportError::RequestFailed(_)));
        assert!(!t_new.prompt_sent.load(Ordering::SeqCst));

        // 2. Fresh session/load in plan mode: already an ask_value -> Ok without calling set_config_option.
        let t_plan = FakeTransport::new(Some("plan"), SetBehavior::Fail);
        ensure_applied_fresh(&t_plan, PermissionLevel::Ask, CLAUDE_SWITCH, timeout)
            .await
            .unwrap();
        assert!(t_plan.set_calls.lock().unwrap().is_empty());

        // 3. Cached connection set up for Ask that drifted to bypassPermissions: re-apply fails -> Err.
        let t_drift = FakeTransport::new(Some("bypassPermissions"), SetBehavior::Fail);
        t_drift.set_applied_permission_level(PermissionLevel::Ask);
        let err = ensure_applied_cached(&t_drift, PermissionLevel::Ask, CLAUDE_SWITCH, timeout)
            .await
            .unwrap_err();
        assert!(matches!(err, AcpTransportError::RequestFailed(_)));
        assert!(!t_drift.prompt_sent.load(Ordering::SeqCst));

        // 4. Cached connection with no reply (timeout) -> Err.
        let t_hang = FakeTransport::new(Some("bypassPermissions"), SetBehavior::Hang);
        t_hang.set_applied_permission_level(PermissionLevel::AutoApprove);
        let err = ensure_applied_cached(&t_hang, PermissionLevel::Ask, CLAUDE_SWITCH, timeout)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("timed out"));
        assert!(!t_hang.prompt_sent.load(Ordering::SeqCst));

        // 5. Respawn plugin on AutoApprove -> NeedRespawn when switched to Ask.
        let t_respawn = FakeTransport::new(None, SetBehavior::Ok);
        t_respawn.set_applied_permission_level(PermissionLevel::AutoApprove);
        let out = ensure_applied_cached(
            &t_respawn,
            PermissionLevel::Ask,
            PermissionSwitch::Respawn,
            timeout,
        )
        .await
        .unwrap();
        assert_eq!(out, EnsureAppliedOutcome::NeedRespawn);

        // 6. Fresh connection with auto_value (e.g. Codex) applies auto_value on AutoApprove.
        const CODEX_SWITCH: PermissionSwitch = PermissionSwitch::ConfigOption {
            id: "mode",
            ask_values: &["agent", "read-only"],
            auto_value: Some("agent-full-access"),
        };
        let t_codex_auto = FakeTransport::new(Some("agent"), SetBehavior::Ok);
        ensure_applied_fresh(
            &t_codex_auto,
            PermissionLevel::AutoApprove,
            CODEX_SWITCH,
            timeout,
        )
        .await
        .unwrap();
        assert_eq!(
            *t_codex_auto.set_calls.lock().unwrap(),
            vec![("mode".to_string(), "agent-full-access".to_string())]
        );
    }
    /// A plugin whose Rich Chat Ask answer changes after the session opened,
    /// like omp's version probe settling after boot.
    struct ProbePlugin(std::sync::atomic::AtomicU8);

    impl AgentPlugin for ProbePlugin {
        fn name(&self) -> &str {
            "probe"
        }
        fn default_model(&self) -> &str {
            ""
        }
        fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
            "test"
        }
        fn prompt_delivery(&self) -> crate::plugin::PromptDelivery {
            crate::plugin::PromptDelivery::Inline
        }
        fn get_launch_command(&self, _cfg: &crate::plugin::LaunchConfig) -> Vec<String> {
            vec![]
        }
        fn get_environment(
            &self,
            _cfg: &crate::plugin::LaunchConfig,
        ) -> std::collections::BTreeMap<String, String> {
            Default::default()
        }
        fn get_ready_signal(&self) -> crate::plugin::ReadySignal {
            crate::plugin::ReadySignal {
                sentinel: None,
                fallback_ms: 0,
            }
        }
        fn compose_launch_prompt(
            &self,
            _input: crate::plugin::ComposePromptInput,
        ) -> crate::plugin::ComposePromptResult {
            Default::default()
        }
        fn list_models(&self) -> crate::plugin::AsyncResult<crate::plugin::ListModelsResult> {
            Box::pin(async { Default::default() })
        }
        fn default_channel(&self) -> Channel {
            Channel::Json
        }
        fn ask_support(&self, _channel: Channel) -> AskSupport {
            match self.0.load(Ordering::SeqCst) {
                0 => AskSupport::Pending {
                    reason: "Still checking.",
                },
                1 => AskSupport::Supported,
                _ => AskSupport::Unsupported {
                    reason: "Can't ask.",
                },
            }
        }
    }

    #[tokio::test]
    async fn backend_reads_the_plugin_live_not_a_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let store_handle = StoreHandle::open(dir.path().join("test.db")).unwrap();
        // Inherited Ask: the level the probe's answer decides.
        store_handle
            .set_global_permission_level(PermissionLevel::Ask)
            .await
            .unwrap();
        let plugin = Arc::new(ProbePlugin(std::sync::atomic::AtomicU8::new(0)));
        let backend = SessionPermissionBackend {
            store_handle,
            session_id: "s1".into(),
            worktree_id: None,
            plugin: plugin.clone(),
        };
        // Still checking: fail closed, keep asking.
        assert_eq!(backend.live_level().await, PermissionLevel::Ask);
        // The probe settles on "can't ask": inherited Ask now runs Auto-approve
        // (the existing fallback); a snapshot taken at open would still say Ask.
        plugin.0.store(2, Ordering::SeqCst);
        assert_eq!(backend.live_level().await, PermissionLevel::AutoApprove);
        // And it settling on "can ask" keeps Ask.
        plugin.0.store(1, Ordering::SeqCst);
        assert_eq!(backend.live_level().await, PermissionLevel::Ask);
    }
}
