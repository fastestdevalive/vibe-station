//! A failed OpenCode import and the retry it owes: what Rich Chat wrote in the
//! meantime is not imported twice, and the debt outlives the session object.

mod common;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde_json::json;
use tokio_util::sync::CancellationToken;
use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_agents::native_history_importer::NativeHistoryImporter;
use vst_agents::opencode_import::{create_opencode_history_importer, OpencodeHistoryImporter};
use vst_agents::plugin::{
    AgentPlugin, AsyncResult, ComposePromptInput, ComposePromptResult, LaunchConfig,
    ListModelsResult, PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_types::{NormalizedEvent, NormalizedEventKind};

/// The store the fake agent writes its own copy of a Rich Chat prompt into.
struct Plugin(&'static OpencodeHistoryImporter, PathBuf);

impl AgentPlugin for Plugin {
    fn name(&self) -> &str {
        "fake"
    }
    fn default_model(&self) -> &str {
        "fake"
    }
    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "fake"
    }
    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::Inline
    }
    fn get_launch_command(&self, _cfg: &LaunchConfig) -> Vec<String> {
        Vec::new()
    }
    fn get_environment(&self, _cfg: &LaunchConfig) -> BTreeMap<String, String> {
        BTreeMap::new()
    }
    fn get_ready_signal(&self) -> ReadySignal {
        ReadySignal {
            sentinel: None,
            fallback_ms: 0,
        }
    }
    fn compose_launch_prompt(&self, _input: ComposePromptInput) -> ComposePromptResult {
        ComposePromptResult::default()
    }
    fn default_channel(&self) -> vst_types::Channel {
        vst_types::Channel::Json
    }
    fn list_models(&self) -> AsyncResult<ListModelsResult> {
        Box::pin(async { ListModelsResult::default() })
    }
    fn supports_acp(&self) -> bool {
        true
    }
    fn native_history_importer(&self) -> Option<&'static dyn NativeHistoryImporter> {
        Some(self.0)
    }
    fn run_turn(
        &self,
        _input: TurnInput,
        _ctx: TurnContext,
        _cancel: CancellationToken,
    ) -> tokio::sync::mpsc::UnboundedReceiver<NormalizedEvent> {
        // What the agent stored differs from the Rich Chat row.
        insert_user_message(&self.1, 1, now_ms(), "look at this\n\n[Attached: a.png]");
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let _ = tx.send(NormalizedEvent {
            kind: NormalizedEventKind::Text,
            text: Some("ok".into()),
            ts: vst_agents::util::now_iso_8601(),
            ..Default::default()
        });
        rx
    }
}

/// An OpenCode store that reads fail on while it is moved aside.
struct Store {
    path: PathBuf,
    aside: PathBuf,
    importer: &'static OpencodeHistoryImporter,
}

impl Store {
    fn new(dir: &Path) -> Self {
        let path = dir.join("opencode.db");
        let aside = dir.join("aside.db");
        Connection::open(&aside)
            .unwrap()
            .execute_batch(
                "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT,
                     seq INTEGER, time_created INTEGER, data TEXT);",
            )
            .unwrap();
        let importer = Box::leak(Box::new(create_opencode_history_importer(Some(
            path.display().to_string(),
        ))));
        Self {
            path,
            aside,
            importer,
        }
    }

    fn user_message(&self, seq: i64, at_ms: i64, text: &str) {
        insert_user_message(&self.aside, seq, at_ms, text);
    }

    fn make_readable(&self) {
        std::fs::rename(&self.aside, &self.path).unwrap();
    }

    fn session(&self, tmp: &Path) -> JsonAgentSession {
        let mut record = common::make_session("sess-retry");
        record.agent_chat_id = Some("chat".into());
        let (tx, _rx) = tokio::sync::broadcast::channel(64);
        JsonAgentSession::new(JsonAgentSessionOptions {
            home: vst_types::SessionHome::Project(common::make_project("p1")),
            worktree: None,
            session: record,
            plugin: Arc::new(Plugin(self.importer, self.aside.clone())),
            daemon_port: 0,
            cli: vst_types::NormalizedEventProvider::Opencode,
            model: None,
            mode_id: None,
            mode_name: None,
            store_handle: vst_store::StoreHandle::open(tmp.join("test.db")).unwrap(),
            broadcaster: vst_types::Broadcaster(tx),
        })
    }
}

fn insert_user_message(db: &Path, seq: i64, at_ms: i64, text: &str) {
    Connection::open(db)
        .unwrap()
        .execute(
            "INSERT INTO session_message VALUES (?1, 'chat', 'user', ?2, ?3, ?4)",
            params![
                format!("m{seq}"),
                seq,
                at_ms,
                json!({ "text": text }).to_string()
            ],
        )
        .unwrap();
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn user_texts(session: &JsonAgentSession) -> Vec<String> {
    session
        .read_transcript()
        .into_iter()
        .filter(|e| e.kind == NormalizedEventKind::User)
        .filter_map(|e| e.text)
        .collect()
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // the home override must outlive the awaits
async fn a_retried_import_leaves_out_what_rich_chat_wrote() {
    let tmp = tempfile::tempdir().unwrap();
    let _guard = vst_agents::home::with_home(tmp.path().join("home"));
    let store = Store::new(tmp.path());
    store.user_message(0, 1000, "typed in terminal");
    let session = store.session(tmp.path());

    assert!(session.import_native_history().await.is_none());
    session.enqueue("look at this".into(), Vec::new(), None, None);
    session.settled().await;
    // Leaving Rich Chat with the store still unreadable, then more terminal work.
    session.seal_native_watermark().await;
    store.user_message(2, now_ms() + 60_000, "back in terminal");
    store.make_readable();
    assert!(session.import_native_history().await.is_some());

    assert_eq!(
        user_texts(&session),
        ["look at this", "typed in terminal", "back in terminal"]
    );
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn an_owed_retry_survives_a_new_session_object() {
    let tmp = tempfile::tempdir().unwrap();
    let _guard = vst_agents::home::with_home(tmp.path().join("home"));
    let store = Store::new(tmp.path());
    store.user_message(0, 1000, "typed in terminal");

    let before_restart = store.session(tmp.path());
    assert!(before_restart.import_native_history().await.is_none());
    drop(before_restart);
    store.make_readable();
    let session = store.session(tmp.path());
    session.seal_native_watermark().await;

    assert_eq!(user_texts(&session), ["typed in terminal"]);
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn a_span_left_open_does_not_swallow_later_terminal_turns() {
    let tmp = tempfile::tempdir().unwrap();
    let _guard = vst_agents::home::with_home(tmp.path().join("home"));
    let store = Store::new(tmp.path());
    store.user_message(0, 1000, "typed in terminal");
    let session = store.session(tmp.path());

    assert!(session.import_native_history().await.is_none());
    session.enqueue("look at this".into(), Vec::new(), None, None);
    session.settled().await;
    // Rich Chat is left without a seal.
    store.user_message(2, now_ms() + 60_000, "back in terminal");
    store.make_readable();
    assert!(session.import_native_history().await.is_some());

    assert_eq!(
        user_texts(&session),
        ["look at this", "typed in terminal", "back in terminal"]
    );
}
