//! Comments to a Terminal agent: the immediate send,
//! the outcome observer, the `terminal-delivery:updated` stream, boot
//! reconcile. The pane and resolver are scripted; the store, review owner and
//! delivery handle are the real ones.

mod common;

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::time::Instant;
use vst_proc::tmux::PaneFlags;
use vst_review::{
    BoxFuture, NotifyScheduled, PaneIo, SentTurnReader, TargetResolver, TerminalDeliveryHandle,
    TerminalError, TerminalTarget, TerminalWiring, JOB_TIMEOUT,
};
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::domain::{ScheduledMessageMeta, ScheduledPhase};
use vst_types::rest::comment_threads::CommentThreadListQuery;
use vst_types::rest::sessions::ScheduledMessageRow;
use vst_types::rest::terminal_deliveries::CreateTerminalDeliveryBody;
use vst_types::terminal_delivery::{DeliveryState, TerminalDelivery};
use vst_types::terminal_delivery::{
    FailureKind, PaneSnapshot, TerminalDeliveryCaps, TerminalOutcome, TerminalReadiness,
};
use vst_types::{BeginSend, CommentError, CommentSends, CommentThread, MessageState, ServerEvent};

use common::Env;

const S: &str = "sess-1";
const NOW: &str = "2026-01-01T00:01:00Z";

// ── scripted pane / resolver ────────────────────────────────────────────────

struct FakeIo {
    pastes: Mutex<Vec<String>>,
    enters: Mutex<u32>,
}

impl PaneIo for FakeIo {
    fn list_session_names(&self) -> Option<HashSet<String>> {
        Some(["agent".to_string()].into_iter().collect())
    }
    fn pane_flags(&self, _t: &str) -> Option<PaneFlags> {
        Some(PaneFlags {
            in_mode: false,
            dead: false,
        })
    }
    fn capture(&self, _t: &str) -> Result<PaneSnapshot, String> {
        Ok(PaneSnapshot {
            text: format!("idle {}", self.pastes.lock().unwrap().len()),
            cursor_x: 0,
            cursor_y: 0,
        })
    }
    fn cancel_mode(&self, _t: &str) -> Result<(), String> {
        Ok(())
    }
    fn paste(&self, _t: &str, _b: &str, text: &str, _raw_lf: bool) -> Result<(), String> {
        self.pastes.lock().unwrap().push(text.to_string());
        Ok(())
    }
    fn send_enter(&self, _t: &str) -> Result<(), String> {
        *self.enters.lock().unwrap() += 1;
        Ok(())
    }
}

struct Spec {
    channel_is_tmux: bool,
    channel_is_json: bool,
    gone: bool,
    exited: bool,
    caps: Option<TerminalDeliveryCaps>,
    readiness: TerminalReadiness,
}

struct FakeResolver(Mutex<Spec>);

impl TargetResolver for FakeResolver {
    fn resolve(&self, _id: &str) -> BoxFuture<'_, Option<TerminalTarget>> {
        let s = self.0.lock().unwrap();
        let ready = s.readiness;
        let t = TerminalTarget {
            tmux_name: "agent".into(),
            channel_is_tmux: s.channel_is_tmux,
            channel_is_json: s.channel_is_json,
            gone: s.gone,
            exited: s.exited,
            caps: s.caps,
            probe: Arc::new(move |_| ready),
        };
        Box::pin(async move { Some(t) })
    }
}

fn caps(multiline_ok: bool) -> TerminalDeliveryCaps {
    TerminalDeliveryCaps {
        settle_ms: 200,
        multiline_ok,
        raw_lf: false,
    }
}

struct H {
    env: Env,
    io: Arc<FakeIo>,
    res: Arc<FakeResolver>,
    delivery: TerminalDeliveryHandle,
}

impl H {
    async fn new() -> Self {
        let env = Env::new().await;
        let io = Arc::new(FakeIo {
            pastes: Mutex::new(vec![]),
            enters: Mutex::new(0),
        });
        let res = Arc::new(FakeResolver(Mutex::new(Spec {
            channel_is_tmux: true,
            channel_is_json: false,
            gone: false,
            exited: false,
            caps: Some(caps(true)),
            readiness: TerminalReadiness::Unknown,
        })));
        let notify: NotifyScheduled = Arc::new(|_| Box::pin(async {}));
        let delivery = TerminalDeliveryHandle::new(
            env.store.clone(),
            io.clone(),
            res.clone(),
            notify,
            Some(env.review.terminal_observer()),
        )
        .with_paste_body(env.review.paste_body());
        env.review.attach_terminal(TerminalWiring {
            delivery: delivery.clone(),
            resolver: res.clone(),
        });
        H {
            env,
            io,
            res,
            delivery,
        }
    }

