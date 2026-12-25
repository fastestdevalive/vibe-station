//! The CLI's at-rest history: import on tty→json, seal on json→tty.

use std::path::PathBuf;

use vst_store::transcript::{ImportOutcome, NativeSkipSpan};
use vst_types::NormalizedEventKind;

use super::{provider_str, JsonAgentSession};
use crate::native_history_importer::NativeHistoryImporter;

impl JsonAgentSession {
    /// Backfill terminal-phase turns from the CLI's native store on tty→json toggle.
    pub async fn import_native_history(&self) -> Option<ImportOutcome> {
        let (agent_chat_id, cwd) = {
            let s = self.0.state.lock().unwrap();
            (s.session.agent_chat_id.clone()?, self.0.cwd.clone())
        };

        let importer = self.0.plugin.native_history_importer()?;
        self.close_left_open_span(importer);
        self.run_native_import(importer, agent_chat_id, cwd).await
    }

    async fn run_native_import(
        &self,
        importer: &'static dyn NativeHistoryImporter,
        agent_chat_id: String,
        cwd: PathBuf,
    ) -> Option<ImportOutcome> {
        let outcome = self
            .apply_native_history(importer, agent_chat_id, cwd)
            .await;
        // A failed import must hold the next seal back (see below). Persisted:
        // this object may not survive until then.
        if importer.retry_failed_import_before_seal() {
            let failed = outcome.is_none();
            self.with_store(
                |st| {
                    let skip = failed.then(|| st.get_native_import_retry().unwrap_or_default());
                    st.set_native_import_retry(skip.as_deref());
                },
                (),
            );
        }
        outcome
    }

    /// Call before a Rich Chat turn reaches the agent. While a retry is owed,
    /// whatever the store gains from here on is already in Rich Chat.
    pub(super) fn mark_rich_chat_start(&self) {
        let Some(importer) = self.0.plugin.native_history_importer() else {
            return;
        };
        if !importer.retry_failed_import_before_seal() {
            return;
        }
        self.with_store(
            |st| {
                let Some(mut skip) = st.get_native_import_retry() else {
                    return;
                };
                if skip.last().is_some_and(|span| span.to.is_none()) {
                    return;
                }
                if let Some(from) = importer.position_now() {
                    skip.push(NativeSkipSpan { from, to: None });
                    st.set_native_import_retry(Some(&skip));
                }
            },
            (),
        );
    }

    /// A span still open when Terminal turns are about to be imported was
    /// never closed on leaving Rich Chat. Left open it would swallow them, so
    /// end it at the last row an agent turn wrote. Status and plan rows don't
    /// count: they can be written after the terminal turns. With no such row the
    /// span is dropped, as a duplicate is better than a lost turn.
    fn close_left_open_span(&self, importer: &dyn NativeHistoryImporter) {
        use NormalizedEventKind::{Result, Text, Thinking, ToolResult, ToolUse, User};
        self.with_store(
            |st| {
                let Some(mut skip) = st.get_native_import_retry() else {
                    return;
                };
                let mut span = match skip.pop() {
                    Some(span) if span.to.is_none() => span,
                    _ => return,
                };
                span.to = st
                    .read_last(1024)
                    .iter()
                    .rev()
                    .find(|ev| {
                        matches!(
                            ev.kind,
                            User | Text | Thinking | ToolUse | ToolResult | Result
                        ) && ev.cancelled != Some(true)
                            && ev.silent != Some(true)
                    })
                    .and_then(|ev| importer.position_of(&ev.ts));
                if span.to.is_some() {
                    skip.push(span);
                }
                st.set_native_import_retry(Some(&skip));
            },
            (),
        );
    }

    /// Close the open span on leaving Rich Chat with the retry still owed, so
    /// later terminal turns are imported.
    fn mark_rich_chat_end(&self, importer: &dyn NativeHistoryImporter) {
        self.with_store(
            |st| {
                let Some(mut skip) = st.get_native_import_retry() else {
                    return;
                };
                if let Some(span) = skip.last_mut().filter(|span| span.to.is_none()) {
                    span.to = importer.position_now();
                    st.set_native_import_retry(Some(&skip));
                }
            },
            (),
        );
    }

