//! `comment-threads:changed`: whole threads, merged per scope over
//! [`EVENT_COALESCE`]. Only ids are queued; the flush reads the threads as they
//! are then, one flush at a time, so a client never sees an older version after
//! a newer one.

use std::collections::{BTreeSet, HashMap};
use std::sync::Mutex;

use vst_store::comment_rows::ThreadRef;
use vst_types::artifacts::ScopeKey;
use vst_types::ServerEvent;

use crate::comments::handle::{lock, ReviewHandle, EVENT_COALESCE};

#[derive(Default)]
pub(crate) struct ThreadEvents {
    /// Changed thread ids per scope; an entry means a flush is scheduled.
    pending: Mutex<HashMap<ScopeKey, BTreeSet<String>>>,
    flushing: tokio::sync::Mutex<()>,
}

impl ReviewHandle {
    /// Queue changed or deleted threads for the next event of their scope.
    pub(crate) fn push_threads(&self, changed: &[ThreadRef]) {
        for t in changed {
            self.push_thread_ids(&t.scope, std::slice::from_ref(&t.id));
        }
    }

    pub(crate) fn push_thread_ids(&self, scope: &ScopeKey, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        let schedule = {
            let mut pending = lock(&self.0.thread_events.pending);
            let new = !pending.contains_key(scope);
            pending
                .entry(scope.clone())
                .or_default()
                .extend(ids.iter().cloned());
            new
        };
        if schedule {
            let (me, scope) = (self.clone(), scope.clone());
            tokio::spawn(async move {
                tokio::time::sleep(EVENT_COALESCE).await;
                me.flush_thread_scope(&scope).await;
            });
        }
    }

    async fn flush_thread_scope(&self, scope: &ScopeKey) {
        let _one = self.0.thread_events.flushing.lock().await;
        let Some(ids) = lock(&self.0.thread_events.pending).remove(scope) else {
            return;
        };
        let ids: Vec<String> = ids.into_iter().collect();
        let mut upserted = match self.0.store.get_comment_threads(ids.clone()).await {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!("[vst] comment event read failed: {e}");
                self.push_thread_ids(scope, &ids);
                return;
            }
        };
        let deleted: Vec<String> = ids
            .into_iter()
            .filter(|id| !upserted.iter().any(|t| &t.id == id))
            .collect();
        upserted.sort_by_key(|t| t.number);
        self.with_turns(&mut upserted).await;
        // The watched files follow the threads.
        if self.0.watching.is_some() {
            let (me, scope) = (self.clone(), scope.clone());
            tokio::spawn(async move { me.sync_watches(&scope).await });
        }
        self.0.broadcaster.send(ServerEvent::CommentThreadsChanged {
            scope_kind: scope.scope_kind,
            scope_id: scope.scope_id.clone(),
            upserted,
            deleted,
        });
    }

    /// Send every queued thread event now (tests; shutdown).
    pub async fn flush_thread_events(&self) {
        let scopes: Vec<ScopeKey> = lock(&self.0.thread_events.pending)
            .keys()
            .cloned()
            .collect();
        for s in scopes {
            self.flush_thread_scope(&s).await;
        }
    }
}
