//! Comments through the schedule routes and the Terminal delivery owner:
//! scheduling with comments (size check, cancel / dismiss / retry), channel flips
//! and reset around waiting rows, session delete. Real `ReviewHandle`, delivery
//! owner, resolver and store; the pane is scripted.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tempfile::tempdir;
use vst_agents::home::with_home;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_proc::tmux::{PaneFlags, Tmux};
use vst_review::{PaneIo, ReviewHandle, TerminalWiring};
use vst_routes::sessions::SessionRoutes;
use vst_routes::terminal_delivery::{build_terminal_delivery, target_resolver};
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::events::Broadcaster;
use vst_types::rest::comment_threads::CreateCommentThreadBody;
use vst_types::rest::sessions::CreateScheduledMessageBody;
use vst_types::rest::terminal_deliveries::CreateTerminalDeliveryBody;
use vst_types::terminal_delivery::PaneSnapshot;
use vst_types::{
    Channel, LifecycleState, MessageState, ProjectRecord, SessionLifecycle, SessionNameSource,
    SessionRecord, SessionType,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

const FUTURE: &str = "2099-01-01T00:00:00Z";
const NOW: &str = "2026-01-01T00:00:00Z";

// ── scripted pane ───────────────────────────────────────────────────────────

struct FakePane {
    ready: Mutex<bool>,
    pastes: Mutex<Vec<String>>,
}

impl PaneIo for FakePane {
    fn list_session_names(&self) -> Option<HashSet<String>> {
        Some(["vst-s1", "vst-s2"].into_iter().map(String::from).collect())
    }
    fn pane_flags(&self, _: &str) -> Option<PaneFlags> {
        Some(PaneFlags {
            in_mode: false,
            dead: false,
        })
    }
    fn capture(&self, _: &str) -> Result<PaneSnapshot, String> {
        if *self.ready.lock().unwrap() && self.pastes.lock().unwrap().is_empty() {
            return Ok(PaneSnapshot {
                text: "welcome\n──────────\n❯ \n──────────\nfooter".into(),
                cursor_x: 2,
                cursor_y: 2,
            });
        }
        Ok(PaneSnapshot {
            text: "starting up".into(),
            cursor_x: 0,
            cursor_y: 0,
        })
    }
    fn cancel_mode(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn paste(&self, _: &str, _: &str, text: &str, _: bool) -> Result<(), String> {
        self.pastes.lock().unwrap().push(text.to_string());
        Ok(())
    }
    fn send_enter(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

// ── fixtures ────────────────────────────────────────────────────────────────

fn session(id: &str, channel: Channel) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        home: vst_types::HomeId::Project("p1".into()),
        is_main: false,
        sort_order: 1.0,
        r#type: SessionType::Agent,
        mode_id: Some("m-claude".into()),
        mode_icon: None,
        account_id: None,
        name: Some("Agent".into()),
        name_source: Some(SessionNameSource::Auto),
        tmux_name: format!("vst-{id}"),
        use_tmux: channel == Channel::Tmux,
        channel: Some(channel),
        lifecycle: SessionLifecycle {
            state: LifecycleState::Working,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00.000Z".into(),
        },
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        pinned_at: None,
        initial_prompt: None,
        draft_prompt: None,
        draft_config: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        dir: String::new(),
        cli: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
    }
}

fn project() -> ProjectRecord {
    ProjectRecord {
        id: "p1".into(),
        absolute_path: "/repos/p1".into(),
        prefix: "vs".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![session("s1", Channel::Tmux), session("s2", Channel::Json)],
        direct_session_seq: Some(1),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    }
}

fn write_modes(home: &std::path::Path) {
    let dir = home.join(".vibe-station");
    std::fs::create_dir_all(&dir).unwrap();
    let mode = serde_json::json!({
        "id": "m-claude", "name": "m-claude", "cli": "claude", "context": "",
        "createdAt": "2026-01-01T00:00:00.000Z", "model": null, "icon": "claude",
    });
    std::fs::write(
        dir.join("modes.json"),
        serde_json::json!([mode]).to_string(),
    )
    .unwrap();
}

struct Env {
    _home: tempfile::TempDir,
    _guard: vst_agents::home::HomeGuard,
    _dir: tempfile::TempDir,
    store: StoreHandle,
    review: ReviewHandle,
    routes: SessionRoutes,
    pane: Arc<FakePane>,
    scope: ScopeKey,
    socket: String,
}

impl Drop for Env {
    fn drop(&mut self) {
        self.routes.terminal_delivery.shutdown();
        Tmux::with_socket(&self.socket).kill_server();
    }
}

async fn env() -> Env {
    let home = tempdir().unwrap();
    write_modes(home.path());
    let guard = with_home(home.path().to_path_buf());
    let dir = tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    store.add_project(project()).await.unwrap();
    let bc = Broadcaster::new(256);
    let artifacts = vst_artifacts::ArtifactsHandle::new(
        store.clone(),
        bc.clone(),
        Arc::new(vst_artifacts::StoreResolver::new(
            store.clone(),
            home.path().join(".vibe-station"),
        )),
    );
    let review = ReviewHandle::new(store.clone(), bc.clone(), artifacts);
    let pane = Arc::new(FakePane {
        ready: Mutex::new(false),
        pastes: Mutex::new(vec![]),
    });
    let delivery = build_terminal_delivery(
        store.clone(),
        bc.clone(),
        pane.clone(),
        Some(review.terminal_observer()),
    )
    .with_paste_body(review.paste_body());
    review.attach_terminal(TerminalWiring {
        delivery: delivery.clone(),
        resolver: target_resolver(store.clone()),
    });
    let socket = format!(
        "vst-rt-test-{}-{}",
        std::process::id(),
        dir.path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .replace('.', "")
    );
    let routes = SessionRoutes {
        store: store.clone(),
        broadcaster: bc.clone(),
        json_registry: Arc::new(JsonAgentRegistry::new()),
        live: Default::default(),
        tmux: Tmux::with_socket(&socket),
        daemon_port: 3999,
        json_unsupported: Arc::new(|_| None),
        attachment_registry: AttachmentRegistry::new(),
        model_catalog: Default::default(),
        handoff_timeout: Duration::from_secs(120),
        reset_cancels: Default::default(),
        terminal_delivery: delivery,

        accounts: None,
    };
    routes
        .json_registry
        .set_comment_sends(Arc::new(review.clone()));
    Env {
        _home: home,
        _guard: guard,
        _dir: dir,
        store,
        review,
        routes,
        pane,
        scope: ScopeKey::project("p1"),
        socket,
    }
}

impl Env {
    /// A draft comment; `big` makes its block about 8 KB.
    async fn comment(&self, id: &str, big: bool) {
        let text = if big {
            "t".repeat(8192)
        } else {
            format!("text of {id}")
        };
        self.review
            .create_comment_thread(
                &self.scope,
                CreateCommentThreadBody {
                    id: id.into(),
                    target: serde_json::from_value(serde_json::json!({
                        "kind": "text", "surface": "file", "path": "src/f.rs",
                        "pathKind": "repo", "quote": format!("quote of {id}"),
                        "prefix": "", "suffix": "", "occurrence": 0
                    }))
                    .unwrap(),
                    text,
                    picture_id: None,
                    opened_by: None,
                    attach: true,
                    number: None,
                },
            )
            .await
            .unwrap();
    }

    async fn big_comments(&self) -> Vec<String> {
        let ids: Vec<String> = (0..5).map(|i| format!("big{i}")).collect();
        for id in &ids {
            self.comment(id, true).await;
        }
        ids
    }

    async fn state(&self, id: &str) -> MessageState {
        self.review.comment_thread(id).await.unwrap().messages[0].state
    }

    async fn wait_state(&self, id: &str, want: MessageState) {
        let start = std::time::Instant::now();
        while self.state(id).await != want {
            assert!(
                start.elapsed() < Duration::from_secs(15),
                "{id} never became {want:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn row(&self, id: &str) -> Option<vst_types::rest::sessions::ScheduledMessageRow> {
        self.store.get_scheduled_message(id).await.unwrap()
    }

    async fn wait_row(&self, id: &str, status: &str) {
        let start = std::time::Instant::now();
        loop {
            match self.row(id).await {
                None if status == "gone" => return,
                Some(r) if r.status == status => return,
                _ => {}
            }
            assert!(
                start.elapsed() < Duration::from_secs(15),
                "row {id} never {status}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn schedule(&self, session: &str, message: &str, ids: &[&str]) -> String {
        self.routes
            .schedule_create(session, body(message, ids))
            .await
            .unwrap()
            .id
    }

    async fn claim_and_fire(&self, id: &str, session: &str) {
        let row = self
            .store
            .claim_scheduled_message(id, session, NOW)
            .await
            .unwrap()
            .unwrap();
        self.routes.terminal_delivery.fire(row).await;
    }

    async fn send_now(&self, id: &str, comment: &str) {
        self.review
            .send_terminal(
                &self.scope,
                CreateTerminalDeliveryBody {
                    terminal_delivery_id: id.into(),
                    session_id: "s1".into(),
                    thread_ids: vec![comment.into()],
                    message: None,
                },
            )
            .await
            .unwrap();
    }

    async fn flip(&self, id: &str, channel: Channel) {
        let id = id.to_string();
        self.store
            .mutate_project("p1", move |p| {
                for s in &mut p.direct_sessions {
                    if s.id == id {
                        s.channel = Some(channel);
                        s.use_tmux = channel == Channel::Tmux;
                    }
                }
                Ok(p.clone())
            })
            .await
            .unwrap();
    }
}

fn body(message: &str, ids: &[&str]) -> CreateScheduledMessageBody {
    CreateScheduledMessageBody {
        message: message.into(),
        attachment_ids: vec![],
        fire_at: FUTURE.into(),
        thread_ids: ids.iter().map(|s| s.to_string()).collect(),
    }
}

// ── Schedule routes ─────────────────────────────────────────────────────────

#[tokio::test]
async fn a_schedule_with_comments_only_holds_them_and_cancel_returns_them() {
    let e = env().await;
    e.comment("c1", false).await;
    let id = e.schedule("s2", "", &["c1"]).await;
    let row = e.row(&id).await.unwrap();
    assert!(row.with_comments);
    assert_eq!(row.message, "", "text is the user's message only");
    assert_eq!(e.state("c1").await, MessageState::Sending);

    e.routes.schedule_cancel("s2", &id).await.unwrap();
    assert_eq!(e.state("c1").await, MessageState::Draft);
    assert!(e.row(&id).await.is_none());

    let err = e
        .routes
        .schedule_create("s2", body("", &[]))
        .await
        .unwrap_err();
    assert_eq!(err.code(), "BAD_REQUEST");
}

#[tokio::test]
async fn dismissing_a_failed_row_returns_the_drafts() {
    let e = env().await;
    e.comment("c1", false).await;
    let id = e.schedule("s2", "note", &["c1"]).await;
    e.store
        .claim_scheduled_message(&id, "s2", NOW)
        .await
        .unwrap()
        .unwrap();
    e.store
        .mark_scheduled_message_failed(&id, "boom", None, NOW)
        .await
        .unwrap();
    assert_eq!(e.state("c1").await, MessageState::Sending);
    e.routes.schedule_dismiss("s2", &id).await.unwrap();
    assert_eq!(e.state("c1").await, MessageState::Draft);
}

#[tokio::test]
async fn a_terminal_schedule_over_32_kb_is_refused_and_holds_nothing() {
    let e = env().await;
    let ids = e.big_comments().await;
    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    let err = e
        .routes
        .schedule_create("s1", body("", &refs))
        .await
        .unwrap_err();
    assert_eq!(err.code(), "comments_too_large", "{err:?}");
    assert_eq!(e.state("big0").await, MessageState::Draft);
    assert!(e
        .store
        .list_pending_scheduled_messages("s1")
        .await
        .unwrap()
        .is_empty());
    // The same comments are fine for a Rich Chat schedule (128 KB cap).
    e.schedule("s2", "", &refs).await;
}

#[tokio::test]
async fn a_fired_terminal_schedule_pastes_the_block_and_marks_it_sent() {
    let e = env().await;
    e.comment("c1", false).await;
    let id = e.schedule("s1", "later", &["c1"]).await;
    *e.pane.ready.lock().unwrap() = true;
    e.claim_and_fire(&id, "s1").await;
    e.wait_state("c1", MessageState::Sent).await;
    let pastes = e.pane.pastes.lock().unwrap().clone();
    assert_eq!(pastes.len(), 1);
    assert!(
        pastes[0].starts_with("later\n\nReview comments (1)"),
        "{pastes:?}"
    );
}

// ── Channel flips, reset, delete ────────────────────────────────────────────

#[tokio::test]
async fn a_channel_flip_fails_a_waiting_immediate_send_and_returns_the_draft() {
    let e = env().await;
    e.comment("c1", false).await;
    e.send_now("td-1", "c1").await;
    assert_eq!(e.state("c1").await, MessageState::Sending);
    e.flip("s1", Channel::Json).await;
    e.wait_state("c1", MessageState::Draft).await;
    e.wait_row("td-1", "gone").await;
    assert!(e.pane.pastes.lock().unwrap().is_empty());
    assert!(
        e.routes.json_registry.get("s1").is_none(),
        "no turn was enqueued"
    );
}

#[tokio::test]
async fn reset_fails_an_immediate_send_and_keeps_a_schedule_row_for_reassignment() {
    let e = env().await;
    e.comment("c1", false).await;
    e.comment("c2", false).await;
    e.send_now("td-1", "c1").await;
    let sched = e.schedule("s1", "later", &["c2"]).await;
    e.claim_and_fire(&sched, "s1").await;

    // What `reset` does before archiving the old session.
    e.routes.terminal_delivery.stop_for_reset("s1").await;
    e.wait_state("c1", MessageState::Draft).await;
    e.wait_row("td-1", "gone").await;
    let r = e.row(&sched).await.unwrap();
    assert_eq!(r.status, "pending");
    assert!(
        r.claimed_at.is_some() && r.delivery_phase.as_deref() == Some("waiting"),
        "the schedule row stays claimed + waiting so the poller cannot re-claim it for the old session"
    );
    assert_eq!(e.state("c2").await, MessageState::Sending);
    // Reassignment un-claims and moves it in one statement.
    let n = e
        .store
        .reassign_scheduled_messages("s1", "s1-new", NOW)
        .await
        .unwrap();
    assert_eq!(n, 1);
    let moved = e.row(&sched).await.unwrap();
    assert_eq!(
        (
            moved.session_id.as_str(),
            moved.claimed_at.is_none(),
            moved.delivery_phase.is_none()
        ),
        ("s1-new", true, true)
    );
}

#[tokio::test]
async fn a_failed_reset_rearms_the_stopped_schedule_row_in_place() {
    let e = env().await;
    e.comment("c2", false).await;
    let sched = e.schedule("s1", "later", &["c2"]).await;
    e.claim_and_fire(&sched, "s1").await;
    e.routes.terminal_delivery.stop_for_reset("s1").await;
    e.routes
        .terminal_delivery
        .rearm_after_failed_reset("s1")
        .await;
    let r = e.row(&sched).await.unwrap();
    assert_eq!(
        (
            r.status.as_str(),
            r.claimed_at.is_none(),
            r.delivery_phase.is_none()
        ),
        ("pending", true, true),
        "back to scheduled for the session that stays"
    );
    assert_eq!(e.state("c2").await, MessageState::Sending);
}

#[tokio::test]
async fn a_row_too_big_for_the_terminal_fails_and_keeps_its_comments() {
    let e = env().await;
    let ids = e.big_comments().await;
    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    // A Rich Chat schedule (128 KB cap) holds ~41 KB of comments, then the agent
    // is toggled to Terminal and the row fires there.
    let id = e.schedule("s2", "", &refs).await;
    e.flip("s2", Channel::Tmux).await;
    *e.pane.ready.lock().unwrap() = true;
    e.claim_and_fire(&id, "s2").await;
    e.wait_row(&id, "failed").await;
    let r = e.row(&id).await.unwrap();
    assert_eq!(r.failure_kind.as_deref(), Some("channel_unsupported"));
    assert!(
        e.pane.pastes.lock().unwrap().is_empty(),
        "nothing over the cap is pasted"
    );
    assert_eq!(e.state("big0").await, MessageState::Sending);
}

#[tokio::test]
async fn deleting_a_session_returns_its_scheduled_comments_detached() {
    let e = env().await;
    for id in ["json", "term"] {
        e.comment(id, false).await;
    }
    e.schedule("s2", "m", &["json"]).await;
    e.schedule("s1", "t", &["term"]).await;
    for (session, id) in [("s2", "json"), ("s1", "term")] {
        e.routes.delete_session(session).await.unwrap();
        e.wait_state(id, MessageState::Draft).await;
    }
}

#[tokio::test]
async fn a_channel_flip_to_json_rearms_a_schedule_row_with_its_comments() {
    let e = env().await;
    e.comment("c1", false).await;
    let id = e.schedule("s1", "later", &["c1"]).await;
    e.claim_and_fire(&id, "s1").await;
    e.flip("s1", Channel::Json).await;
    let start = std::time::Instant::now();
    loop {
        let r = e.row(&id).await.unwrap();
        if r.delivery_phase.is_none() && r.claimed_at.is_none() {
            assert_eq!(r.status, "pending", "back to scheduled");
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(15), "never re-armed");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(e.state("c1").await, MessageState::Sending);
}
