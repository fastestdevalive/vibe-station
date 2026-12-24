//! The send verbs and draft rules of the comment-thread tables.

use std::collections::HashSet;

use vst_store::comment_attach::AttachPick;
use vst_store::comment_sends::{BeginSpec, SendReceiver, StoredSend};
use vst_store::comment_threads::NewThread;
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::{CommentError, CommentTarget, CommentThread, MessageState};

const NOW: &str = "2026-01-01T00:00:00Z";

fn open() -> (tempfile::TempDir, StoreHandle) {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("t.db")).unwrap();
    (dir, store)
}

fn wt() -> ScopeKey {
    ScopeKey::worktree("w1")
}

fn set(ids: &[&str]) -> HashSet<String> {
    ids.iter().map(|s| s.to_string()).collect()
}

fn pick(fallback: &str, receivable: &[&str]) -> AttachPick {
    AttachPick {
        receivable: set(receivable),
        fallback: Some(fallback.into()),
    }
}

async fn create(store: &StoreHandle, id: &str, p: Option<AttachPick>) -> CommentThread {
    let target: CommentTarget = serde_json::from_value(serde_json::json!({
        "kind": "text", "surface": "file", "path": "a.rs", "pathKind": "repo",
        "lines": {"start": 1, "end": 1}, "quote": "q", "prefix": "", "suffix": "", "occurrence": 0
    }))
    .unwrap();
    store
        .create_comment_thread(NewThread {
            id: id.into(),
            scope: wt(),
            target,
            picture_id: None,
            message_id: format!("{id}-m1"),
            text: "text".into(),
            number: None,
            pick: p,
            now: NOW.into(),
        })
        .await
        .unwrap()
        .unwrap()
        .thread
}

async fn begin(
    store: &StoreHandle,
    send: &str,
    session: &str,
    ids: &[&str],
) -> Result<vst_store::comment_sends::Begun, CommentError> {
    let spec = BeginSpec {
        send_id: send.into(),
        scope: wt(),
        session_id: session.into(),
        thread_ids: ids.iter().map(|s| s.to_string()).collect(),
        receiver: SendReceiver::RichChat {
            allow_detached: false,
        },
    };
    let check = Box::new(|_: &StoredSend| Ok(()));
    store.begin_comment_send(spec, NOW, check).await.unwrap()
}

async fn thread(store: &StoreHandle, id: &str) -> CommentThread {
    store.get_comment_thread(id).await.unwrap().unwrap()
}

#[tokio::test]
async fn begin_is_all_or_nothing_and_repeats_the_same_answer() {
    let (_d, store) = open();
    create(&store, "t1", Some(pick("s1", &["s1"]))).await;
    create(&store, "t2", None).await;

    // t2 is detached: the whole send is refused and t1 stays a draft.
    assert_eq!(
        begin(&store, "send", "s1", &["t1", "t2"]).await,
        Err(CommentError::NotAttached)
    );
    assert_eq!(
        begin(&store, "send", "s1", &["t1", "gone"]).await,
        Err(CommentError::Changed { remaining: 1 })
    );
    assert_eq!(
        thread(&store, "t1").await.messages[0].state,
        MessageState::Draft
    );

    let first = begin(&store, "send", "s1", &["t1"]).await.unwrap();
    let again = begin(&store, "send", "s1", &["t1"]).await.unwrap();
    assert!(first.newly && !again.newly);
    assert_eq!(first.send, again.send);

    // While sending, the draft cannot change and the thread cannot resolve.
    let put = store
        .put_comment_draft("t1", "m2", "x", AttachPick::default(), NOW)
        .await
        .unwrap();
    assert_eq!(put.unwrap_err(), CommentError::Sending);
    let resolve = store
        .resolve_comment_thread("t1", "user", NOW)
        .await
        .unwrap();
    assert_eq!(resolve.unwrap_err(), CommentError::HasDraft);
}

#[tokio::test]
async fn finish_sends_once_and_restore_takes_back_only_unanswered_messages() {
    let (_d, store) = open();
    create(&store, "t1", Some(pick("s1", &["s1"]))).await;
    begin(&store, "send", "s1", &["t1"]).await.unwrap();
    let changed = store
        .finish_comment_send("send", "s1", Some("turn"), NOW)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(changed.len(), 1);
    // A repeat and a late cancel change nothing.
    let again = store
        .finish_comment_send("send", "s1", Some("turn"), NOW)
        .await;
    assert_eq!(again.unwrap(), Ok(Vec::new()));
    assert!(store
        .cancel_comment_send("send", set(&["s1"]), NOW)
        .await
        .unwrap()
        .is_empty());
    let m = thread(&store, "t1").await.messages[0].clone();
    assert_eq!(m.state, MessageState::Sent);
    assert_eq!((m.attached_to, m.turn_id.as_deref()), (None, Some("turn")));

    store
        .resolve_comment_thread("t1", "user", NOW)
        .await
        .unwrap()
        .unwrap();
    let done = store
        .restore_comment_send("send", pick("s1", &["s1"]), NOW)
        .await
        .unwrap();
    assert_eq!((done.restored, done.skipped), (1, 0));
    let t = thread(&store, "t1").await;
    assert_eq!(t.resolved_at, None);
    assert_eq!(t.messages[0].state, MessageState::Draft);
    assert_eq!(t.messages[0].attached_to.as_deref(), Some("s1"));

    // Nothing left in the send.
    let gone = store
        .finish_comment_send("send", "s1", None, NOW)
        .await
        .unwrap();
    assert_eq!(gone, Err(CommentError::Changed { remaining: 0 }));
}

#[tokio::test]
async fn cancel_keeps_the_attachment_follows_other_drafts_or_detaches() {
    let (_d, store) = open();
    // Kept: the session can still receive.
    create(&store, "t1", Some(pick("s1", &["s1", "s2"]))).await;
    begin(&store, "a", "s1", &["t1"]).await.unwrap();
    store
        .cancel_comment_send("a", set(&["s1", "s2"]), NOW)
        .await
        .unwrap();
    assert_eq!(
        thread(&store, "t1").await.messages[0]
            .attached_to
            .as_deref(),
        Some("s1")
    );

    // Follows: other drafts were attached to s2 meanwhile.
    begin(&store, "b", "s1", &["t1"]).await.unwrap();
    create(&store, "t2", Some(pick("s2", &["s1", "s2"]))).await;
    store
        .cancel_comment_send("b", set(&["s1", "s2"]), NOW)
        .await
        .unwrap();
    assert_eq!(
        thread(&store, "t1").await.messages[0]
            .attached_to
            .as_deref(),
        Some("s2")
    );

    // Detached: nobody can receive.
    begin(&store, "c", "s2", &["t1", "t2"]).await.unwrap();
    store.cancel_comment_send("c", set(&[]), NOW).await.unwrap();
    assert_eq!(thread(&store, "t1").await.messages[0].attached_to, None);
    assert_eq!(thread(&store, "t2").await.messages[0].send_id, None);
}

#[tokio::test]
async fn numbers_are_reused_only_for_a_deleted_highest_draft() {
    let (_d, store) = open();
    create(&store, "t1", None).await;
    assert_eq!(create(&store, "t2", None).await.number, 2);
    let deleted = store
        .delete_comment_draft("t2", NOW)
        .await
        .unwrap()
        .unwrap();
    assert!(deleted.thread_deleted);
    assert_eq!(create(&store, "t3", None).await.number, 2);
    // An existing id is the same thread.
    assert_eq!(create(&store, "t3", None).await.number, 2);
}
