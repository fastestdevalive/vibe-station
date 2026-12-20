//! In-memory ACP permission broker for a single `vst` session.
//!
//! Owns the pending approval requests for one session and decides every answer
//! according to `docs/AGENT-PERMISSIONS.md`. Free of ACP
//! transport and HTTP types.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};

use tokio::sync::{oneshot, watch};
use vst_types::{
    PendingPermission, PermissionAnswerChoice, PermissionLevel, PermissionPreview, ToolKind,
};

use crate::plugin::PermissionSwitch;

/// Live permission state & persistence seam for [`PermissionBroker`].
///
/// Production uses [`StoreHandle`] + `launch_decision(..., LaunchKind::Relaunch)`
/// so `live_level()` reflects `RunAutoApproveCannotAsk` as `AutoApprove`.
pub trait PermissionBackend: Send + Sync {
    /// Current runtime permission level (output of `launch_decision`, read live).
    fn live_level(&self) -> Pin<Box<dyn Future<Output = PermissionLevel> + Send + '_>>;

    /// Whether `kind` is currently remembered as allowed for this session.
    fn is_kind_allowed(&self, kind: ToolKind) -> Pin<Box<dyn Future<Output = bool> + Send + '_>>;

    /// Persist `kind` as allowed for this session.
    fn allow_kind(
        &self,
        kind: ToolKind,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>>;
}

/// Option kind offered on a `session/request_permission` request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BrokerOptionKind {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
}

/// One option offered by the harness on a permission request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrokerOption {
    pub option_id: String,
    pub kind: BrokerOptionKind,
}

/// Normalized input to [`PermissionBroker::register`].
#[derive(Clone, Debug)]
pub struct BrokerRequest {
    pub tool_call_id: String,
    pub kind: Option<ToolKind>,
    pub title: String,
    pub preview: Option<PermissionPreview>,
    pub options: Vec<BrokerOption>,
}

/// Outcome returned to the ACP `session/request_permission` responder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BrokerOutcome {
    Selected { option_id: String },
    Cancelled,
}

/// Result of registering a permission request with the broker.
pub enum HandleResult {
    /// Answered immediately (Auto-approve, or remembered kind on Ask).
    Immediate(BrokerOutcome),
    /// Queued as a pending card; wait on `rx` (or `responder.cancellation()`).
    Pending {
        request_id: String,
        rx: oneshot::Receiver<BrokerOutcome>,
    },
}

/// Errors returned by [`PermissionBroker::answer`].
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum BrokerError {
    #[error("permission request was already answered")]
    AlreadyAnswered,
    #[error("selected answer choice is not offered for this request")]
    ChoiceNotOffered,
}

/// Whether `kind` can be remembered with "Allow `<kind>` for this agent".
fn is_rememberable_kind(kind: ToolKind) -> bool {
    !matches!(kind, ToolKind::SwitchMode | ToolKind::Other)
}

// ---------------------------------------------------------------------------
// Decision table — kept in one place for auditability
// ---------------------------------------------------------------------------

/// Compute the answer buttons shown on an Ask approval card.
///
/// - `AllowOnce`: offered iff the harness offered `allow_once`.
/// - `AllowKind`: offered iff `AllowOnce` is offered and `kind` is rememberable.
/// - `Deny`: always offered.
fn compute_choices(
    kind: Option<ToolKind>,
    options: &[BrokerOption],
) -> Vec<PermissionAnswerChoice> {
    let has_allow_once = options
        .iter()
        .any(|o| o.kind == BrokerOptionKind::AllowOnce);
    let mut choices = Vec::new();
    if has_allow_once {
        choices.push(PermissionAnswerChoice::AllowOnce);
        if kind.is_some_and(is_rememberable_kind) {
            choices.push(PermissionAnswerChoice::AllowKind);
        }
    }
    choices.push(PermissionAnswerChoice::Deny);
    choices
}

/// Auto-approve decision table.
///
/// - `switch_mode`: `allow_always` first, then `allow_once`, else `Cancelled`.
/// - Any other kind: `allow_once` first, then `allow_always` (logging a warning
///   with option kinds only), else `Cancelled`.
pub fn decide_auto_answer(kind: Option<ToolKind>, options: &[BrokerOption]) -> BrokerOutcome {
    let find = |k: BrokerOptionKind| options.iter().find(|o| o.kind == k);
    let chosen = if kind == Some(ToolKind::SwitchMode) {
        find(BrokerOptionKind::AllowAlways).or_else(|| find(BrokerOptionKind::AllowOnce))
    } else {
        find(BrokerOptionKind::AllowOnce).or_else(|| {
            let fallback = find(BrokerOptionKind::AllowAlways);
            if fallback.is_some() {
                let kinds: Vec<_> = options.iter().map(|o| o.kind).collect();
                tracing::warn!(
                    ?kinds,
                    "permission request offered no allow_once; falling back to allow_always"
                );
            }
            fallback
        })
    };
    match chosen {
        Some(opt) => BrokerOutcome::Selected {
            option_id: opt.option_id.clone(),
        },
        None => BrokerOutcome::Cancelled,
    }
}

