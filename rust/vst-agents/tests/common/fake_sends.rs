//! A recording [`CommentSends`]: what the engine asked of the comments owner.

#![allow(dead_code)]

use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

use vst_types::artifacts::ScopeKey;
use vst_types::AsyncResult;
use vst_types::{BeginSend, CommentError, CommentSends, SentComments};

#[derive(Default)]
pub struct FakeSends {
    finished: Mutex<Vec<String>>,
    cancelled: Mutex<Vec<String>>,
    finish_gate: Mutex<Option<Arc<Notify>>>,
}

impl FakeSends {
    /// Make `finish_send` wait until the returned gate is notified.
    pub fn hold_finish(&self) -> Arc<Notify> {
        let gate = Arc::new(Notify::new());
        *self.finish_gate.lock().unwrap() = Some(gate.clone());
        gate
    }
    pub fn finished(&self) -> Vec<String> {
        self.finished.lock().unwrap().clone()
    }
    pub fn cancelled(&self) -> Vec<String> {
        let mut ids = self.cancelled.lock().unwrap().clone();
        ids.sort();
        ids.dedup();
        ids
    }
}

/// `items` as `SentComments` of one send.
pub fn comments(send_id: &str, texts: &[&str]) -> SentComments {
    let items: Vec<_> = texts
        .iter()
        .enumerate()
        .map(|(i, text)| {
            serde_json::json!({
                "threadId": format!("{send_id}-t{i}"), "messageId": format!("{send_id}-m{i}"),
                "number": i + 1, "key": "src/a.rs", "text": text,
                "target": { "kind": "text", "surface": "file", "path": "src/a.rs",
                    "pathKind": "repo", "quote": "let x = 1;", "prefix": "", "suffix": "",
                    "occurrence": 0 },
                "anchor": { "state": "anchored" }, "pictureId": null
            })
        })
        .collect();
    serde_json::from_value(
        serde_json::json!({ "sendId": send_id, "scopeName": "feat", "items": items }),
    )
    .unwrap()
}

impl CommentSends for FakeSends {
    fn begin_send(&self, _req: BeginSend) -> AsyncResult<Result<SentComments, CommentError>> {
        Box::pin(async { Err(CommentError::Unavailable) })
    }
    fn finish_send(
        &self,
        send_id: &str,
        _session_id: &str,
        _turn_id: Option<&str>,
    ) -> AsyncResult<Result<(), CommentError>> {
        self.finished.lock().unwrap().push(send_id.to_string());
        let gate = self.finish_gate.lock().unwrap().clone();
        Box::pin(async move {
            if let Some(gate) = gate {
                gate.notified().await;
            }
            Ok(())
        })
    }
    fn cancel_send(&self, send_id: &str) -> AsyncResult<Result<(), CommentError>> {
        self.cancelled.lock().unwrap().push(send_id.to_string());
        Box::pin(async { Ok(()) })
    }
    fn move_send(&self, _send_id: &str, _session_id: &str) -> AsyncResult<()> {
        Box::pin(async {})
    }
    fn comments_of_send(&self, _send_id: &str) -> AsyncResult<Option<SentComments>> {
        Box::pin(async { None })
    }
    fn render_block(&self, _scope: &ScopeKey, comments: &SentComments) -> AsyncResult<String> {
        let block = vst_types::comment_format::render_comment_block(comments, &|_| None);
        Box::pin(async move { block })
    }
    fn session_gone(&self, _session_id: &str) -> AsyncResult<()> {
        Box::pin(async {})
    }
    fn session_detached(&self, _session_id: &str) -> AsyncResult<()> {
        Box::pin(async {})
    }
    fn session_replaced(&self, _old: &str, _new: &str) -> AsyncResult<()> {
        Box::pin(async {})
    }
    fn scope_gone(&self, _scope: ScopeKey) -> AsyncResult<()> {
        Box::pin(async {})
    }
}
