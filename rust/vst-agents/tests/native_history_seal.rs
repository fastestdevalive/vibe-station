//! The json→tty seal after a failed import: only an importer that opts into
//! `retry_failed_import_before_seal` may hold it back.

mod common;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use tokio_util::sync::CancellationToken;
use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_agents::native_history_importer::{
    NativeHistoryChange, NativeHistoryImporter, NativeImportRequest, NativeImportResult,
    SealNativeHistory,
};
use vst_agents::plugin::{
    AgentPlugin, AsyncResult, ComposePromptInput, ComposePromptResult, LaunchConfig,
    ListModelsResult, PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_types::NormalizedEvent;

static SEALS: AtomicUsize = AtomicUsize::new(0);

fn seal(_req: &NativeImportRequest, _recent: &[NormalizedEvent]) -> Option<String> {
    SEALS.fetch_add(1, Ordering::SeqCst);
    None
}

/// Like grok: seals with the transcript, and its import can fail.
struct FailingImporter;

impl NativeHistoryImporter for FailingImporter {
    fn cli(&self) -> &'static str {
        "fake"
    }
    fn import(&self, _req: &NativeImportRequest) -> NativeImportResult {
        NativeImportResult {
            events: Vec::new(),
            next_watermark: String::new(),
        }
    }
    fn read_history(&self, _req: &NativeImportRequest) -> Option<NativeHistoryChange> {
        None
    }
    fn seal_with_transcript(&self) -> Option<SealNativeHistory> {
        Some(seal)
    }
}

struct FakePlugin;

impl AgentPlugin for FakePlugin {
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
    fn native_history_importer(&self) -> Option<&'static dyn NativeHistoryImporter> {
        Some(&FailingImporter)
    }
    fn run_turn(
        &self,
        _input: TurnInput,
        _ctx: TurnContext,
        _cancel: CancellationToken,
    ) -> tokio::sync::mpsc::UnboundedReceiver<NormalizedEvent> {
        tokio::sync::mpsc::unbounded_channel().1
    }
}

#[tokio::test]
#[allow(clippy::await_holding_lock)] // the home override must outlive the awaits
async fn a_failed_import_does_not_skip_another_clis_seal() {
    let tmp = tempfile::tempdir().unwrap();
    let _guard = vst_agents::home::with_home(tmp.path().join("home"));
    let mut record = common::make_session("sess-fake-seal");
    record.agent_chat_id = Some("chat".into());
    let (tx, _rx) = tokio::sync::broadcast::channel(8);
    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(common::make_project("p1")),
        worktree: None,
        session: record,
        plugin: Arc::new(FakePlugin),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Grok,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle: vst_store::StoreHandle::open(tmp.path().join("test.db")).unwrap(),
        broadcaster: vst_types::Broadcaster(tx),
    });

    assert!(session.import_native_history().await.is_none());
    session.seal_native_watermark().await;
    assert_eq!(SEALS.load(Ordering::SeqCst), 1);
}