    fn spec(&self, f: impl FnOnce(&mut Spec)) {
        f(&mut self.res.0.lock().unwrap());
    }

    async fn comment(&self, id: &str, line: u32) {
        self.env
            .review
            .create_comment_thread(&self.env.wt, common::body(id, "src/a.rs", line))
            .await
            .unwrap();
    }

    fn req(&self, id: &str, ids: &[&str], message: Option<&str>) -> CreateTerminalDeliveryBody {
        CreateTerminalDeliveryBody {
            terminal_delivery_id: id.into(),
            session_id: S.into(),
            thread_ids: ids.iter().map(|s| s.to_string()).collect(),
            message: message.map(str::to_string),
        }
    }

    async fn send(
        &self,
        id: &str,
        ids: &[&str],
        message: Option<&str>,
    ) -> Result<TerminalDelivery, TerminalError> {
        self.env
            .review
            .send_terminal(&self.env.wt, self.req(id, ids, message))
            .await
    }

    /// The threads that hold an unsent draft, i.e. what is back with the user.
    async fn panel(&self) -> Vec<CommentThread> {
        let mut all = self
            .env
            .review
            .list_comment_threads(&self.env.wt, CommentThreadListQuery::default())
            .await
            .unwrap()
            .threads;
        all.retain(|t| t.messages.iter().any(|m| m.state == MessageState::Draft));
        all
    }

    /// The state of a thread's (only) message.
    async fn state(&self, id: &str) -> MessageState {
        self.env.review.comment_thread(id).await.unwrap().messages[0].state
    }

    /// A scheduled Terminal row that carries the comment `id`.
    async fn schedule(&self, row_id: &str, id: &str, fire_at: &str) {
        self.env
            .review
            .begin_send(BeginSend {
                send_id: row_id.into(),
                scope: self.env.wt.clone(),
                session_id: S.into(),
                thread_ids: vec![id.into()],
                max_bytes: 32_768,
            })
            .await
            .unwrap();
        self.env
            .store
            .insert_scheduled_message(
                row_id,
                S,
                "later",
                None,
                fire_at,
                "2026-01-01T00:00:00Z",
                Some("tmux"),
                true,
                Some("schedule"),
            )
            .await
            .unwrap();
    }

    async fn row(&self, id: &str) -> Option<ScheduledMessageRow> {
        self.env.store.get_scheduled_message(id).await.unwrap()
    }

