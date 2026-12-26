//! Revert and Undo through `SessionRoutes`, on a real folder: files, rows and
//! chat ids, the crash record, and when Undo ends.

mod clear_counter;
mod history_support;

use std::sync::atomic::Ordering;
use std::sync::Arc;

use clear_counter::ClearCounter;
use history_support::{chat_body, session_record, Env};
use tokio::sync::Notify;
use vst_agents::json_agent_chat::{enqueue_chat_turn, EnqueueChatTurnOpts};
use vst_checkpoints::CheckpointService;
use vst_routes::chat_history::ChatHistoryError;
use vst_routes::sessions::PatchSessionModeError;
use vst_store::checkpoints::{FileWrite, RevertRecord, RevertState};
use vst_types::rest::revert::{FileChoice, RevertBody, RevertResult, UndoBody};
use vst_types::rest::sessions::{InputBody, PatchSessionModeBody};
use vst_types::{ChatIds, LifecycleState, NormalizedEventKind};

/// `a.txt` was written by turn 1 and changed by turn 2.
struct Chat {
    env: Env,
    checkpoints: CheckpointService,
    cleared: Arc<ClearCounter>,
}

const SECOND: &str = "write a.txt two";

impl Chat {
    async fn new() -> Self {
        let mut service = None;
        let cleared = Arc::new(ClearCounter::default());
        let env = Env::with_setup(|routes, vst| {
            routes.json_registry.set_activity_sink(cleared.clone());
            let checkpoints = CheckpointService::new(routes.store.clone(), vst);
            routes
                .json_registry
                .set_turn_checkpoints(Arc::new(checkpoints.clone()));
            service = Some(checkpoints);
        })
        .await;
        env.send("write a.txt one").await;
        env.send(SECOND).await;
        Self {
            env,
            checkpoints: service.unwrap(),
            cleared,
        }
    }

    fn file(&self) -> String {
        std::fs::read_to_string(self.env.repo.path().join("a.txt")).unwrap()
    }

    fn write_file(&self, content: &str) {
        std::fs::write(self.env.repo.path().join("a.txt"), content).unwrap();
    }

    /// The request to revert the second message with every listed file ticked.
    async fn ticked(&self) -> RevertBody {
        let turn_id = self.env.turn_of(SECOND);
        let preview = self
            .env
            .routes
            .revert_preview(&self.checkpoints, "s1", &turn_id, None)
            .await
            .unwrap();
        RevertBody {
            turn_id,
            files: preview
                .files
                .into_iter()
                .map(|f| FileChoice {
                    path: f.path,
                    verdict: f.verdict,
                })
                .collect(),
            replaced_draft: None,
        }
    }

    async fn revert(&self, body: RevertBody) -> Result<RevertResult, ChatHistoryError> {
        self.env
            .routes
            .revert_session(&self.checkpoints, "s1", body, None)
            .await
    }

    async fn undo(&self) {
        let preview = self
            .env
            .routes
            .undo_preview(&self.checkpoints, "s1", None)
            .await
            .unwrap();
        let body = UndoBody {
            revert_id: preview.revert_id,
            files: preview
                .files
                .into_iter()
                .map(|f| FileChoice {
                    path: f.path,
                    verdict: f.verdict,
                })
                .collect(),
        };
        self.env
            .routes
            .undo_revert(&self.checkpoints, "s1", body, None)
            .await
            .unwrap();
    }

    async fn record(&self) -> Option<RevertRecord> {
        self.env.store.latest_revert("s1").await.unwrap()
    }

    fn has_card(&self) -> bool {
        self.env
            .agent
            .read_transcript()
            .iter()
            .any(|e| e.kind == NormalizedEventKind::Revert)
    }
}

const BOTH_TURNS: [&str; 4] = ["write a.txt one", "reply 1", SECOND, "reply 2"];
const FIRST_TURN: [&str; 2] = ["write a.txt one", "reply 1"];

#[tokio::test]
async fn revert_puts_the_file_back_and_undo_brings_it_again() {
    let chat = Chat::new().await;
    let old = chat.env.agent.chat_ids();

    let result = chat.revert(chat.ticked().await).await.unwrap();

    assert_eq!(result.files_reverted, 1);
    assert_eq!(result.message.text, SECOND);
    assert_eq!(chat.file(), "one");
    assert!(chat.has_card());
    assert_eq!(chat.env.texts(), FIRST_TURN);
    assert_eq!(chat.cleared.count(), 1);
    assert_eq!(
        chat.env.agent.get_meta().revert.unwrap().undo_revert_id,
        Some(result.revert_id)
    );

    chat.undo().await;

    assert_eq!(chat.cleared.count(), 2);
    assert_eq!(chat.file(), "two");
    assert!(!chat.has_card());
    assert_eq!(chat.env.texts(), BOTH_TURNS);
    assert_eq!(chat.env.agent.chat_ids(), old);
}

