//! Comment threads: the agent pick, the send verbs through [`CommentSends`], the
//! boot settle, events, pictures and re-anchoring.

mod common;

use std::sync::Arc;

use common::{project, Env, T0};
use vst_fswatch::path_watcher::{DirBackend, PathWatcher};
use vst_review::comments::attach::ScopeAgents;
use vst_review::{AgentCaller, ReviewHandle, SentTurnReader};
use vst_types::artifacts::ScopeKey;
use vst_types::comment_threads::{CommentTurn, CommentTurnState};
use vst_types::domain::Channel;
use vst_types::rest::comment_threads::{CommentThreadListQuery, CreateCommentThreadBody};
use vst_types::{
    BeginSend, CommentSends, CommentThread, LifecycleState, MessageState, ServerEvent,
    SessionRecord, SessionType,
};

struct Null;
impl DirBackend for Null {
    fn watch_dir(&self, _: &std::path::Path) -> Result<(), String> {
        Ok(())
    }
    fn unwatch_dir(&self, _: &std::path::Path) {}
}

fn chat(id: &str, order: f64, main: bool) -> SessionRecord {
    let mut s = project("p2", "wt-2").worktrees[0].sessions[0].clone();
    s.id = id.into();
    s.channel = Some(Channel::Json);
    s.use_tmux = false;
    s.sort_order = order;
    s.is_main = main;
    s
}

fn terminal(id: &str) -> SessionRecord {
    let mut s = chat(id, 0.0, false);
    s.channel = Some(Channel::Tmux);
    s.use_tmux = true;
    s
}

#[test]
fn the_agent_pick_follows_the_maker_rules() {
    let mut old = chat("old", 1.0, false);
    old.archived_at = Some(T0.into());
    old.superseded_by = Some("second".into());
    let mut sub = chat("sub", 9.0, false);
    sub.parent_session_id = Some("second".into());
    let mut main = chat("main", 5.0, true);
    // The main agent of a spawned worktree has a parent elsewhere.
    main.parent_session_id = Some("orchestrator".into());
    let mut draft = chat("draft", 0.1, false);
    draft.lifecycle.state = LifecycleState::Drafting;
    let mut done = chat("done", 2.0, false);
    done.lifecycle.state = LifecycleState::Done;
    let mut shell = chat("shell", 0.0, false);
    shell.r#type = SessionType::Terminal;
    let agents = ScopeAgents {
        sessions: vec![
            old,
            chat("second", 3.0, false),
            sub,
            main,
            draft,
            done,
            terminal("tmux"),
            shell,
        ],
        hidden: false,
    };
    for (maker, expected) in [
        (Some("second"), Some("second")),
        (Some("sub"), Some("second")),
        (Some("old"), Some("second")),
        (Some("done"), Some("done")),
        (Some("main"), Some("main")),
        (Some("tmux"), None),
        (Some("draft"), Some("main")),
        (Some("unknown"), Some("main")),
        (None, Some("main")),
    ] {
        assert_eq!(agents.choose(maker).as_deref(), expected, "maker {maker:?}");
    }
    let receivable = agents.receivable();
    assert!(receivable.contains("draft") && !receivable.contains("tmux"));
    assert!(!receivable.contains("old") && !receivable.contains("shell"));

    // Without a main agent: the first live top-level chat by sort order.
    let no_main = ScopeAgents {
        sessions: vec![chat("b", 2.0, false), chat("a", 1.0, false)],
        hidden: false,
    };
    assert_eq!(no_main.choose(None).as_deref(), Some("a"));
    let hidden = ScopeAgents {
        hidden: true,
        ..no_main
    };
    assert_eq!(hidden.choose(None), None);
}

/// A worktree `wt-2` with two chats and one terminal agent.
async fn setup() -> (Env, ReviewHandle, ScopeKey) {
    let env = Env::new().await;
    let mut p = project("p2", "wt-2");
    p.direct_sessions.clear();
    p.worktrees[0].sessions = vec![
        chat("main", 0.0, true),
        chat("other", 1.0, false),
        terminal("term"),
        {
            let mut s = chat("reset", 2.0, false);
            s.archived_at = Some(T0.into());
            s
        },
    ];
    env.store.add_project(p).await.unwrap();
    let wt = ScopeKey::worktree("wt-2");
    let watcher = PathWatcher::with_backend(|_| Arc::new(Null) as Arc<dyn DirBackend>, 200);
    let review = env.review_with(watcher, vec![wt.clone()]);
    (env, review, wt)
}