    async fn wait_row_gone_or(&self, id: &str, status: &str) {
        let start = Instant::now();
        loop {
            match self.row(id).await {
                None if status == "gone" => return,
                Some(r) if r.status == status => return,
                _ => {}
            }
            assert!(start.elapsed() < JOB_TIMEOUT * 4, "row {id} never {status}");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Every delivery update since the last drain.
    fn drain(&mut self) -> Vec<TerminalDelivery> {
        let mut out = Vec::new();
        while let Ok(ev) = self.env.rx.try_recv() {
            if let ServerEvent::TerminalDeliveryUpdated { delivery } = ev {
                out.push(delivery);
            }
        }
        out
    }
}

async fn run_for(d: Duration) {
    let end = Instant::now() + d;
    while Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

// ── 3.T1 ────────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn send_inserts_a_claimed_waiting_immediate_row_then_pastes_the_block_and_keeps_comments_gone(
) {
    let mut h = H::new().await;
    h.comment("c1", 3).await;
    h.comment("c2", 9).await;
    h.spec(|s| s.readiness = TerminalReadiness::Unknown);

    let d = h
        .send("td-1", &["c1", "c2"], Some("please fix"))
        .await
        .unwrap();
    assert_eq!(d.state, DeliveryState::Waiting);
    assert_eq!(d.comment_count, 2);
    assert_eq!(d.message.as_deref(), Some("please fix"));
    assert!(h.panel().await.is_empty(), "rows leave the panel on send");

    let row = h.row("td-1").await.unwrap();
    assert_eq!(
        row.origin.as_deref(),
        Some("immediate"),
        "origin is the column"
    );
    assert_eq!(row.channel.as_deref(), Some("tmux"));
    assert_eq!(row.delivery_phase.as_deref(), Some("waiting"));
    assert!(row.claimed_at.is_some(), "inserted already claimed");
    assert_eq!(row.message, "please fix", "text is the message only");
    assert!(row.with_comments);
    assert_eq!(h.state("c1").await, MessageState::Sending);

    // The Send menu's source: the in-flight row is listed with its phase.
    let listed = h
        .env
        .review
        .list_comment_threads(&h.env.wt, CommentThreadListQuery::default())
        .await
        .unwrap();
    assert_eq!(listed.terminal_deliveries.len(), 1);
    assert_eq!(listed.terminal_deliveries[0].state, DeliveryState::Waiting);
    assert_eq!(
        listed.terminal_deliveries[0].bytes, d.bytes,
        "create and list report the same paste bytes"
    );

    h.spec(|s| s.readiness = TerminalReadiness::Ready);
    h.wait_row_gone_or("td-1", "sent").await;
    let pastes = h.io.pastes.lock().unwrap().clone();
    assert_eq!(pastes.len(), 1);
    assert!(pastes[0].starts_with("please fix\n\nReview comments (2) · feature/review"));
    assert!(pastes[0].contains("File: src/a.rs"));
    assert!(pastes[0].contains("Quote: \"quote of c1\""));
    assert_eq!(*h.io.enters.lock().unwrap(), 1);
    run_for(Duration::from_secs(1)).await;
    assert!(h.panel().await.is_empty(), "Sent keeps the comments gone");
    assert_eq!(h.state("c1").await, MessageState::Sent);

    let states: Vec<_> = h.drain().iter().map(|x| x.state).collect();
    assert_eq!(states.first(), Some(&DeliveryState::Waiting));
    assert_eq!(states.last(), Some(&DeliveryState::Sent));
}

// ── 3.T2 ────────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn oversize_is_413_and_nothing_is_deleted() {
    let h = H::new().await;
    let mut ids = vec![];
    for i in 0..4 {
        let id = format!("big-{i}");
        let mut b = common::body(&id, "src/a.rs", i + 1);
        b.text = "t".repeat(8192);
        h.env
            .review
            .create_comment_thread(&h.env.wt, b)
            .await
            .unwrap();
        ids.push(id);
    }
    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    let err = h.send("td-big", &refs, None).await.unwrap_err();
    assert_eq!(
        err,
        TerminalError::Comments(CommentError::TooLarge {
            limit: 32_768,
            unit: "bytes"
        })
    );
    assert_eq!(h.panel().await.len(), 4, "nothing deleted");
    assert!(h.row("td-big").await.is_none(), "no row inserted");
}

#[tokio::test(start_paused = true)]
async fn an_empty_comment_list_is_refused_and_inserts_no_row() {
    let h = H::new().await;
    let err = h.send("td-empty", &[], Some("hi")).await.unwrap_err();
    assert_eq!(err, TerminalError::NoComments);
    assert!(h.row("td-empty").await.is_none(), "no row inserted");
}

#[tokio::test(start_paused = true)]
async fn two_sends_to_one_session_give_one_accept_and_one_in_flight() {
    let h = H::new().await;
    h.comment("c1", 1).await;
    h.comment("c2", 2).await;
    let (a, b) = tokio::join!(h.send("td-a", &["c1"], None), h.send("td-b", &["c2"], None));
    let results = [a, b];
    let ok = results.iter().filter(|r| r.is_ok()).count();
    let busy = results
        .iter()
        .filter(|r| {
            matches!(
                r,
                Err(TerminalError::Comments(CommentError::DeliveryInFlight))
            )
        })
        .count();
    assert_eq!((ok, busy), (1, 1), "{results:?}");
    assert_eq!(h.panel().await.len(), 1, "the refused send moved nothing");
}

#[tokio::test(start_paused = true)]
async fn the_same_delivery_id_twice_is_one_job() {
    let h = H::new().await;
    h.comment("c1", 1).await;
    let first = h.send("td-1", &["c1"], Some("m")).await.unwrap();
    let again = h.send("td-1", &["c1"], Some("m")).await.unwrap();
    assert_eq!(first.id, again.id);
    assert_eq!(first.thread_ids, again.thread_ids);
    h.spec(|s| s.readiness = TerminalReadiness::Ready);
    h.wait_row_gone_or("td-1", "sent").await;
    assert_eq!(h.io.pastes.lock().unwrap().len(), 1, "one job, one paste");
}

#[tokio::test(start_paused = true)]
async fn a_waiting_schedule_row_never_blocks_and_waits_behind_counts_it() {
    let h = H::new().await;
    h.comment("c1", 1).await;
    h.env
        .store
        .insert_scheduled_message(
            "sch-1",
            S,
            "later",
            None,
            "2026-01-01T00:00:10Z",
            "2026-01-01T00:00:00Z",
            Some("tmux"),
            false,
            Some("schedule"),
        )
        .await
        .unwrap();
    let row = h
        .env
        .store
        .claim_scheduled_message("sch-1", S, NOW)
        .await
        .unwrap()
        .unwrap();
    h.delivery.fire(row).await;
    let d = h.send("td-1", &["c1"], None).await.unwrap();
    assert_eq!(d.waits_behind, Some(1), "counted in the same transaction");
    assert_eq!(d.state, DeliveryState::Waiting);
}

// ── 3.T2b ───────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn the_poller_never_claims_an_immediate_row_and_phase_events_push_once() {
    let mut h = H::new().await;
    h.comment("c1", 1).await;
    h.send("td-1", &["c1"], None).await.unwrap();
    // Already claimed: the 1 s poller's claim finds nothing.
    let claimed = h
        .env
        .store
        .claim_next_due_scheduled_message("2099-01-01T00:00:00Z", &[])
        .await
        .unwrap();
    assert!(claimed.is_none(), "{claimed:?}");

