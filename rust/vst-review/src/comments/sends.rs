//! The send verbs ([`CommentSends`]) and the session / scope lifecycle.
//!
//! Every verb runs as its own task, so a dropped request never leaves it half
//! done: a finish or cancel completes (and retries store errors), and a begin
//! whose caller went away is cancelled again.
//!
//! **Logging:** ids and counts only, never comment text.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use vst_store::comment_sends::{BeginSpec, SendReceiver, StoredSend};
use vst_types::artifacts::ScopeKey;
use vst_types::AsyncResult;
use vst_types::{BeginSend, CommentError, CommentSends, LifecycleState, SentComments, SessionType};

use crate::comments::attach::{all_receivable, is_rich_chat};
use crate::comments::handle::ReviewHandle;
use crate::comments::pictures::render_in;
use crate::comments::threads::internal;

/// Waits before the caller is told a finish / cancel failed.
const QUICK_RETRIES: [u64; 2] = [100, 500];
/// Waits of the background retry that follows (seconds).
const LATE_RETRIES: [u64; 6] = [2, 5, 15, 30, 60, 300];

/// Run `op`, retrying store errors. After the quick retries the error is
/// returned and the retrying goes on in the background.
pub(crate) async fn retrying<F, Fut>(what: &'static str, op: F) -> Result<(), CommentError>
where
    F: Fn() -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<(), CommentError>> + Send + 'static,
{
    let mut quick = QUICK_RETRIES.iter();
    loop {
        let error = match op().await {
            Err(CommentError::Internal(e)) => e,
            other => return other,
        };
        tracing::warn!("[vst] comment {what} failed: {error}");
        match quick.next() {
            Some(ms) => tokio::time::sleep(Duration::from_millis(*ms)).await,
            None => {
                tokio::spawn(async move {
                    for secs in LATE_RETRIES {
                        tokio::time::sleep(Duration::from_secs(secs)).await;
                        if !matches!(op().await, Err(CommentError::Internal(_))) {
                            return;
                        }
                    }
                    tracing::error!("[vst] comment {what} gave up; boot will settle it");
                });
                return Err(CommentError::Internal(error));
            }
        }
    }
}

/// A begin's answer on its way to the caller: dropped unread, it cancels the
/// send it made.
struct Undelivered {
    handle: ReviewHandle,
    send_id: Option<String>,
    result: Option<Result<SentComments, CommentError>>,
}

impl Undelivered {
    fn take(mut self) -> Result<SentComments, CommentError> {
        self.send_id = None;
        self.result
            .take()
            .unwrap_or_else(|| Err(CommentError::Unavailable))
    }
}

impl Drop for Undelivered {
    fn drop(&mut self) {
        if let Some(id) = self.send_id.take() {
            drop(self.handle.cancel_send(&id));
        }
    }
}

/// Spawn `work` now and hand back a future of its result.
fn spawned<T: Send + 'static>(
    work: impl Future<Output = T> + Send + 'static,
    lost: impl FnOnce() -> T + Send + 'static,
) -> AsyncResult<T> {
    let task = tokio::spawn(work);
    Box::pin(async move {
        match task.await {
            Ok(v) => v,
            Err(e) => {
                tracing::error!("[vst] a comment task failed: {e}");
                lost()
            }
        }
    })
}

fn lost_result() -> Result<(), CommentError> {
    Err(CommentError::Internal("comment task failed".into()))
}

