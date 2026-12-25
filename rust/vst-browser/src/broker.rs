//! Command broker — correlates a REST `POST /api/browser/command` request with
//! the WS `ServerEvent::BrowserCommand` broadcast and the UI's follow-up
//! `POST /api/browser/command-result`.
//!
//! Also tracks which connection has focused which in-app browser pane (fed by
//! `ClientMessage::BrowserPaneFocus` through the daemon's `BrowserFocusHook`)
//! so commands without an explicit `targetId` go to the most recently focused
//! live pane in the requested scope.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Mutex;
use std::time::Duration;

use tokio::sync::{oneshot, watch};
use uuid::Uuid;
use vst_types::artifacts::ScopeKind;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::browser::{
    BrowserCommandRequest, BrowserCommandResponse, BrowserCommandResultRequest,
};
use vst_types::ws::BrowserFocusUpdate;

/// Default time a command waits for `POST /api/browser/command-result`.
pub const DEFAULT_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
/// Extra grace on top of a `wait` command's own `timeoutMs`.
const WAIT_GRACE_MS: u64 = 1_000;

/// Why a command could not be completed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BrokerError {
    /// No open/focused browser pane matched the request (HTTP 409).
    NoBrowserPane,
    /// The request named a `targetId` that does not exist (HTTP 404).
    UnknownTarget(String),
    /// The focused pane did not answer in time (HTTP 504).
    Timeout,
    /// The broker has no broadcaster wired (embedded/test use only).
    NoBroadcaster,
}

impl fmt::Display for BrokerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BrokerError::NoBrowserPane => write!(f, "no browser pane is open"),
            BrokerError::UnknownTarget(id) => write!(f, "no browser target {id}"),
            BrokerError::Timeout => write!(f, "browser command timed out"),
            BrokerError::NoBroadcaster => write!(f, "browser command broadcaster is unavailable"),
        }
    }
}

impl std::error::Error for BrokerError {}

/// A command waiting for the result of the connection it was sent to.
struct Pending {
    conn_id: String,
    result: oneshot::Sender<BrowserCommandResultRequest>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FocusEntry {
    scope_kind: ScopeKind,
    scope_id: String,
    seq: u64,
}

#[derive(Default)]
struct FocusState {
    active_targets: HashSet<String>,
    /// Key: `(connection id, target id)`.
    entries: HashMap<(String, String), FocusEntry>,
    seq: u64,
}

impl FocusState {
    /// The newest entry that passes `wanted`, as `(connection, target, entry)`.
    fn latest(
        &self,
        wanted: impl Fn(&str, &FocusEntry) -> bool,
    ) -> Option<(&str, &str, &FocusEntry)> {
        self.entries
            .iter()
            .filter(|((_, target), entry)| wanted(target, entry))
            .max_by_key(|(_, entry)| entry.seq)
            .map(|((conn, target), entry)| (conn.as_str(), target.as_str(), entry))
    }

    /// Where a command goes: `(connection, target)`.
    fn resolve(&self, req: &BrowserCommandRequest) -> Result<(String, String), BrokerError> {
        let found = match &req.target_id {
            Some(id) if !self.active_targets.contains(id) => {
                return Err(BrokerError::UnknownTarget(id.clone()));
            }
            Some(id) => self.latest(|target, _| target == id),
            None => self.latest(|_, entry| {
                req.scope_kind.map_or(true, |k| entry.scope_kind == k)
                    && req.scope_id.as_ref().map_or(true, |i| &entry.scope_id == i)
            }),
        };
        found
            .map(|(conn, target, _)| (conn.to_string(), target.to_string()))
            .ok_or(BrokerError::NoBrowserPane)
    }
}

/// Shared command broker + focus tracker. Cheap to clone (wraps an `Arc`-like
/// handle through [`CommandBroker`] usage inside `Arc`).
pub struct CommandBroker {
    broadcaster: Mutex<Option<Broadcaster>>,
    pending: Mutex<HashMap<String, Pending>>,
    focus: Mutex<FocusState>,
    /// `FocusState::seq`, published whenever a pane is focused.
    focus_seq: watch::Sender<u64>,
    timeout: Mutex<Duration>,
}

impl Default for CommandBroker {
    fn default() -> Self {
        Self::new()
    }
}

impl CommandBroker {
    pub fn new() -> Self {
        Self {
            broadcaster: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            focus: Mutex::new(FocusState::default()),
            focus_seq: watch::Sender::new(0),
            timeout: Mutex::new(DEFAULT_COMMAND_TIMEOUT),
        }
    }

    pub fn with_broadcaster(broadcaster: Broadcaster) -> Self {
        let broker = Self::new();
        broker.set_broadcaster(broadcaster);
        broker
    }

    pub fn set_timeout(&self, timeout: Duration) {
        *self.timeout.lock().unwrap_or_else(|e| e.into_inner()) = timeout;
    }

    pub fn set_broadcaster(&self, broadcaster: Broadcaster) {
        *self.broadcaster.lock().unwrap_or_else(|e| e.into_inner()) = Some(broadcaster);
    }

    /// Register a live target. Focus updates for unknown targets are ignored.
    pub fn register_target(&self, target_id: &str) {
        self.focus
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_targets
            .insert(target_id.to_string());
    }