    let _ = h.drain();
    let meta = |phase| ScheduledMessageMeta {
        id: "td-1".into(),
        message: String::new(),
        attachments: None,
        fire_at: NOW.into(),
        channel: Some("tmux".into()),
        phase: Some(phase),
        comment_count: Some(1),
        origin: Some("immediate".into()),
    };
    // waiting was pushed at insert: the same phase again pushes nothing.
    h.env
        .review
        .on_scheduled_changed(S, &[meta(ScheduledPhase::Waiting)])
        .await;
    assert!(h.drain().is_empty());
    // waiting -> pasting pushes once, then nothing more for the same phase.
    h.env
        .store
        .mark_scheduled_phase("td-1", Some("waiting"), "pasting", NOW)
        .await
        .unwrap();
    h.env
        .review
        .on_scheduled_changed(S, &[meta(ScheduledPhase::Pasting)])
        .await;
    h.env
        .review
        .on_scheduled_changed(S, &[meta(ScheduledPhase::Pasting)])
        .await;
    let d = h.drain();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].state, DeliveryState::Pasting);
}

// ── 3.T3 ────────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn hostile_quotes_never_reach_the_pane_as_control_bytes() {
    let h = H::new().await;
    let mut b = common::text_body(
        "evil",
        serde_json::json!({
            "kind": "text", "surface": "file", "path": "src/a.rs", "pathKind": "repo",
            "quote": "x\u{1b}[201~y\u{202e}z\u{9b}", "prefix": "", "suffix": "", "occurrence": 0
        }),
    );
    b.text = "bad\u{1b}[31m text".into();
    h.env
        .review
        .create_comment_thread(&h.env.wt, b)
        .await
        .unwrap();
    h.send("td-1", &["evil"], None).await.unwrap();
    h.spec(|s| s.readiness = TerminalReadiness::Ready);
    h.wait_row_gone_or("td-1", "sent").await;
    let pastes = h.io.pastes.lock().unwrap().clone();
    assert_eq!(pastes.len(), 1);
    let p = &pastes[0];
    for bad in ['\u{1b}', '\u{202e}', '\u{9b}'] {
        assert!(!p.contains(bad), "{bad:?} leaked into {p:?}");
    }
    assert!(!p.contains("\u{1b}[201~"), "{p:?}");
}