/// Ask-mode answer decision table.
///
/// On Ask we NEVER send `allow_always` or `reject_always`.
fn decide_ask_answer(
    choice: PermissionAnswerChoice,
    options: &[BrokerOption],
) -> Result<BrokerOutcome, BrokerError> {
    let find = |k: BrokerOptionKind| options.iter().find(|o| o.kind == k);
    match choice {
        PermissionAnswerChoice::AllowOnce | PermissionAnswerChoice::AllowKind => {
            let opt = find(BrokerOptionKind::AllowOnce).ok_or(BrokerError::ChoiceNotOffered)?;
            Ok(BrokerOutcome::Selected {
                option_id: opt.option_id.clone(),
            })
        }
        PermissionAnswerChoice::Deny => match find(BrokerOptionKind::RejectOnce) {
            Some(opt) => Ok(BrokerOutcome::Selected {
                option_id: opt.option_id.clone(),
            }),
            None => Ok(BrokerOutcome::Cancelled),
        },
    }
}

// ---------------------------------------------------------------------------
// Broker state
// ---------------------------------------------------------------------------

struct PendingEntry {
    card: PendingPermission,
    options: Vec<BrokerOption>,
    tx: oneshot::Sender<BrokerOutcome>,
}

struct BrokerInner {
    pending: VecDeque<PendingEntry>,
    tool_kinds: HashMap<String, ToolKind>,
}

/// Callback returning optional extra wording for a permission card.
pub type CardNoteFn = Arc<dyn Fn(Option<ToolKind>) -> Option<&'static str> + Send + Sync>;

/// Per-session permission broker.
#[derive(Clone)]
pub struct PermissionBroker {
    backend: Arc<dyn PermissionBackend>,
    permission_switch: PermissionSwitch,
    card_note: Option<CardNoteFn>,
    inner: Arc<Mutex<BrokerInner>>,
    activity_tx: Arc<watch::Sender<u64>>,
}

impl std::fmt::Debug for PermissionBroker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let pending = self
            .inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pending
            .len();
        f.debug_struct("PermissionBroker")
            .field("pending", &pending)
            .field("permission_switch", &self.permission_switch)
            .finish()
    }
}

impl PermissionBroker {
    pub fn new(backend: Arc<dyn PermissionBackend>, permission_switch: PermissionSwitch) -> Self {
        let (activity_tx, _) = watch::channel(0u64);
        Self {
            backend,
            permission_switch,
            card_note: None,
            inner: Arc::new(Mutex::new(BrokerInner {
                pending: VecDeque::new(),
                tool_kinds: HashMap::new(),
            })),
            activity_tx: Arc::new(activity_tx),
        }
    }

    pub fn with_card_note(mut self, card_note: CardNoteFn) -> Self {
        self.card_note = Some(card_note);
        self
    }

    pub fn permission_switch(&self) -> PermissionSwitch {
        self.permission_switch
    }

    /// Read the live runtime permission level (`launch_decision()` output).
    pub async fn live_level(&self) -> PermissionLevel {
        self.backend.live_level().await
    }

    /// Record a tool call's kind from a `tool_call` / `tool_call_update`
    /// notification so a subsequent permission request lacking `kind` can
    /// inherit it.
    pub fn record_tool_kind(&self, tool_call_id: &str, kind: ToolKind) {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        inner.tool_kinds.insert(tool_call_id.to_string(), kind);
    }

    pub fn clear_tool_kinds(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        inner.tool_kinds.clear();
    }