#[tokio::test]
async fn a_file_changed_after_the_preview_changes_nothing() {
    let chat = Chat::new().await;
    let old = chat.env.agent.chat_ids();
    let body = chat.ticked().await;
    chat.write_file("mine");

    let error = chat.revert(body).await.unwrap_err();

    assert!(matches!(&error, ChatHistoryError::PlanChanged(p) if p["files"].is_array()));
    assert_eq!(chat.file(), "mine");
    assert_eq!(chat.env.texts(), BOTH_TURNS);
    assert_eq!(chat.env.agent.chat_ids(), old);
    assert!(chat.record().await.is_none());
}

#[tokio::test]
async fn a_revert_refused_for_a_late_edit_keeps_that_edit() {
    let chat = Chat::new().await;
    let body = chat.ticked().await;
    // The user undoes the agent's change by hand while the harness forks.
    *chat.env.plugin.fork_writes.lock().unwrap() = Some(("a.txt".into(), "one".into()));

    let error = chat.revert(body).await.unwrap_err();

    assert!(matches!(&error, ChatHistoryError::PlanChanged(_)));
    assert_eq!(chat.file(), "one");
    assert!(chat.record().await.is_none());
}

#[tokio::test]
async fn an_unreadable_transcript_leaves_an_undo_unfinished() {
    let chat = Chat::new().await;
    chat.revert(chat.ticked().await).await.unwrap();
    let preview = chat
        .env
        .routes
        .undo_preview(&chat.checkpoints, "s1", None)
        .await
        .unwrap();
    let body = UndoBody {
        revert_id: preview.revert_id,
        files: vec![],
    };
    chat.env.agent.fail_store_opens_for_test();

    let error = chat
        .env
        .routes
        .undo_revert(&chat.checkpoints, "s1", body, None)
        .await;

    assert!(error.is_err());
    assert_eq!(chat.record().await.unwrap().state, RevertState::Undoing);
}

/// Put the record back to `state`, as a crash would have left it, and boot.
async fn settle_from(chat: &Chat, record: &RevertRecord, state: RevertState, ids: &ChatIds) {
    let mut crashed = record.clone();
    crashed.state = state;
    chat.env.store.save_revert(&crashed, "").await.unwrap();
    chat.env.agent.swap_chat_ids(ids).await.unwrap();
    chat.env.routes.settle_reverts(&chat.checkpoints).await;
}

fn reversed(writes: &[FileWrite]) -> Vec<FileWrite> {
    writes
        .iter()
        .map(|w| FileWrite {
            path: w.path.clone(),
            from: w.to.clone(),
            to: w.from.clone(),
        })
        .collect()
}

#[tokio::test]
async fn settle_leaves_all_old_or_all_new() {
    let chat = Chat::new().await;
    chat.revert(chat.ticked().await).await.unwrap();
    let mut record = chat.record().await.unwrap();
    record.undo_files = reversed(&record.files);
    let (old, new) = (record.old_chat.clone(), record.new_chat.clone());
    let state = || async { chat.record().await.map(|r| r.state) };

    // Reverted, then crashed before the chat ids were swapped.
    for _ in 0..2 {
        settle_from(&chat, &record, RevertState::Applying, &old).await;
        assert_eq!(
            (chat.file(), chat.env.agent.chat_ids()),
            ("one".into(), new.clone())
        );
        assert_eq!(chat.env.texts(), FIRST_TURN);
        assert_eq!(state().await, Some(RevertState::Active));
    }
    // Undo wrote its files and crashed before its commit.
    for _ in 0..2 {
        chat.write_file("two");
        settle_from(&chat, &record, RevertState::Undoing, &new).await;
        assert_eq!(
            (chat.file(), chat.env.agent.chat_ids()),
            ("one".into(), new.clone())
        );
        assert_eq!(state().await, Some(RevertState::Active));
    }
    // Undo committed, then crashed before the chat ids were swapped back.
    chat.undo().await;
    for _ in 0..2 {
        settle_from(&chat, &record, RevertState::Undoing, &new).await;
        assert_eq!(
            (chat.file(), chat.env.agent.chat_ids()),
            ("two".into(), old.clone())
        );
        assert_eq!(chat.env.texts(), BOTH_TURNS);
        assert_eq!(state().await, Some(RevertState::Undone));
    }
    // A Revert wrote its files and crashed before its commit.
    for _ in 0..2 {
        chat.write_file("one");
        settle_from(&chat, &record, RevertState::Applying, &old).await;
        assert_eq!(
            (chat.file(), chat.env.agent.chat_ids()),
            ("two".into(), old.clone())
        );
        assert_eq!(chat.env.texts(), BOTH_TURNS);
        assert_eq!(state().await, None);
    }
}