// ── 3.T4 + 3.T14 ────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn failed_cancelled_and_gone_restore_exactly_once_with_the_mapped_reason() {
    for case in [
        "exited",
        "timeout",
        "archived",
        "unsupported",
        "cancel",
        "gone",
    ] {
        let mut h = H::new().await;
        h.comment("c1", 3).await;
        h.comment("c2", 4).await;
        let d = h.send("td-1", &["c1", "c2"], Some("msg")).await.unwrap();
        assert!(h.panel().await.is_empty());
        let _ = h.drain();
        match case {
            "exited" => h.spec(|s| s.exited = true),
            "timeout" => {
                run_for(JOB_TIMEOUT + Duration::from_secs(5)).await;
            }
            "archived" => h.spec(|s| s.gone = true),
            "unsupported" => h.spec(|s| {
                s.channel_is_tmux = false;
                s.channel_is_json = true;
            }),
            "cancel" => h.env.review.cancel_terminal(&d.id).await.unwrap(),
            "gone" => {
                // The comments are cancelled before the job hears of it.
                h.env.review.session_gone(S).await;
                h.delivery.on_session_removed(S).await;
                // The session's rows are purged right after the report.
                h.env
                    .store
                    .delete_scheduled_messages_for_session(S)
                    .await
                    .unwrap();
            }
            _ => unreachable!(),
        }
        let start = Instant::now();
        while h.panel().await.len() < 2 {
            assert!(start.elapsed() < JOB_TIMEOUT * 4, "{case}: never restored");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        run_for(Duration::from_secs(2)).await;
        let panel = h.panel().await;
        assert_eq!(panel.len(), 2, "{case}: restored exactly once");
        // The immediate row is gone (deleted terminal row), and the event said so.
        assert!(h.row("td-1").await.is_none(), "{case}: row deleted");
        let last = h.drain().pop().expect("an update event");
        assert!(
            matches!(
                last.state,
                DeliveryState::Failed | DeliveryState::TimedOut | DeliveryState::Cancelled
            ),
            "{case}: {:?}",
            last.state
        );
        assert!(h.io.pastes.lock().unwrap().is_empty(), "{case}");
    }
}