fn body(id: &str, path: &str) -> CreateCommentThreadBody {
    CreateCommentThreadBody {
        id: id.into(),
        target: serde_json::from_value(serde_json::json!({
            "kind": "text", "surface": "file", "path": path, "pathKind": "repo",
            "lines": {"start": 1, "end": 1}, "quote": "needle", "prefix": "", "suffix": "",
            "occurrence": 0
        }))
        .unwrap(),
        text: format!("text of {id}"),
        picture_id: None,
        opened_by: None,
        attach: true,
        number: None,
    }
}

async fn create(review: &ReviewHandle, wt: &ScopeKey, id: &str) -> CommentThread {
    let (t, _) = review
        .create_comment_thread(wt, body(id, "a.txt"))
        .await
        .unwrap();
    t
}

fn begin(wt: &ScopeKey, send: &str, session: &str, ids: &[&str]) -> BeginSend {
    BeginSend {
        send_id: send.into(),
        scope: wt.clone(),
        session_id: session.into(),
        thread_ids: ids.iter().map(|s| s.to_string()).collect(),
        max_bytes: 100_000,
    }
}

async fn message(review: &ReviewHandle, id: &str) -> vst_types::CommentMessage {
    review.comment_thread(id).await.unwrap().messages[0].clone()
}

#[tokio::test]
async fn concurrent_creates_end_on_one_session() {
    let (_env, review, wt) = setup().await;
    let mut a = body("a", "a.txt");
    a.opened_by = None;
    let b = body("b", "b.txt");
    let (a, b) = tokio::join!(
        review.create_comment_thread(&wt, a),
        review.create_comment_thread(&wt, b)
    );
    assert_eq!(
        a.unwrap().0.messages[0].attached_to,
        b.unwrap().0.messages[0].attached_to
    );
    review
        .attach_comment_threads(&wt, Some("other".into()))
        .await
        .unwrap();
    // The next draft joins the attached ones, not the main agent.
    let c = create(&review, &wt, "c").await;
    assert_eq!(c.messages[0].attached_to.as_deref(), Some("other"));
    let list = review
        .list_comment_threads(&wt, CommentThreadListQuery::default())
        .await
        .unwrap();
    assert_eq!(list.attached_to.as_deref(), Some("other"));
    assert_eq!((list.threads.len(), list.next_number), (3, 4));
    let cannot = review
        .attach_comment_threads(&wt, Some("term".into()))
        .await;
    assert_eq!(cannot.unwrap_err().code(), "cannot_attach");
}

#[tokio::test]
async fn attach_some_moves_only_the_listed_drafts() {
    let (_env, review, wt) = setup().await;
    for id in ["a", "b", "c"] {
        create(&review, &wt, id).await;
    }
    let attached = |id: &'static str| {
        let review = &review;
        async move { message(review, id).await.attached_to }
    };
    let ids = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect::<Vec<_>>();

    review
        .attach_some_comment_threads(&wt, None, ids(&["a"]))
        .await
        .unwrap();
    assert_eq!(attached("a").await, None);
    assert_eq!(attached("b").await.as_deref(), Some("main"));

    // Attaching to another agent moves what is attached; "a" stays out.
    let r = review
        .attach_some_comment_threads(&wt, Some("other".into()), ids(&["b"]))
        .await
        .unwrap();
    assert_eq!(r.attached_to.as_deref(), Some("other"));
    assert_eq!(attached("a").await, None);
    assert_eq!(attached("c").await.as_deref(), Some("other"));

    let stale = review
        .attach_some_comment_threads(&wt, Some("main".into()), ids(&["a", "gone"]))
        .await
        .unwrap_err();
    assert_eq!(stale.code(), "comments_changed");
    assert_eq!(attached("a").await, None);
    assert_eq!(attached("b").await.as_deref(), Some("other"));
}

#[tokio::test]
async fn a_send_renders_enforces_limits_and_announces_whole_threads() {
    let (mut env, review, wt) = setup().await;
    create(&review, &wt, "a").await;
    review.flush_thread_events().await;

    let mut small = begin(&wt, "s", "main", &["a"]);
    small.max_bytes = 10;
    let refused = review.begin_send(small).await.unwrap_err();
    assert_eq!(refused.code(), "comments_too_large");
    assert_eq!(message(&review, "a").await.state, MessageState::Draft);

    let sent = review
        .begin_send(begin(&wt, "s", "main", &["a"]))
        .await
        .unwrap();
    assert_eq!(sent.scope_name, "feature/review");
    let block = review.render_block(&wt, &sent).await;
    assert!(block.contains("1) File: a.txt") && block.contains("Comment: text of a"));
    review.finish_send("s", "main", Some("turn")).await.unwrap();
    review.flush_thread_events().await;
    let mut last = None;
    while let Ok(ev) = env.rx.try_recv() {
        if let ServerEvent::CommentThreadsChanged { upserted, .. } = ev {
            last = upserted.into_iter().next();
        }
    }
    assert_eq!(last.unwrap().messages[0].state, MessageState::Sent);
    assert_eq!(review.comments_of_send("s").await, None);
}

