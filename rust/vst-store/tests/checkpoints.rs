//! `turn_checkpoints` and `session_reverts` rows.

use vst_store::checkpoints::{RevertRecord, RevertState};
use vst_store::StoreHandle;
use vst_types::{ChatIds, CheckpointOff, TurnChange};

const T: &str = "2026-01-01T00:00:00.000Z";

#[tokio::test]
async fn turn_rows_finish_interrupt_and_delete() {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("t.db")).unwrap();
    for turn in ["done", "open"] {
        store
            .insert_turn("s", turn, "project-p", "/r", T)
            .await
            .unwrap();
    }
    let changes = vec![TurnChange {
        path: "a".into(),
        old_path: None,
        before: None,
        after: None,
        explained: true,
    }];
    store.finish_turn("s", "done", T, &changes).await.unwrap();
    store.mark_open_as_interrupted().await.unwrap();

    let rows = store.turns_of_session("s").await.unwrap();
    assert_eq!(rows[0].turn_id, "open");
    assert_eq!(rows[0].off, Some(CheckpointOff::Interrupted));
    assert_eq!((rows[1].off, &rows[1].changes), (None, &changes));

    store.delete_checkpoints_of_session("s").await.unwrap();
    assert!(store.turns_of_session("s").await.unwrap().is_empty());
}

#[tokio::test]
async fn revert_records_round_trip_and_change_state() {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("t.db")).unwrap();
    let record = RevertRecord {
        id: "r1".into(),
        session_id: "s".into(),
        state: RevertState::Applying,
        turn_id: "t".into(),
        old_chat: ChatIds::default(),
        new_chat: ChatIds::default(),
        old_origin: None,
        old_watermark: None,
        files: Vec::new(),
        undo_files: Vec::new(),
        replaced_draft: Some(vst_types::rest::revert::DraftContent {
            text: "secret words".into(),
            attachments: Vec::new(),
        }),
        message: Default::default(),
        repo_key: "project-p".into(),
        root: "/w".into(),
    };
    assert!(!format!("{record:?}").contains("secret words"));
    store.save_revert(&record, T).await.unwrap();
    assert_eq!(
        store.reverts_in_flight().await.unwrap(),
        std::slice::from_ref(&record)
    );

    store
        .set_revert_state("r1", RevertState::Active)
        .await
        .unwrap();

    assert!(store.reverts_in_flight().await.unwrap().is_empty());
    let latest = store.latest_revert("s").await.unwrap().unwrap();
    assert_eq!(latest.state, RevertState::Active);
    assert_eq!(latest.replaced_draft, record.replaced_draft);
}
