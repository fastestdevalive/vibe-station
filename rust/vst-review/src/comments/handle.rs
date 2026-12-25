//! The comment owner's handle: its state, clock, background loops and scope
//! names. What it does lives beside it (`threads`, `sends`, `sends_boot`,
//! `attach`, `pictures`, `terminal`, `reanchor`).
//!
//! Single writer of the comment tables (`vst-store` only owns the SQL).
//!
//! **Logging:** comment text, quotes and messages are never logged; only ids
//! and counts.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::task::JoinHandle;
use vst_artifacts::ArtifactsHandle;
use vst_store::StoreHandle;
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::Broadcaster;

use crate::clock::{format_iso, now_secs};

/// `comment-threads:changed` events of one scope are merged over this window.
pub const EVENT_COALESCE: Duration = Duration::from_millis(250);

/// Seconds since the Unix epoch; injectable for tests.
pub type NowSecs = Arc<dyn Fn() -> u64 + Send + Sync>;

pub(crate) struct Inner {
    pub(crate) store: StoreHandle,
    pub(crate) broadcaster: Broadcaster,
    pub(crate) artifacts: ArtifactsHandle,
    now: NowSecs,
    /// Coalesced `comment-threads:changed` (`thread_events.rs`).
    pub(crate) thread_events: crate::comments::thread_events::ThreadEvents,
    /// Bounded watcher + re-anchoring (`with_watcher`); `None` in tests that
    /// only exercise CRUD.
    pub(crate) watching: Option<crate::comments::reanchor::Watching>,
    /// Terminal delivery seam + observer bookkeeping (`terminal_sends.rs`).
    pub(crate) terminal: crate::comments::terminal_sends::TerminalState,
    /// The transcript seam (`turns.rs`); unset in tests that do not need it.
    pub(crate) turns: std::sync::OnceLock<crate::comments::turns::TurnReader>,
}

/// Handle to the comment owner. Clone is cheap.
#[derive(Clone)]
pub struct ReviewHandle(pub(crate) Arc<Inner>);

impl std::fmt::Debug for ReviewHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReviewHandle").finish_non_exhaustive()
    }
}

impl ReviewHandle {
    pub fn new(store: StoreHandle, broadcaster: Broadcaster, artifacts: ArtifactsHandle) -> Self {
        ReviewHandle(Arc::new(Inner {
            store,
            broadcaster,
            artifacts,
            now: Arc::new(now_secs),
            thread_events: Default::default(),
            watching: None,
            terminal: crate::comments::terminal_sends::TerminalState::default(),
            turns: Default::default(),
        }))
    }

    /// Attach the bounded path watcher and the scope resolver (roots of
    /// worktrees / projects): comments are then watched, re-anchored when their
    /// file or the git state changes, and purged with their scope. Also needed
    /// for pictures, artifact makers and source tags. Call before the handle is
    /// cloned or started.
    pub fn with_watcher(
        mut self,
        watcher: vst_fswatch::path_watcher::PathWatcher,
        resolver: Arc<dyn vst_artifacts::ScopeResolver>,
    ) -> Self {
        if let Some(inner) = Arc::get_mut(&mut self.0) {
            inner.watching = Some(crate::comments::reanchor::Watching::new(watcher, resolver));
        }
        self
    }

    /// Replace the clock (tests). Call before the handle is cloned or started.
    pub fn with_clock(mut self, now: NowSecs) -> Self {
        if let Some(inner) = Arc::get_mut(&mut self.0) {
            inner.now = now;
        }
        self
    }

    /// The background loops: re-anchoring (with a watcher) and the Terminal
    /// delivery events. Aborting the returned handle stops both.
    pub fn start(self: Arc<Self>) -> JoinHandle<()> {
        // Each loop is its own task, so a panic in one cannot end the other.
        let (a, b) = (self.clone(), self.clone());
        let tasks = vec![
            tokio::spawn(async move { a.run_reanchor().await }),
            tokio::spawn(async move { b.run_terminal_events().await }),
        ];
        tokio::spawn(async move {
            // Aborting the returned handle aborts every loop.
            let _abort = AbortAll(tasks.iter().map(JoinHandle::abort_handle).collect());
            for t in tasks {
                if let Err(e) = t.await {
                    if e.is_panic() {
                        tracing::error!("[vst] a comment background loop panicked: {e}");
                    }
                }
            }
        })
    }

    pub(crate) fn now_iso(&self) -> String {
        format_iso((self.0.now)())
    }

    /// The header name of a scope's messages (the branch, or the project folder
    /// name for direct sessions); `None` when the scope does not exist.
    pub async fn scope_label(&self, scope: &ScopeKey) -> Option<String> {
        match scope.scope_kind {
            ScopeKind::Project => {
                let p = self.0.store.get_project(&scope.scope_id).await?;
                Some(
                    Path::new(&p.absolute_path)
                        .file_name()
                        .map_or(p.prefix.clone(), |n| n.to_string_lossy().into_owned()),
                )
            }
            ScopeKind::Worktree => self
                .0
                .store
                .get_all_projects()
                .await
                .into_iter()
                .flat_map(|p| p.worktrees)
                .find(|w| w.id == scope.scope_id)
                .map(|w| w.branch),
            ScopeKind::Vibe => None,
        }
    }
}

/// Lock a std mutex, ignoring poison: one panicking task must not cascade into
/// every later user of the same state.
pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// A store read that falls back to its default on error, but says so.
pub(crate) fn or_warn<T: Default, E: std::fmt::Display>(r: Result<T, E>, what: &str) -> T {
    r.unwrap_or_else(|e| {
        tracing::warn!("[vst] {what} failed: {e}");
        T::default()
    })
}

struct AbortAll(Vec<tokio::task::AbortHandle>);

impl Drop for AbortAll {
    fn drop(&mut self) {
        for h in &self.0 {
            h.abort();
        }
    }
}

#[cfg(test)]
mod lock_tests {
    use super::lock;
    use std::sync::{Arc, Mutex};

    #[test]
    fn a_poisoned_lock_stays_usable() {
        let m = Arc::new(Mutex::new(1));
        let m2 = m.clone();
        let _ = std::thread::spawn(move || {
            let _g = m2.lock().unwrap();
            panic!("poison");
        })
        .join();
        assert!(m.is_poisoned());
        *lock(&m) += 1;
        assert_eq!(*lock(&m), 2);
    }
}