#[tokio::test]
async fn a_turn_state_shows_until_the_agent_answers_on_the_comment() {
    let (mut env, review, wt) = setup().await;
    create(&review, &wt, "a").await;
    review
        .begin_send(begin(&wt, "s", "main", &["a"]))
        .await
        .unwrap();
    review.finish_send("s", "main", Some("turn")).await.unwrap();
    review.set_turn_reader(Arc::new(|_, turns| {
        Box::pin(async move {
            let turn = CommentTurn {
                state: CommentTurnState::Answered,
                seq: 4,
            };
            turns.into_iter().map(|id| (id, turn)).collect()
        })
    }));
    let shown = || async {
        let query = CommentThreadListQuery::default();
        let list = review.list_comment_threads(&wt, query).await.unwrap();
        list.threads[0].messages[0].turn.map(|t| t.state)
    };
    assert_eq!(shown().await, Some(CommentTurnState::Answered));

    // A turn end announces the thread again, with the state on it.
    review.flush_thread_events().await;
    env.events();
    review.turn_ended("main").await;
    review.flush_thread_events().await;
    let events = env.events();
    assert!(events[0].0[0].messages[0].turn.is_some());

    // So does a switch to Terminal, which drops it from open clients.
    review.session_detached("main").await;
    review.flush_thread_events().await;
    assert_eq!(env.events()[0].0[0].id, "a");

    let caller = AgentCaller {
        session_id: "main".into(),
        turn_id: None,
    };
    review.agent_reply("a", caller, "done").await.unwrap();
    assert_eq!(shown().await, None);
}

#[tokio::test]
async fn a_begin_nobody_waits_for_is_cancelled() {
    let (env, review, wt) = setup().await;
    let before = create(&review, &wt, "a").await.updated_at;
    env.advance(10);
    drop(review.begin_send(begin(&wt, "s", "main", &["a"])));
    // The thread changes when the begin lands, and is a draft again after the
    // cancel that follows it.
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let t = review.comment_thread("a").await.unwrap();
            if t.updated_at != before && t.messages[0].state == MessageState::Draft {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("the orphaned begin was not cancelled");
    assert_eq!(message(&review, "a").await.send_id, None);
}

#[tokio::test]
async fn session_lifecycle_moves_and_detaches_drafts() {
    let (_env, review, wt) = setup().await;
    create(&review, &wt, "a").await;
    create(&review, &wt, "b").await;
    review
        .begin_send(begin(&wt, "s", "main", &["a"]))
        .await
        .unwrap();
    review.session_gone("main").await;
    for id in ["a", "b"] {
        let m = message(&review, id).await;
        assert_eq!((m.state, m.attached_to), (MessageState::Draft, None));
    }
    review
        .attach_comment_threads(&wt, Some("other".into()))
        .await
        .unwrap();
    review.session_replaced("other", "term").await;
    assert_eq!(message(&review, "a").await.attached_to, None);

    review.scope_gone(wt.clone()).await;
    assert_eq!(
        review.comment_thread("a").await.unwrap_err().code(),
        "not_found"
    );
}

/// Boot, first match wins: a user row in the transcript, a delivered Terminal
/// row, a schedule still pending or failed, else cancel.
#[tokio::test]
async fn boot_settles_every_send_left_in_flight() {
    let (env, review, wt) = setup().await;
    let row = |id: &'static str, origin: &'static str, channel: &'static str| {
        let store = env.store.clone();
        async move {
            store
                .insert_scheduled_message(
                    id,
                    "other",
                    "",
                    None,
                    T0,
                    T0,
                    Some(channel),
                    false,
                    Some(origin),
                )
                .await
                .unwrap();
        }
    };
    let cases = [
        "in-transcript",
        "pasted",
        "scheduled",
        "failed",
        "rich-sent",
        "lost",
        "archived",
    ];
    for send in cases {
        create(&review, &wt, send).await;
        review
            .begin_send(begin(&wt, send, "main", &[send]))
            .await
            .unwrap();
        // The next create attaches to the same agent again.
    }
    row("pasted", "immediate", "tmux").await;
    row("scheduled", "schedule", "json").await;
    row("failed", "schedule", "json").await;
    row("rich-sent", "schedule", "json").await;
    row("archived", "schedule", "json").await;
    {
        let conn = env.store.raw_conn();
        conn.execute_batch(
            "UPDATE scheduled_messages SET status = 'sent' WHERE id IN ('pasted','rich-sent');
             UPDATE scheduled_messages SET status = 'failed' WHERE id = 'failed';
             UPDATE scheduled_messages SET status = 'failed', sessionId = 'reset' \
             WHERE id = 'archived';",
        )
        .unwrap();
    }
    let reader: SentTurnReader = Arc::new(|session, send| {
        let found = (session == "main" && send == "in-transcript").then(|| "turn-9".to_string());
        Box::pin(async move { found })
    });
    let report = review.settle_sends_at_boot(reader).await;
    assert_eq!((report.finished, report.kept, report.cancelled), (2, 2, 3));
    for (send, state, sent_to) in [
        ("in-transcript", MessageState::Sent, Some("main")),
        ("pasted", MessageState::Sent, Some("other")),
        ("scheduled", MessageState::Sending, Some("other")),
        ("failed", MessageState::Sending, Some("other")),
        ("rich-sent", MessageState::Draft, None),
        ("lost", MessageState::Draft, None),
        ("archived", MessageState::Draft, None),
    ] {
        let m = message(&review, send).await;
        assert_eq!((m.state, m.sent_to.as_deref()), (state, sent_to), "{send}");
    }
}