    async fn apply_native_history(
        &self,
        importer: &'static dyn NativeHistoryImporter,
        agent_chat_id: String,
        cwd: PathBuf,
    ) -> Option<ImportOutcome> {
        let cli = provider_str(self.0.cli);

        let (watermark, retry) = self.with_store(
            |st| (st.get_native_watermark(), st.get_native_import_retry()),
            (None, None),
        );
        let session_id = self.0.state.lock().unwrap().session.id.clone();

        let req = crate::native_history_importer::NativeImportRequest {
            session_id,
            agent_chat_id,
            cwd: cwd.display().to_string(),
            watermark: watermark.as_ref().map(|w| w.cursor.clone()),
            // The account's own store, never the daemon env (Decision 6).
            account_dir: self.account_dir(),
        };
        let result = tokio::task::spawn_blocking(move || match retry {
            Some(skip) => importer.read_history_skipping(&req, &skip),
            None => importer.read_history(&req),
        })
        .await
        .ok()??;

        let next_watermark = result.result.next_watermark;
        let events = result.result.events;

        let opts = vst_store::transcript::ImportOptions {
            cli: cli.clone(),
            cursor: next_watermark,
        };
        let outcome = self.with_store(
            |st| {
                if st.get_native_watermark() != watermark {
                    return None;
                }
                st.import_reconciled_transaction(
                    events,
                    opts,
                    &result.superseded_turn_ids,
                    result.dedupe_content,
                )
            },
            None,
        )?;
        // Rebuild meta so status bar reflects backfilled context.
        self.rebuild_meta_from_transcript();
        // Imported turns have no checkpoint: they move what can be reverted.
        self.refresh_revert_meta().await;
        self.emit_meta();
        Some(outcome)
    }

    /// Seal the native watermark at the CURRENT end of the CLI's store, without
    /// importing (Decision 9). Called on json→tty BEFORE `release()` (which
    /// latches the store, so persists are no-ops after it) so the Rich-Chat
    /// turns `omp acp` already wrote never re-import on the next tty→json.
    ///
    /// If the last import failed and the importer asks for it
    /// (`retry_failed_import_before_seal`), it is retried first and nothing is
    /// sealed unless it succeeds: the missed terminal turns are still unsealed.
    /// No-op when there is no importer, no chat id, or the CLI's
    /// `current_cursor()` returns `None` (store unreadable / missing).
    pub async fn seal_native_watermark(&self) {
        // Chat id: the native id (`agent_chat_id`) else the ACP id; none → no-op.
        let (agent_chat_id, cwd) = {
            let s = self.0.state.lock().unwrap();
            let id = s
                .session
                .agent_chat_id
                .clone()
                .or_else(|| s.session.acp_session_id.clone());
            let Some(agent_chat_id) = id else { return };
            (agent_chat_id, self.0.cwd.clone())
        };

        let importer = match self.0.plugin.native_history_importer() {
            Some(i) => i,
            None => return,
        };

        if importer.retry_failed_import_before_seal()
            && self
                .with_store(|st| st.get_native_import_retry(), None)
                .is_some()
            && self
                .run_native_import(importer, agent_chat_id.clone(), cwd.clone())
                .await
                .is_none()
        {
            self.mark_rich_chat_end(importer);
            return;
        }

        let seal = importer.seal_with_transcript();
        let (watermark, recent_turns) = self.with_store(
            |st| (st.get_native_watermark(), seal.map(|_| st.read_last(1024))),
            (None, None),
        );
        let session_id = self.0.state.lock().unwrap().session.id.clone();
        let req = crate::native_history_importer::NativeImportRequest {
            session_id,
            agent_chat_id,
            cwd: cwd.display().to_string(),
            watermark: watermark.as_ref().map(|w| w.cursor.clone()),
            account_dir: self.account_dir(),
        };

        let cursor = tokio::task::spawn_blocking(move || match (seal, recent_turns) {
            (Some(seal), Some(turns)) => seal(&req, &turns),
            _ => importer.current_cursor(&req),
        })
        .await;
        if let Ok(Some(cursor)) = cursor {
            let cli = provider_str(self.0.cli);
            self.with_store(
                |st| {
                    if st.get_native_watermark() == watermark {
                        st.set_native_watermark(&cli, &cursor);
                    }
                },
                (),
            );
        }
    }
}
