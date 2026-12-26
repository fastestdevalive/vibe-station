//! Session home tests: `HomeId`, `SessionHome`, `VibeRecord` cache/persistence,
//! single-writer UPSERT, and zero-project boot purges.

use vst_store::artifacts::ArtifactWrite;
use vst_store::StoreHandle;
use vst_testkit::session_record;
use vst_types::artifacts::{AddedVia, ScopeKey};
use vst_types::{
    CliId, HomeId, LifecycleState, ProjectRecord, SessionHome, SessionLifecycle, VibeRecord,
};

fn vibe(id: &str) -> VibeRecord {
    VibeRecord {
        id: id.into(),
        name: "Scout".into(),
        icon: "bot".into(),
        folder: format!("/tmp/{id}"),
        default_cli: CliId::Claude,
        default_mode_id: None,
        default_model: None,
        pinned_at: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        last_activity_at: None,
        chats: vec![],
    }
}

fn project(id: &str) -> ProjectRecord {
    ProjectRecord {
        id: id.into(),
        absolute_path: format!("/tmp/{id}"),
        prefix: "vs".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: None,
        worktrees: vec![],
        next_worktree_num: None,
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    }
}

#[tokio::test]
async fn vibe_chat_saved_cached_and_reloaded_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("vibe-station.db");

    {
        let store = StoreHandle::open(&db_path).unwrap();
        let mut v = vibe("v1");
        let mut chat = session_record("vc-1");
        chat.home = HomeId::Vibe("v1".into());
        chat.cli = Some(CliId::Claude);
        v.chats.push(chat);
        store.add_vibe(v).await.unwrap();

        let (home, found) = store.find_session("vc-1").await.unwrap();
        assert!(matches!(home, SessionHome::Vibe(_)));
        assert_eq!(found.home, HomeId::Vibe("v1".into()));
        assert!(store.find_session_cached("vc-1").is_some());
        assert!(store.session_exists("vc-1").await);

        // Fast-path lifecycle & activity updates work for Vibe home.
        assert!(store
            .update_session_lifecycle(
                &HomeId::Vibe("v1".into()),
                "vc-1",
                SessionLifecycle {
                    state: LifecycleState::Working,
                    reason: None,
                    last_transition_at: "2026-01-02T00:00:00.000Z".into(),
                },
            )
            .await
            .unwrap());
        assert!(store
            .update_session_activity(
                &HomeId::Vibe("v1".into()),
                "vc-1",
                "2026-01-02T00:00:05.000Z",
                None,
                None,
                None,
            )
            .await
            .unwrap());

        // mutate_vibe UPSERT preserves activity timestamp (single writer).
        store
            .mutate_vibe("v1", |vr| {
                vr.name = "Scout 2".into();
                Ok(vr.clone())
            })
            .await
            .unwrap();
    }

    // Reopen fresh StoreHandle (simulates daemon restart).
    let reopened = StoreHandle::open(&db_path).unwrap();
    let (home, reloaded) = reopened.find_session("vc-1").await.unwrap();
    assert_eq!(home.vibe().unwrap().name, "Scout 2");
    assert_eq!(reloaded.lifecycle.state, LifecycleState::Working);
    assert_eq!(
        reloaded.last_activity_at.as_deref(),
        Some("2026-01-02T00:00:05.000Z")
    );
}

#[tokio::test]
async fn write_project_full_leaves_vibe_rows_intact() {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();

    let mut v = vibe("v1");
    let mut chat = session_record("vc-1");
    chat.home = HomeId::Vibe("v1".into());
    v.chats.push(chat);
    store.add_vibe(v).await.unwrap();

    let mut p = project("p1");
    p.direct_sessions.push(session_record("ps-1"));
    store.add_project(p).await.unwrap();
    store
        .mutate_project("p1", |pr| {
            pr.direct_sessions.clear();
            Ok(pr.clone())
        })
        .await
        .unwrap();

    assert!(store.find_session("vc-1").await.is_some());
    assert!(store.find_session("ps-1").await.is_none());
}

#[tokio::test]
async fn boot_purges_with_zero_projects_keep_vibe_sessions_and_artifacts() {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();

    let mut v = vibe("v1");
    let mut chat = session_record("vc-1");
    chat.home = HomeId::Vibe("v1".into());
    v.chats.push(chat);
    store.add_vibe(v).await.unwrap();

    // Insert a scheduled message for vc-1 and an artifact for vibe v1 + an orphan vibe v-gone.
    store
        .insert_scheduled_message(
            "sm-1",
            "vc-1",
            "ping",
            None,
            "2099-01-01T00:00:00.000Z",
            "2026-01-01T00:00:00.000Z",
            None,
            false,
            None,
        )
        .await
        .unwrap();

    store
        .upsert_artifact(ArtifactWrite {
            id: "art-live".into(),
            scope: ScopeKey::vibe("v1"),
            path: "/tmp/out.md".into(),
            path_key: "/tmp/out.md".into(),
            in_repo: false,
            hash: Some("h1".into()),
            size: Some(10),
            mtime_ms: Some(1),
            writer: Some("vc-1".into()),
            added_via: AddedVia::Capture,
            now: "2026-01-01T00:00:00.000Z".into(),
        })
        .await
        .unwrap();
    store
        .upsert_artifact(ArtifactWrite {
            id: "art-orphan".into(),
            scope: ScopeKey::vibe("v-gone"),
            path: "/tmp/old.md".into(),
            path_key: "/tmp/old.md".into(),
            in_repo: false,
            hash: Some("h2".into()),
            size: Some(10),
            mtime_ms: Some(1),
            writer: None,
            added_via: AddedVia::Capture,
            now: "2026-01-01T00:00:00.000Z".into(),
        })
        .await
        .unwrap();

    assert_eq!(
        store
            .purge_scheduled_messages_for_missing_sessions()
            .await
            .unwrap(),
        0
    );
    assert_eq!(store.purge_orphan_artifacts().await.unwrap(), 1);
    assert_eq!(store.count_pending_schedule_rows("vc-1").await.unwrap(), 1);
    assert_eq!(
        store
            .list_artifacts(&ScopeKey::vibe("v1"))
            .await
            .unwrap()
            .len(),
        1
    );
}