/// A cancel deletes the row and announces the shorter list before its outcome is
/// handled: the client must still hear `Cancelled`, or "Waiting" never goes away.
#[tokio::test(start_paused = true)]
async fn a_cancel_is_reported_when_the_list_change_is_handled_first() {
    let mut h = H::new().await;
    h.comment("c1", 1).await;
    h.send("td-1", &["c1"], None).await.unwrap();
    h.env
        .store
        .cancel_scheduled_message("td-1", S)
        .await
        .unwrap();
    let _ = h.drain();
    h.env.review.on_scheduled_changed(S, &[]).await;
    h.env
        .review
        .on_terminal_outcome("td-1", TerminalOutcome::Cancelled)
        .await;
    let d = h.drain();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].state, DeliveryState::Cancelled);
    assert_eq!(h.panel().await.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn cancel_during_pasting_is_refused_and_retry_creates_a_new_job() {
    let mut h = H::new().await;
    h.comment("c1", 1).await;
    let d = h.send("td-1", &["c1"], None).await.unwrap();
    h.env
        .store
        .mark_scheduled_phase("td-1", Some("waiting"), "pasting", NOW)
        .await
        .unwrap();
    assert_eq!(
        h.env.review.cancel_terminal(&d.id).await.unwrap_err(),
        TerminalError::Pasting
    );
    assert!(h.row("td-1").await.is_some(), "still pasting");
    // Unknown id.
    assert_eq!(
        h.env.review.cancel_terminal("nope").await.unwrap_err(),
        TerminalError::Comments(CommentError::NotFound)
    );
    let _ = h.drain();

    // A timeout restores; Retry is a fresh POST over the remaining ids.
    let h2 = H::new().await;
    h2.comment("c1", 1).await;
    let d = h2.send("td-1", &["c1"], None).await.unwrap();
    h2.env.review.cancel_terminal(&d.id).await.unwrap();
    while h2.panel().await.is_empty() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    h2.send("td-2", &["c1"], None).await.unwrap();
    assert!(h2.row("td-2").await.is_some());
    assert!(h2.panel().await.is_empty());
}

#[tokio::test(start_paused = true)]
async fn sent_and_rearmed_restore_nothing_and_an_immediate_rearm_is_defensive() {
    let h = H::new().await;
    h.comment("c1", 1).await;
    h.send("td-1", &["c1"], None).await.unwrap();
    // A (defensive) `Rearmed` for an immediate row restores and deletes it.
    h.env
        .review
        .on_terminal_outcome("td-1", TerminalOutcome::Rearmed)
        .await;
    assert_eq!(h.panel().await.len(), 1);
    assert!(h.row("td-1").await.is_none());

    // A schedule row's `Rearmed` keeps its snapshot (it fires as Rich Chat later).
    let p = H::new().await;
    p.comment("c9", 1).await;
    p.schedule("sch-1", "c9", "2026-02-01T00:00:00Z").await;
    p.env
        .review
        .on_terminal_outcome("sch-1", TerminalOutcome::Rearmed)
        .await;
    assert_eq!(p.state("c9").await, MessageState::Sending);
}

#[tokio::test(start_paused = true)]
async fn a_failed_schedule_row_keeps_its_row_and_flips_restored() {
    let h = H::new().await;
    h.comment("c1", 1).await;
    h.schedule("sch-1", "c1", "2026-01-01T00:00:10Z").await;
    let row = h
        .env
        .store
        .claim_scheduled_message("sch-1", S, NOW)
        .await
        .unwrap()
        .unwrap();
    h.spec(|s| s.exited = true);
    h.delivery.fire(row).await;
    h.wait_row_gone_or("sch-1", "failed").await;
    run_for(Duration::from_secs(2)).await;
    assert!(
        h.row("sch-1").await.is_some(),
        "a schedule row stays failed"
    );
    // Its comments stay with it, so Retry delivers the same ones.
    assert_eq!(h.state("c1").await, MessageState::Sending);
}

// ── eligibility ─────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn eligibility_needs_a_tmux_agent_with_multiline_caps_in_the_same_scope() {
    let h = H::new().await;
    h.comment("c1", 1).await;
    h.spec(|s| s.caps = None);
    assert!(matches!(
        h.send("td-1", &["c1"], None).await,
        Err(TerminalError::Unsupported(_))
    ));
    h.spec(|s| s.caps = Some(caps(false)));
    assert!(matches!(
        h.send("td-1", &["c1"], None).await,
        Err(TerminalError::Unsupported(_))
    ));
    h.spec(|s| {
        s.caps = Some(caps(true));
        s.channel_is_tmux = false;
    });
    assert!(matches!(
        h.send("td-1", &["c1"], None).await,
        Err(TerminalError::Unsupported(_))
    ));
    h.spec(|s| s.channel_is_tmux = true);
    // A session of another scope (the project's direct session) is refused.
    let mut req = h.req("td-2", &["c1"], None);
    req.session_id = "direct-1".into();
    assert_eq!(
        h.env
            .review
            .send_terminal(&h.env.wt, req)
            .await
            .unwrap_err(),
        TerminalError::Comments(CommentError::WrongScope)
    );
    assert_eq!(
        h.panel().await.len(),
        1,
        "every refusal left the panel alone"
    );
}

// ── 3.T12 ───────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn a_hidden_session_gets_its_drafts_back_and_detached() {
    let h = H::new().await;
    h.comment("c1", 1).await;
    h.send("td-1", &["c1"], None).await.unwrap();
    h.comment("c2", 2).await;
    h.spec(|s| s.gone = true);
    let start = Instant::now();
    while h.panel().await.len() < 2 {
        assert!(start.elapsed() < JOB_TIMEOUT, "never restored");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    h.env.review.session_detached(S).await;
    let panel = h.panel().await;
    assert!(panel.iter().all(|t| t.messages[0].attached_to.is_none()));
}