#[tokio::test]
async fn refusals_change_nothing() {
    let chat = Chat::new().await;
    let body = chat.ticked().await;
    let refused = |error: ChatHistoryError| (error.status(), error.code());

    chat.env.plugin.fork_fails.store(true, Ordering::SeqCst);
    let error = chat.revert(body.clone()).await.unwrap_err();
    assert_eq!(refused(error), (502, "fork_failed"));
    assert_eq!(chat.file(), "two");
    assert_eq!(chat.env.texts(), BOTH_TURNS);
    assert!(chat.record().await.is_none());

    chat.env.agent.enqueue("block".into(), vec![], None);
    let error = chat.revert(body.clone()).await.unwrap_err();
    assert_eq!(refused(error), (409, "agent_busy"));
    let error = chat
        .env
        .routes
        .revert_preview(&chat.checkpoints, "s1", &body.turn_id, None)
        .await
        .unwrap_err();
    assert_eq!(refused(error), (409, "agent_busy"));
    chat.env.agent.stop_active_turn(None);
    chat.env.settle().await;

    let mut child = session_record("s2");
    child.parent_session_id = Some("s1".into());
    child.lifecycle.state = LifecycleState::Working;
    chat.env
        .store
        .mutate_project("p1", move |p| {
            p.direct_sessions.push(child);
            Ok(p.clone())
        })
        .await
        .unwrap();
    let error = chat.revert(body.clone()).await.unwrap_err();
    assert_eq!(refused(error), (409, "tasks_running"));

    chat.env
        .store
        .mutate_project("p1", |p| {
            p.direct_sessions[0].archived_at = Some("2026-01-01T00:00:00.000Z".into());
            Ok(p.clone())
        })
        .await
        .unwrap();
    let error = chat.revert(body).await.unwrap_err();
    assert_eq!(refused(error), (409, "archived"));
}

async fn switch_mode(env: &Env) -> Result<(), PatchSessionModeError> {
    let body = PatchSessionModeBody {
        mode_id: Some("my-mode".into()),
    };
    env.routes.patch_session_mode("s1", body).await.map(|_| ())
}

#[tokio::test]
async fn a_user_send_ends_undo_and_a_scheduled_one_does_not() {
    let chat = Chat::new().await;
    chat.revert(chat.ticked().await).await.unwrap();
    let state = || async { chat.record().await.unwrap().state };
    assert!(matches!(
        switch_mode(&chat.env).await,
        Err(PatchSessionModeError::UndoAvailable)
    ));

    // What the scheduler calls.
    enqueue_chat_turn(
        EnqueueChatTurnOpts {
            session_id: "s1".into(),
            message: "scheduled".into(),
            attachments: vec![],
            mentions: vec![],
            daemon_port: 0,
            steer: Some(false),
            send_now: false,
            silent: false,
            comments: None,
            client_message_id: None,
            store: chat.env.store.clone(),
            broadcaster: chat.env.routes.broadcaster.clone(),
        },
        &chat.env.routes.json_registry,
    )
    .await
    .unwrap();
    chat.env.settle().await;
    assert_eq!(state().await, RevertState::Active);

    chat.env.send("over chat").await;
    assert_eq!(state().await, RevertState::Expired);
    switch_mode(&chat.env).await.unwrap();

    let turn_id = chat.env.turn_of("over chat");
    let body = RevertBody {
        turn_id,
        files: vec![],
        replaced_draft: None,
    };
    chat.revert(body).await.unwrap();
    assert_eq!(state().await, RevertState::Active);
    let input = InputBody {
        data: "over send".into(),
        attachment_ids: None,
        queue: Some(true),
        send_enter: None,
    };
    chat.env.routes.send_session("s1", input).await.unwrap();
    chat.env.settle().await;
    assert_eq!(state().await, RevertState::Expired);
}

#[tokio::test]
async fn a_send_during_a_revert_runs_after_it_on_the_new_chat() {
    let chat = Chat::new().await;
    let body = chat.ticked().await;
    let (entered, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    *chat.env.plugin.fork_gate.lock().unwrap() = Some((entered.clone(), release.clone()));
    let (routes, checkpoints) = (chat.env.routes.clone(), chat.checkpoints.clone());
    let revert =
        tokio::spawn(async move { routes.revert_session(&checkpoints, "s1", body, None).await });
    entered.notified().await;

    let routes = chat.env.routes.clone();
    let send = tokio::spawn(async move { routes.chat_session("s1", chat_body("next")).await });
    tokio::task::yield_now().await;
    assert!(!send.is_finished(), "the send waits for the revert");
    release.notify_one();
    revert.await.unwrap().unwrap();
    send.await.unwrap().unwrap();
    chat.env.settle().await;

    assert_eq!(
        chat.env.agent.chat_ids().acp_session_id.as_deref(),
        Some("forked-chat")
    );
    assert_eq!(chat.env.texts()[2..], ["next", "reply 3"]);
    assert_eq!(chat.record().await.unwrap().state, RevertState::Expired);
}