    /// Decide or enqueue one `session/request_permission` request.
    pub async fn register(&self, req: BrokerRequest) -> HandleResult {
        let kind = req.kind.or_else(|| {
            self.inner
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .tool_kinds
                .get(&req.tool_call_id)
                .copied()
        });

        let level = self.backend.live_level().await;
        if level == PermissionLevel::AutoApprove {
            return HandleResult::Immediate(decide_auto_answer(kind, &req.options));
        }

        // Ask mode: if kind is remembered and `allow_once` is offered, auto-allow
        // with `allow_once` without showing a card. If no `allow_once` is
        // offered, still show a card with no allow buttons.
        if let Some(k) = kind {
            if is_rememberable_kind(k) && self.backend.is_kind_allowed(k).await {
                if let Ok(outcome) =
                    decide_ask_answer(PermissionAnswerChoice::AllowOnce, &req.options)
                {
                    return HandleResult::Immediate(outcome);
                }
            }
        }

        let request_id = uuid::Uuid::new_v4().to_string();
        let choices = compute_choices(kind, &req.options);
        let note = self
            .card_note
            .as_ref()
            .and_then(|f| f(kind).map(str::to_string));
        let card = PendingPermission {
            id: request_id.clone(),
            tool_call_id: req.tool_call_id,
            kind,
            title: req.title,
            preview: req.preview,
            note,
            choices,
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        let (tx, rx) = oneshot::channel();
        {
            let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
            inner.pending.push_back(PendingEntry {
                card,
                options: req.options,
                tx,
            });
        }
        self.bump_activity();
        HandleResult::Pending { request_id, rx }
    }

    /// Answer a pending permission request as a human caller.
    ///
    /// Returns the answered card so callers can emit transcript lines or
    /// broadcast `session:permissions`. If `choice == AllowKind` and the
    /// request has a rememberable kind, persists it and also resolves any other
    /// queued requests of that same kind that offer `allow_once`.
    pub async fn answer(
        &self,
        request_id: &str,
        choice: PermissionAnswerChoice,
    ) -> Result<PendingPermission, BrokerError> {
        let (entry, outcome, kind_to_remember) = {
            let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
            let Some(pos) = inner.pending.iter().position(|e| e.card.id == request_id) else {
                return Err(BrokerError::AlreadyAnswered);
            };
            // Validate before removing so a rejected ChoiceNotOffered leaves
            // the card open.
            if !inner.pending[pos].card.choices.contains(&choice) {
                return Err(BrokerError::ChoiceNotOffered);
            }
            let outcome = decide_ask_answer(choice, &inner.pending[pos].options)?;
            let entry = inner.pending.remove(pos).expect("index checked above");
            let remember = if choice == PermissionAnswerChoice::AllowKind {
                entry.card.kind.filter(|k| is_rememberable_kind(*k))
            } else {
                None
            };
            (entry, outcome, remember)
        };

        // Persist the remembered kind BEFORE waking the agent: its next request
        // of that kind must already find it allowed, not race the write and pop
        // a duplicate card.
        if let Some(kind) = kind_to_remember {
            if let Err(e) = self.backend.allow_kind(kind).await {
                tracing::warn!(?kind, error = %e, "failed to persist allowed tool kind");
            }
        }
        let _ = entry.tx.send(outcome);
        if let Some(kind) = kind_to_remember {
            self.resolve_queued_for_kind(kind);
        }

        self.bump_activity();
        Ok(entry.card)
    }

    fn resolve_queued_for_kind(&self, kind: ToolKind) {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        let mut remaining = VecDeque::with_capacity(inner.pending.len());
        while let Some(entry) = inner.pending.pop_front() {
            if entry.card.kind == Some(kind) {
                if let Ok(outcome) =
                    decide_ask_answer(PermissionAnswerChoice::AllowOnce, &entry.options)
                {
                    let _ = entry.tx.send(outcome);
                    continue;
                }
            }
            remaining.push_back(entry);
        }
        inner.pending = remaining;
    }

    /// Withdraw a pending request when the harness sends `$/cancel_request`.
    /// Removes the card without answering the oneshot.
    pub fn withdraw(&self, request_id: &str) -> bool {
        let removed = {
            let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(pos) = inner.pending.iter().position(|e| e.card.id == request_id) {
                inner.pending.remove(pos);
                true
            } else {
                false
            }
        };
        if removed {
            self.bump_activity();
        }
        removed
    }

    /// Cancel all pending requests with `Cancelled` (Stop, dispose, crash).
    /// Panic-safe: recovers poisoned locks so it can run inside `Drop`.
    pub fn cancel_all(&self) -> usize {
        let drained: Vec<PendingEntry> = {
            let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
            inner.pending.drain(..).collect()
        };
        let count = drained.len();
        for entry in drained {
            let _ = entry.tx.send(BrokerOutcome::Cancelled);
        }
        if count > 0 {
            self.bump_activity();
        }
        count
    }

    /// Re-evaluate open cards after an agent-level Ask → Auto change.
    pub async fn re_evaluate_pending(&self) {
        if self.backend.live_level().await != PermissionLevel::AutoApprove {
            return;
        }
        let drained: Vec<PendingEntry> = {
            let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
            inner.pending.drain(..).collect()
        };
        let count = drained.len();
        for entry in drained {
            let outcome = decide_auto_answer(entry.card.kind, &entry.options);
            let _ = entry.tx.send(outcome);
        }
        if count > 0 {
            self.bump_activity();
        }
    }

    pub fn has_pending(&self) -> bool {
        !self
            .inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pending
            .is_empty()
    }

    pub fn pending_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pending
            .len()
    }