#[tokio::test]
async fn the_maker_of_an_artifact_gets_the_draft_and_pictures_are_kept_while_used() {
    let (env, review, wt) = setup().await;
    let file = env.root().join("made.txt");
    std::fs::write(&file, "needle").unwrap();
    env.register_artifact(&wt, &file).await;
    // The first writer is recorded; a later one does not replace it.
    env.store
        .raw_conn()
        .execute("UPDATE artifacts SET createdBy = 'other'", [])
        .unwrap();
    env.register_artifact(&wt, &file).await;

    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    png.extend([0, 0, 0, 7, 0, 0, 0, 5]);
    let used = review
        .upload_comment_picture(&wt, png.clone())
        .await
        .unwrap();
    assert_eq!((used.width, used.height), (7, 5));
    png.push(1);
    let unused = review.upload_comment_picture(&wt, png).await.unwrap();
    let bad = review.upload_comment_picture(&wt, b"<svg>".to_vec()).await;
    assert_eq!(bad.unwrap_err().code(), "invalid_picture");

    let mut b = body("a", "made.txt");
    b.picture_id = Some(used.picture_id.clone());
    let (t, _) = review.create_comment_thread(&wt, b).await.unwrap();
    assert_eq!(t.messages[0].attached_to.as_deref(), Some("other"));

    for id in [&used.picture_id, &unused.picture_id] {
        let (path, mime) = review.comment_picture(&wt, id).await.unwrap();
        assert_eq!(mime, "image/png");
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(8 * 86_400);
        let f = std::fs::File::options().write(true).open(path).unwrap();
        f.set_modified(old).unwrap();
    }
    assert_eq!(review.sweep_comment_pictures().await, 1);
    assert!(review.comment_picture(&wt, &used.picture_id).await.is_ok());
    assert!(review
        .comment_picture(&wt, &unused.picture_id)
        .await
        .is_err());
}

#[tokio::test]
async fn re_anchoring_marks_open_threads_and_leaves_resolved_ones() {
    let (env, review, wt) = setup().await;
    std::fs::write(env.root().join("a.txt"), "needle\n").unwrap();
    create(&review, &wt, "open").await;
    create(&review, &wt, "done").await;
    review
        .begin_send(begin(&wt, "s", "main", &["done"]))
        .await
        .unwrap();
    review.finish_send("s", "main", None).await.unwrap();
    review.resolve_comment_thread("done").await.unwrap();
    review.flush_thread_events().await;

    std::fs::write(env.root().join("a.txt"), "gone\n").unwrap();
    review.on_watch_lagged().await;
    assert_eq!(review.flush_reanchor().await, 1);
    let anchor = |t: CommentThread| t.anchor.map(|a| a.state);
    assert_eq!(
        anchor(review.comment_thread("open").await.unwrap()),
        Some(vst_types::comment_anchor::AnchorState::Outdated)
    );
    assert_eq!(anchor(review.comment_thread("done").await.unwrap()), None);
}