    /// Unregister a removed target and drop any focus entries pointing at it.
    pub fn unregister_target(&self, target_id: &str) {
        let mut f = self.focus.lock().unwrap_or_else(|e| e.into_inner());
        f.active_targets.remove(target_id);
        f.entries.retain(|(_, target), _| target != target_id);
    }

    /// Apply one `BrowserPaneFocus` message (or a disconnect clear).
    pub fn update_focus(&self, conn_id: Option<String>, update: BrowserFocusUpdate) {
        let conn = conn_id.unwrap_or_default();
        // A keepalive only refreshes the idle timer (handled by the registry).
        if update.keepalive {
            return;
        }
        let mut f = self.focus.lock().unwrap_or_else(|e| e.into_inner());
        if !update.active && update.target_id.is_empty() {
            self.drop_connection(&mut f, &conn);
            return;
        }
        if !f.active_targets.contains(&update.target_id) {
            return;
        }
        let key = (conn, update.target_id);
        if update.active {
            f.seq = f.seq.saturating_add(1);
            let seq = f.seq;
            f.entries.insert(
                key,
                FocusEntry {
                    scope_kind: update.scope_kind,
                    scope_id: update.scope_id,
                    seq,
                },
            );
            self.focus_seq.send_replace(seq);
        } else {
            f.entries.remove(&key);
        }
    }

    /// Forget a gone connection and fail the commands it was running. Called
    /// with the focus lock held (lock order: focus, then pending).
    fn drop_connection(&self, focus: &mut FocusState, conn: &str) {
        focus.entries.retain(|(c, _), _| c != conn);
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, p| p.conn_id != conn);
    }

    /// The `(connection id, target id)` a request should route to: the window
    /// that focused it last, for the named `targetId` or for the scope.
    pub fn resolve_target(
        &self,
        req: &BrowserCommandRequest,
    ) -> Result<(String, String), BrokerError> {
        self.focus
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .resolve(req)
    }

    /// The most recently focused live target, if any.
    pub fn focused_target(&self) -> Option<(String, ScopeKind, String)> {
        self.focus
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .latest(|_, _| true)
            .map(|(_, target, e)| (target.to_string(), e.scope_kind, e.scope_id.clone()))
    }

    /// Sequence number of the latest pane focus.
    pub fn focus_seq(&self) -> u64 {
        *self.focus_seq.borrow()
    }

    /// Changes on every pane focus.
    pub fn focus_changes(&self) -> watch::Receiver<u64> {
        self.focus_seq.subscribe()
    }

    /// Targets focused in the scope after `seq`.
    pub fn focused_since(&self, seq: u64, scope_kind: ScopeKind, scope_id: &str) -> Vec<String> {
        self.focus
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .iter()
            .filter(|(_, e)| e.seq > seq && e.scope_kind == scope_kind && e.scope_id == scope_id)
            .map(|((_, target), _)| target.clone())
            .collect()
    }

    pub fn pending_count(&self) -> usize {
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    /// Send one command to one window and wait for it to post the result.
    pub async fn send(
        &self,
        req: BrowserCommandRequest,
    ) -> Result<BrowserCommandResponse, BrokerError> {
        let broadcaster = {
            let guard = self.broadcaster.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        let request_id = Uuid::new_v4().to_string();
        let command = req.command.command_name().to_string();
        let args = req.command.command_args();
        let timeout = match req.command.requested_timeout_ms() {
            Some(ms) => Duration::from_millis(ms.saturating_add(WAIT_GRACE_MS)),
            None => *self.timeout.lock().unwrap_or_else(|e| e.into_inner()),
        };
        let (tx, rx) = oneshot::channel();
        // Registered under the focus lock, so a disconnect cannot slip between.
        let (conn_id, target_id, broadcaster) = {
            let focus = self.focus.lock().unwrap_or_else(|e| e.into_inner());
            let (conn_id, target_id) = focus.resolve(&req)?;
            let Some(broadcaster) = broadcaster else {
                return Err(BrokerError::NoBroadcaster);
            };
            self.pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(
                    request_id.clone(),
                    Pending {
                        conn_id: conn_id.clone(),
                        result: tx,
                    },
                );
            (conn_id, target_id, broadcaster)
        };
        broadcaster.send(ServerEvent::BrowserCommand {
            conn_id,
            request_id: request_id.clone(),
            target_id,
            command,
            args,
        });
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => Ok(BrowserCommandResponse {
                request_id,
                ok: result.ok,
                data: result.data,
                error: result.error,
            }),
            // The sender is only dropped when its connection goes away.
            Ok(Err(_)) => Err(BrokerError::NoBrowserPane),
            Err(_) => {
                self.pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&request_id);
                Err(BrokerError::Timeout)
            }
        }
    }

    /// Complete a pending command from `POST /api/browser/command-result`.
    /// Returns whether a matching waiter existed.
    pub fn complete_result(&self, result: BrowserCommandResultRequest) -> bool {
        let pending = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&result.request_id);
        match pending {
            Some(p) => p.result.send(result).is_ok(),
            None => false,
        }
    }
}
