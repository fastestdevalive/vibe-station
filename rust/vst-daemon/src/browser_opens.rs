//! Opens (`vst browser open`) that wait for a window to take them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::oneshot;
use vst_types::artifacts::ScopeKind;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::browser::BrowserOpen;
use vst_ws::broadcaster::WsHub;

/// How long an untaken `open` is kept.
const PENDING_OPEN_TTL: Duration = Duration::from_secs(10 * 60);
/// How long the create call waits for a window to take its `open`.
const OPEN_TAKE_WAIT: Duration = Duration::from_secs(2);

/// Scope kind, scope id and target kind.
type PendingKey = (&'static str, String, &'static str);

struct PendingOpen {
    at: Instant,
    open: BrowserOpen,
    taken: oneshot::Sender<()>,
}

/// The last `open` per scope and kind that no window has taken yet.
#[derive(Clone, Default)]
pub struct PendingBrowserOpens(Arc<Mutex<HashMap<PendingKey, PendingOpen>>>);

impl PendingBrowserOpens {
    /// Store, then broadcast, then wait for a window to take it. Returns
    /// whether it is still queued.
    pub(crate) async fn deliver(
        &self,
        hub: &WsHub,
        broadcaster: &Broadcaster,
        open: BrowserOpen,
    ) -> bool {
        let (tx, rx) = oneshot::channel();
        let key = (
            open.scope_kind.as_str(),
            open.scope_id.clone(),
            open.kind.as_str(),
        );
        self.0.lock().unwrap_or_else(|e| e.into_inner()).insert(
            key,
            PendingOpen {
                at: Instant::now(),
                open: open.clone(),
                taken: tx,
            },
        );
        if hub.connection_count() == 0 {
            return true;
        }
        broadcaster.send(ServerEvent::BrowserOpen(open));
        !matches!(tokio::time::timeout(OPEN_TAKE_WAIT, rx).await, Ok(Ok(())))
    }

    /// Remove and return the scope's pending opens, oldest first.
    pub fn take(&self, scope_kind: ScopeKind, scope_id: &str) -> Vec<BrowserOpen> {
        let mut taken = Vec::new();
        {
            let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
            pending.retain(|_, p| p.at.elapsed() < PENDING_OPEN_TTL);
            let keys: Vec<PendingKey> = pending
                .keys()
                .filter(|(kind, id, _)| *kind == scope_kind.as_str() && id == scope_id)
                .cloned()
                .collect();
            taken.extend(keys.iter().filter_map(|k| pending.remove(k)));
        }
        taken.sort_by_key(|p| p.at);
        taken
            .into_iter()
            .map(|p| {
                // The create call may have stopped waiting.
                let _ = p.taken.send(());
                p.open
            })
            .collect()
    }
}