    /// Snapshot pending cards in oldest-first order.
    pub fn snapshot(&self) -> Vec<PendingPermission> {
        self.inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pending
            .iter()
            .map(|e| e.card.clone())
            .collect()
    }

    /// Watch channel that increments whenever pending requests change or are
    /// resolved, used to reset idle timers on the last answer.
    pub fn subscribe_activity(&self) -> watch::Receiver<u64> {
        self.activity_tx.subscribe()
    }

    fn bump_activity(&self) {
        self.activity_tx.send_modify(|v| *v = v.wrapping_add(1));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    struct FakeBackend {
        level: Mutex<PermissionLevel>,
        allowed: Mutex<HashSet<ToolKind>>,
    }

    impl FakeBackend {
        fn new(level: PermissionLevel) -> Arc<Self> {
            Arc::new(Self {
                level: Mutex::new(level),
                allowed: Mutex::new(HashSet::new()),
            })
        }

        fn set_level(&self, level: PermissionLevel) {
            *self.level.lock().unwrap() = level;
        }
    }

    impl PermissionBackend for FakeBackend {
        fn live_level(&self) -> Pin<Box<dyn Future<Output = PermissionLevel> + Send + '_>> {
            let level = *self.level.lock().unwrap();
            Box::pin(async move { level })
        }

        fn is_kind_allowed(
            &self,
            kind: ToolKind,
        ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
            let allowed = self.allowed.lock().unwrap().contains(&kind);
            Box::pin(async move { allowed })
        }

        fn allow_kind(
            &self,
            kind: ToolKind,
        ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
            self.allowed.lock().unwrap().insert(kind);
            Box::pin(async { Ok(()) })
        }
    }

    fn opts_all() -> Vec<BrokerOption> {
        vec![
            BrokerOption {
                option_id: "reject_once".into(),
                kind: BrokerOptionKind::RejectOnce,
            },
            BrokerOption {
                option_id: "allow_once".into(),
                kind: BrokerOptionKind::AllowOnce,
            },
            BrokerOption {
                option_id: "allow_always".into(),
                kind: BrokerOptionKind::AllowAlways,
            },
        ]
    }

    fn opts_allow_always_only() -> Vec<BrokerOption> {
        vec![
            BrokerOption {
                option_id: "reject_once".into(),
                kind: BrokerOptionKind::RejectOnce,
            },
            BrokerOption {
                option_id: "allow_always".into(),
                kind: BrokerOptionKind::AllowAlways,
            },
        ]
    }

    fn req(id: &str, kind: Option<ToolKind>, options: Vec<BrokerOption>) -> BrokerRequest {
        BrokerRequest {
            tool_call_id: id.into(),
            kind,
            title: "Run".into(),
            preview: None,
            options,
        }
    }