impl ReviewHandle {
    async fn receiver_of(&self, session_id: &str) -> SendReceiver {
        match self.0.store.find_session(session_id).await {
            // Not created yet: a new session's first turn.
            None => SendReceiver::RichChat {
                allow_detached: true,
            },
            Some((_, s)) if s.r#type == SessionType::Agent && !is_rich_chat(&s) => {
                SendReceiver::Terminal
            }
            Some((_, s)) => SendReceiver::RichChat {
                allow_detached: matches!(
                    s.lifecycle.state,
                    LifecycleState::NotStarted | LifecycleState::Drafting
                ),
            },
        }
    }

    /// The comments a send holds, named for their scope.
    pub(crate) async fn named(&self, send: StoredSend) -> SentComments {
        SentComments {
            send_id: String::new(),
            scope_name: self.scope_label(&send.scope).await.unwrap_or_default(),
            items: send.items,
        }
    }

    pub(crate) async fn sent_comments(
        &self,
        send_id: &str,
    ) -> Result<Option<SentComments>, CommentError> {
        let Some(send) = self.0.store.comment_send(send_id).await.map_err(internal)? else {
            return Ok(None);
        };
        let mut comments = self.named(send).await;
        comments.send_id = send_id.to_string();
        Ok(Some(comments))
    }

    /// `true` in the pair when this call made the send.
    async fn begin(&self, req: &BeginSend) -> Result<(SentComments, bool), CommentError> {
        let name = self.require_comment_scope(&req.scope).await?;
        let spec = BeginSpec {
            send_id: req.send_id.clone(),
            scope: req.scope.clone(),
            session_id: req.session_id.clone(),
            thread_ids: req.thread_ids.clone(),
            receiver: self.receiver_of(&req.session_id).await,
        };
        let (pictures, send_id, max, label) = (
            self.picture_dir(&req.scope).await.ok(),
            req.send_id.clone(),
            req.max_bytes,
            name.clone(),
        );
        let check = Box::new(move |send: &StoredSend| {
            let comments = SentComments {
                send_id,
                scope_name: label,
                items: send.items.clone(),
            };
            let block = render_in(pictures.as_deref(), &comments);
            if block.len() > max {
                return Err(CommentError::TooLarge {
                    limit: u32::try_from(max).unwrap_or(u32::MAX),
                    unit: "bytes",
                });
            }
            Ok(())
        });
        let begun = self
            .0
            .store
            .begin_comment_send(spec, &self.now_iso(), check)
            .await
            .map_err(internal)??;
        self.push_threads(&begun.changed);
        let comments = SentComments {
            send_id: req.send_id.clone(),
            scope_name: name,
            items: begun.send.items,
        };
        Ok((comments, begun.newly))
    }

    async fn finish(
        &self,
        send_id: &str,
        session_id: &str,
        turn_id: Option<&str>,
    ) -> Result<(), CommentError> {
        let changed = self
            .0
            .store
            .finish_comment_send(send_id, session_id, turn_id, &self.now_iso())
            .await
            .map_err(internal)??;
        self.push_threads(&changed);
        Ok(())
    }

    /// Cancel, treating `gone` as unable to receive.
    async fn cancel(&self, send_id: &str, gone: Option<&str>) -> Result<(), CommentError> {
        let mut receivable = all_receivable(&self.0.store.get_all_projects().await);
        if let Some(id) = gone {
            receivable.remove(id);
        }
        let changed = self
            .0
            .store
            .cancel_comment_send(send_id, receivable, &self.now_iso())
            .await
            .map_err(internal)?;
        self.push_threads(&changed);
        Ok(())
    }

    async fn reattach(&self, old: &str, new: Option<String>) {
        match self.0.store.reattach_comment_drafts(old, new).await {
            Ok(changed) => self.push_threads(&changed),
            Err(e) => tracing::warn!("[vst] comment reattach failed: {e}"),
        }
    }

    /// Delete a gone scope's threads, messages and pictures.
    pub(crate) async fn purge_threads(&self, scope: &ScopeKey) {
        match self.0.store.purge_comment_threads(scope).await {
            Ok(ids) => self.push_thread_ids(scope, &ids),
            Err(e) => {
                tracing::warn!("[vst] comment thread purge failed: {e}");
                return;
            }
        }
        self.remove_scope_pictures(scope).await;
    }

    /// "Restore comments" on a sent turn: its still unanswered messages become
    /// drafts again. Returns `(restored, skipped)`.
    pub async fn restore_send_comments(&self, send_id: &str) -> Result<(u32, u32), CommentError> {
        let origin = self
            .0
            .store
            .comment_send_origin(send_id)
            .await
            .map_err(internal)?;
        let Some((scope, receiver)) = origin else {
            return Ok((0, 0));
        };
        let pick = self.scope_agents(&scope).await.pick(receiver.as_deref());
        let done = self
            .0
            .store
            .restore_comment_send(send_id, pick, &self.now_iso())
            .await
            .map_err(internal)?;
        self.push_threads(&done.changed);
        Ok((done.restored, done.skipped))
    }

    /// "Restore comments" on a card from before threads: new threads with drafts
    /// from its snapshot. Returns `(restored, skipped)`.
    pub async fn restore_review_card(
        &self,
        scope: &ScopeKey,
        record: vst_types::review_legacy::ReviewRecord,
    ) -> Result<(u32, u32), CommentError> {
        self.require_comment_scope(scope).await?;
        let total = u32::try_from(record.comments.len()).unwrap_or(u32::MAX);
        let pick = self.scope_agents(scope).await.pick(None);
        let (changed, created) = self
            .0
            .store
            .import_card_comments(scope, record.comments, pick, &self.now_iso())
            .await
            .map_err(internal)?;
        self.push_threads(&changed);
        // The snapshot says where the text was when the card was sent.
        self.mark_all_now(scope);
        Ok((created, total.saturating_sub(created)))
    }
}

impl CommentSends for ReviewHandle {
    fn begin_send(&self, req: BeginSend) -> AsyncResult<Result<SentComments, CommentError>> {
        let me = self.clone();
        let task = tokio::spawn(async move {
            let (result, send_id) = match me.begin(&req).await {
                Ok((c, newly)) => (Ok(c), newly.then_some(req.send_id)),
                Err(e) => (Err(e), None),
            };
            Undelivered {
                handle: me,
                send_id,
                result: Some(result),
            }
        });
        Box::pin(async move {
            match task.await {
                Ok(answer) => answer.take(),
                Err(e) => Err(internal(e)),
            }
        })
    }

