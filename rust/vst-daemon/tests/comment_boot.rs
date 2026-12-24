//! The boot orphan purge of comment threads is gated on this boot's manifest
//! migration, like the artifact one.

use std::sync::Arc;

use vst_review::ReviewHandle;
use vst_store::comment_threads::NewThread;
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::events::Broadcaster;
use vst_types::CommentTarget;

fn gone() -> ScopeKey {
    ScopeKey::worktree("no-such-worktree")
}

async fn seeded() -> (StoreHandle, ReviewHandle, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    let broadcaster = Broadcaster::new(16);
    let artifacts = vst_artifacts::ArtifactsHandle::new(
        store.clone(),
        broadcaster.clone(),
        Arc::new(vst_artifacts::StoreResolver::new(
            store.clone(),
            dir.path().join(".vibe-station"),
        )),
    );
    let review = ReviewHandle::new(store.clone(), broadcaster, artifacts);
    let target: CommentTarget = serde_json::from_value(serde_json::json!({
        "kind": "text", "surface": "file", "path": "a.rs", "pathKind": "repo",
        "lines": {"start": 1, "end": 1}, "quote": "q", "prefix": "", "suffix": "", "occurrence": 0
    }))
    .unwrap();
    store
        .create_comment_thread(NewThread {
            id: "orphan".into(),
            scope: gone(),
            target,
            picture_id: None,
            message_id: "orphan-m1".into(),
            text: "t".into(),
            number: None,
            pick: None,
            now: "2026-01-01T00:00:00Z".into(),
        })
        .await
        .unwrap()
        .unwrap();
    // A non-empty projects table, so only the migration gate can stop the sweep.
    store
        .raw_conn()
        .execute(
            "INSERT INTO projects (id, absolutePath, prefix, isGit, createdAt) VALUES ('p-other', '/x', 'x', 0, 't')",
            [],
        )
        .unwrap();
    (store, review, dir)
}

async fn threads_left(store: &StoreHandle) -> usize {
    store
        .list_comment_threads(&gone(), false, None)
        .await
        .unwrap()
        .len()
}

#[tokio::test]
async fn a_failed_migration_skips_the_purge_and_keeps_the_comments() {
    let (store, review, _dir) = seeded().await;
    let migration: Result<(), String> = Err("forced".into());
    let swept = review.purge_orphan_scopes_after_migration(&migration).await;
    assert_eq!(swept, None);
    assert_eq!(threads_left(&store).await, 1);
}

#[tokio::test]
async fn a_successful_migration_purges_comments_of_missing_scopes() {
    let (store, review, dir) = seeded().await;
    let migration = store
        .migrate_manifests(dir.path().join("projects"))
        .await
        .map_err(|e| e.to_string());
    assert!(migration.is_ok());
    let swept = review.purge_orphan_scopes_after_migration(&migration).await;
    assert_eq!(swept, Some(1));
    assert_eq!(threads_left(&store).await, 0);
}