    #[test]
    fn decision_table_auto_and_ask() {
        // Auto: prefers allow_once, falls back to allow_always, switch_mode prefers allow_always.
        assert_eq!(
            decide_auto_answer(Some(ToolKind::Execute), &opts_all()),
            BrokerOutcome::Selected {
                option_id: "allow_once".into()
            }
        );
        assert_eq!(
            decide_auto_answer(Some(ToolKind::Execute), &opts_allow_always_only()),
            BrokerOutcome::Selected {
                option_id: "allow_always".into()
            }
        );
        assert_eq!(
            decide_auto_answer(Some(ToolKind::SwitchMode), &opts_all()),
            BrokerOutcome::Selected {
                option_id: "allow_always".into()
            }
        );
        assert_eq!(
            decide_auto_answer(Some(ToolKind::Execute), &[]),
            BrokerOutcome::Cancelled
        );

        // Choices computation: no allow_kind for switch_mode, other, None, or missing allow_once.
        assert_eq!(
            compute_choices(Some(ToolKind::Execute), &opts_all()),
            vec![
                PermissionAnswerChoice::AllowOnce,
                PermissionAnswerChoice::AllowKind,
                PermissionAnswerChoice::Deny,
            ]
        );
        assert_eq!(
            compute_choices(Some(ToolKind::SwitchMode), &opts_all()),
            vec![
                PermissionAnswerChoice::AllowOnce,
                PermissionAnswerChoice::Deny
            ]
        );
        assert_eq!(
            compute_choices(Some(ToolKind::Other), &opts_all()),
            vec![
                PermissionAnswerChoice::AllowOnce,
                PermissionAnswerChoice::Deny
            ]
        );
        assert_eq!(
            compute_choices(None, &opts_all()),
            vec![
                PermissionAnswerChoice::AllowOnce,
                PermissionAnswerChoice::Deny
            ]
        );
        assert_eq!(
            compute_choices(Some(ToolKind::Execute), &opts_allow_always_only()),
            vec![PermissionAnswerChoice::Deny]
        );

        // Ask: NEVER sends allow_always, even when only allow_always is offered.
        assert_eq!(
            decide_ask_answer(PermissionAnswerChoice::AllowOnce, &opts_all()),
            Ok(BrokerOutcome::Selected {
                option_id: "allow_once".into()
            })
        );
        assert_eq!(
            decide_ask_answer(PermissionAnswerChoice::AllowKind, &opts_all()),
            Ok(BrokerOutcome::Selected {
                option_id: "allow_once".into()
            })
        );
        assert_eq!(
            decide_ask_answer(PermissionAnswerChoice::AllowOnce, &opts_allow_always_only()),
            Err(BrokerError::ChoiceNotOffered)
        );
        assert_eq!(
            decide_ask_answer(PermissionAnswerChoice::Deny, &opts_all()),
            Ok(BrokerOutcome::Selected {
                option_id: "reject_once".into()
            })
        );
        assert_eq!(
            decide_ask_answer(PermissionAnswerChoice::Deny, &[]),
            Ok(BrokerOutcome::Cancelled)
        );
    }

    #[tokio::test]
    async fn broker_remembered_kind_queued_resolution_and_double_answer() {
        let backend = FakeBackend::new(PermissionLevel::Ask);
        let broker = PermissionBroker::new(backend.clone(), PermissionSwitch::Respawn);

        // Record kind from earlier tool_call; request arrives with kind: None.
        broker.record_tool_kind("tc-1", ToolKind::Execute);
        let HandleResult::Pending {
            request_id: id1,
            rx: rx1,
        } = broker.register(req("tc-1", None, opts_all())).await
        else {
            panic!("expected pending");
        };
        let HandleResult::Pending {
            request_id: _id2,
            rx: rx2,
        } = broker
            .register(req("tc-2", Some(ToolKind::Execute), opts_all()))
            .await
        else {
            panic!("expected pending");
        };
        // A third request of the same kind without allow_once must stay pending.
        let HandleResult::Pending {
            request_id: id3,
            rx: _rx3,
        } = broker
            .register(req(
                "tc-3",
                Some(ToolKind::Execute),
                opts_allow_always_only(),
            ))
            .await
        else {
            panic!("expected pending");
        };

        let snap = broker.snapshot();
        assert_eq!(snap.len(), 3);
        assert_eq!(snap[0].kind, Some(ToolKind::Execute));

        // Answer first with AllowKind: resolves id1 AND queued id2, leaves id3.
        broker
            .answer(&id1, PermissionAnswerChoice::AllowKind)
            .await
            .unwrap();
        assert_eq!(
            rx1.await.unwrap(),
            BrokerOutcome::Selected {
                option_id: "allow_once".into()
            }
        );
        assert_eq!(
            rx2.await.unwrap(),
            BrokerOutcome::Selected {
                option_id: "allow_once".into()
            }
        );
        assert_eq!(broker.snapshot().len(), 1);
        assert_eq!(broker.snapshot()[0].id, id3);

        // Second answer on id1 gets AlreadyAnswered.
        assert_eq!(
            broker.answer(&id1, PermissionAnswerChoice::Deny).await,
            Err(BrokerError::AlreadyAnswered)
        );

        // Subsequent Execute with allow_once is answered immediately without a card.
        let HandleResult::Immediate(outcome) = broker
            .register(req("tc-4", Some(ToolKind::Execute), opts_all()))
            .await
        else {
            panic!("expected immediate for remembered kind");
        };
        assert_eq!(
            outcome,
            BrokerOutcome::Selected {
                option_id: "allow_once".into()
            }
        );

        // Moving to Auto and re-evaluating resolves remaining id3 via Auto rules.
        backend.set_level(PermissionLevel::AutoApprove);
        broker.re_evaluate_pending().await;
        assert!(!broker.has_pending());
        assert_eq!(
            _rx3.await.unwrap(),
            BrokerOutcome::Selected {
                option_id: "allow_always".into()
            }
        );
    }
}