    fn finish_send(
        &self,
        send_id: &str,
        session_id: &str,
        turn_id: Option<&str>,
    ) -> AsyncResult<Result<(), CommentError>> {
        let me = self.clone();
        let args = Arc::new((
            send_id.to_string(),
            session_id.to_string(),
            turn_id.map(str::to_string),
        ));
        spawned(
            retrying("finish", move || {
                let (me, args) = (me.clone(), args.clone());
                async move { me.finish(&args.0, &args.1, args.2.as_deref()).await }
            }),
            lost_result,
        )
    }

    fn cancel_send(&self, send_id: &str) -> AsyncResult<Result<(), CommentError>> {
        let me = self.clone();
        let id: Arc<str> = send_id.into();
        spawned(
            retrying("cancel", move || {
                let (me, id) = (me.clone(), id.clone());
                async move { me.cancel(&id, None).await }
            }),
            lost_result,
        )
    }

    fn turn_ended(&self, session_id: &str) -> AsyncResult<()> {
        let me = self.clone();
        let session = session_id.to_string();
        spawned(async move { me.push_turn_ended(&session).await }, || ())
    }

    fn move_send(&self, send_id: &str, session_id: &str) -> AsyncResult<()> {
        let me = self.clone();
        let (send_id, session_id) = (send_id.to_string(), session_id.to_string());
        spawned(
            async move {
                let receivable = all_receivable(&me.0.store.get_all_projects().await);
                let now = me.now_iso();
                match me
                    .0
                    .store
                    .move_comment_send(&send_id, &session_id, receivable, &now)
                    .await
                {
                    Ok(changed) => me.push_threads(&changed),
                    Err(e) => tracing::warn!("[vst] comment move failed: {e}"),
                }
            },
            || (),
        )
    }

    fn comments_of_send(&self, send_id: &str) -> AsyncResult<Option<SentComments>> {
        let me = self.clone();
        let send_id = send_id.to_string();
        Box::pin(async move {
            me.sent_comments(&send_id).await.unwrap_or_else(|e| {
                tracing::warn!("[vst] comment send read failed: {e}");
                None
            })
        })
    }

    fn render_block(&self, scope: &ScopeKey, comments: &SentComments) -> AsyncResult<String> {
        let (me, scope, comments) = (self.clone(), scope.clone(), comments.clone());
        Box::pin(async move { me.render_comments(&scope, &comments).await })
    }

    fn session_gone(&self, session_id: &str) -> AsyncResult<()> {
        let me = self.clone();
        let session = session_id.to_string();
        spawned(
            async move {
                let sends = me.0.store.sending_comment_sends(Some(&session)).await;
                match sends {
                    Ok(sends) => {
                        for send in sends {
                            let (me, gone) = (me.clone(), session.clone());
                            let id = send.send_id;
                            let _ = retrying("cancel", move || {
                                let (me, id, gone) = (me.clone(), id.clone(), gone.clone());
                                async move { me.cancel(&id, Some(&gone)).await }
                            })
                            .await;
                        }
                    }
                    Err(e) => tracing::warn!("[vst] listing sends of a session failed: {e}"),
                }
                me.reattach(&session, None).await;
            },
            || (),
        )
    }

    fn session_detached(&self, session_id: &str) -> AsyncResult<()> {
        let me = self.clone();
        let session = session_id.to_string();
        spawned(
            async move {
                me.reattach(&session, None).await;
                // A Terminal agent shows no turn state: drop it from open clients.
                me.push_turn_ended(&session).await;
            },
            || (),
        )
    }

    fn session_replaced(&self, old: &str, new: &str) -> AsyncResult<()> {
        let me = self.clone();
        let (old, new) = (old.to_string(), new.to_string());
        spawned(
            async move {
                let receivable = all_receivable(&me.0.store.get_all_projects().await);
                let new = receivable.contains(&new).then_some(new);
                me.reattach(&old, new).await;
            },
            || (),
        )
    }

    fn scope_gone(&self, scope: ScopeKey) -> AsyncResult<()> {
        let me = self.clone();
        spawned(async move { me.purge_threads(&scope).await }, || ())
    }
}

#[cfg(test)]
mod retry_tests {
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;

    use vst_types::CommentError;

    use super::retrying;

    #[tokio::test(start_paused = true)]
    async fn a_store_error_is_retried_until_it_passes() {
        let calls = Arc::new(AtomicU32::new(0));
        let c = calls.clone();
        let done = retrying("test", move || {
            let n = c.fetch_add(1, Ordering::SeqCst);
            async move {
                if n < 4 {
                    Err(CommentError::Internal("busy".into()))
                } else {
                    Ok(())
                }
            }
        })
        .await;
        assert!(done.is_err(), "the caller is told after the quick retries");
        while calls.load(Ordering::SeqCst) < 5 {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
    }
}