// ── 3.T13 ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_lagged_bus_reconciles_stale_immediate_rows_and_leases() {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vst.db")).unwrap();
    store
        .add_project(common::project("p1", "wt-1"))
        .await
        .unwrap();
    let broadcaster = vst_types::Broadcaster::new(2);
    let artifacts = vst_artifacts::ArtifactsHandle::new(
        store.clone(),
        broadcaster.clone(),
        Arc::new(common::Resolver {
            roots: vec![ScopeKey::worktree("wt-1")],
            home: dir.path().join("home"),
        }),
    );
    let review = vst_review::ReviewHandle::new(store.clone(), broadcaster.clone(), artifacts);
    let wt = ScopeKey::worktree("wt-1");
    review
        .create_comment_thread(&wt, common::body("c1", "src/a.rs", 1))
        .await
        .unwrap();
    // An immediate row of a session that is gone.
    review
        .begin_send(BeginSend {
            send_id: "td-stale".into(),
            scope: wt.clone(),
            session_id: "ghost".into(),
            thread_ids: vec!["c1".into()],
            max_bytes: 32_768,
        })
        .await
        .unwrap();
    store
        .insert_terminal_send_row("td-stale", "ghost", "", None, Some("tmux"), true, NOW)
        .await
        .unwrap()
        .unwrap();

    let _loop = Arc::new(review.clone()).start();
    tokio::task::yield_now().await;
    tokio::task::yield_now().await;
    for i in 0..16 {
        broadcaster.send(ServerEvent::SessionDeleted {
            session_id: format!("noise-{i}"),
        });
    }
    let start = std::time::Instant::now();
    loop {
        let t = review.comment_thread("c1").await.unwrap();
        let row = store.get_scheduled_message("td-stale").await.unwrap();
        if t.messages[0].state == MessageState::Draft && row.is_none() {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(5), "never reconciled");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    _loop.abort();
}

// ── boot ────────────────────────────────────────────────────────────────────

/// The boot settle cancels the send of a row recovery failed, possibly before
/// the outcome observer runs: the drafts are back and the row still goes.
#[tokio::test(start_paused = true)]
async fn a_restart_gives_the_drafts_back_and_drops_the_immediate_row() {
    let h = H::new().await;
    h.comment("c1", 1).await;
    h.send("td-1", &["c1"], None).await.unwrap();
    let recovery = h
        .env
        .store
        .recover_orphaned_scheduled_messages(NOW)
        .await
        .unwrap();
    assert_eq!(recovery.failed_other_tmux, vec!["td-1".to_string()]);
    let reader: SentTurnReader = Arc::new(|_, _| Box::pin(async { None }));
    assert_eq!(h.env.review.settle_sends_at_boot(reader).await.cancelled, 1);
    assert_eq!(h.state("c1").await, MessageState::Draft);
    h.env
        .review
        .on_terminal_outcome("td-1", TerminalOutcome::Failed(FailureKind::Error))
        .await;
    assert!(h.row("td-1").await.is_none());
}

// ── 3.T14 ───────────────────────────────────────────────────────────────────

/// No `vst-review` path writes a tmux row's terminal state outside the delivery
/// handle: the store's `mark_scheduled_*` writers appear in `delivery/mod.rs` only.
#[test]
fn only_the_delivery_handle_writes_terminal_row_state() {
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let delivery = src.join("delivery/mod.rs");
    assert!(delivery.is_file());
    let mut dirs = vec![src];
    let mut files = Vec::new();
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                dirs.push(path);
            } else {
                files.push(path);
            }
        }
    }
    for path in files {
        if path == delivery {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        for forbidden in [
            "mark_scheduled_message_failed",
            "mark_scheduled_message_sent",
            "mark_scheduled_phase",
            "rearm_scheduled_message",
            "mark_scheduled_message_pasted",
            "mark_waiting_scheduled_message_failed",
            "cancel_scheduled_message",
            "delete_scheduled_message",
        ] {
            // Two exemptions, both in `terminal_sends.rs`: (1) `on_terminal_outcome`
            // deletes a finished immediate row AFTER the handle reported its
            // outcome; (2) `reconcile_immediate_rows` (boot) deletes a stale
            // immediate row whose session vanished while the daemon was down. No
            // delivery job exists for it, and its send is cancelled right
            // before the delete. (The third call is (1) for a send that was
            // already cancelled.)
            let allowed = if forbidden == "delete_scheduled_message"
                && path.file_name().is_some_and(|n| n == "terminal_sends.rs")
            {
                3
            } else {
                0
            };
            assert!(
                text.matches(forbidden).count() <= allowed,
                "{} writes a row's terminal state via {forbidden}",
                path.display()
            );
        }
    }
}
