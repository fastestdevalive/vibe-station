//! Path safety of the Vibe file routes: nothing outside the working folder is
//! readable, the Vibe's own memory included.

use std::sync::Arc;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_routes::vibes::VibeRoutes;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::{CliId, VibeRecord};

fn routes(home: &std::path::Path, store: StoreHandle) -> VibeRoutes {
    let broadcaster = Broadcaster::new(16);
    VibeRoutes {
        service: vst_vibes::VibeService::new(
            store.clone(),
            broadcaster.clone(),
            home.join("vibes"),
            home.join("data/vibes"),
        ),
        store,
        broadcaster,
        json_registry: Arc::new(JsonAgentRegistry::new()),
        live: Default::default(),
        tmux: vst_proc::test_support::isolated_tmux(),
        paths: vst_agents::paths::Paths::with_home(home.join("data")),
        artifacts: None,
        terminal_delivery: None,
    }
}

async fn add_vibe(store: &StoreHandle, id: &str, folder: &std::path::Path) {
    store
        .add_vibe(VibeRecord {
            id: id.into(),
            name: id.into(),
            icon: "rocket".into(),
            folder: folder.display().to_string(),
            default_mode_id: None,
            default_cli: CliId::Claude,
            default_model: None,
            pinned_at: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            last_activity_at: None,
            chats: vec![],
        })
        .await
        .unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn reads_stay_inside_the_vibe_folder() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    let folder = home.join("vibes/scout");
    let memory = home.join("data/vibes/v1");
    std::fs::create_dir_all(folder.join(".claude")).unwrap();
    std::fs::create_dir_all(&memory).unwrap();
    std::fs::write(folder.join("notes.md"), "hi").unwrap();
    std::fs::write(folder.join(".claude/vst-hooks.json"), "{}").unwrap();
    std::fs::write(memory.join("MEMORY.md"), "secret").unwrap();
    std::os::unix::fs::symlink(&memory, folder.join("mem")).unwrap();
    std::os::unix::fs::symlink(&memory, home.join("vibes/swapped")).unwrap();

    let store = StoreHandle::open(home.join("vst.db")).unwrap();
    add_vibe(&store, "v1", &folder).await;
    add_vibe(&store, "v2", &home.join("vibes/swapped")).await;
    let r = routes(&home, store);

    let names: Vec<String> = r
        .tree("v1", None, None)
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect();
    assert!(names.contains(&"notes.md".to_string()), "{names:?}");
    assert!(!names.contains(&".claude".to_string()), "{names:?}");

    assert!(r.get_file("v1", "notes.md").await.is_ok());
    let secret = memory.join("MEMORY.md").display().to_string();
    for path in ["../../data/vibes/v1/MEMORY.md", "mem/MEMORY.md", &secret] {
        let err = r.get_file("v1", path).await.unwrap_err();
        assert_eq!(err.status, 403, "{path}");
        assert_eq!(r.stat_file("v1", path).await.unwrap_err().status, 403);
    }
    assert_eq!(
        r.tree("v1", Some("mem"), None).await.unwrap_err().status,
        403
    );
    // A Vibe folder swapped for a link serves nothing at all.
    assert_eq!(r.tree("v2", None, None).await.unwrap_err().status, 403);
    assert_eq!(r.get_file("v2", "MEMORY.md").await.unwrap_err().status, 403);
}

/// A file outside the folder is readable only by the Vibe it is an artifact of.
#[tokio::test]
async fn an_outside_artifact_is_readable_only_by_its_vibe() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().canonicalize().unwrap();
    for d in ["vibes/scout", "vibes/other", "data", "reports"] {
        std::fs::create_dir_all(home.join(d)).unwrap();
    }
    let report = home.join("reports/report.md");
    std::fs::write(&report, "findings").unwrap();

    let store = StoreHandle::open(home.join("vst.db")).unwrap();
    add_vibe(&store, "v1", &home.join("vibes/scout")).await;
    add_vibe(&store, "v2", &home.join("vibes/other")).await;
    let artifacts = vst_artifacts::ArtifactsHandle::new(
        store.clone(),
        Broadcaster::new(16),
        Arc::new(vst_artifacts::StoreResolver::new(
            store.clone(),
            home.join("data"),
        )),
    );
    artifacts
        .add_file(vst_types::artifacts::ScopeKey::vibe("v1"), report.clone())
        .await
        .unwrap();
    let mut r = routes(&home, store);
    r.artifacts = Some(artifacts);

    let path = report.display().to_string();
    assert!(r.get_file("v1", &path).await.is_ok());
    assert_eq!(r.get_file("v2", &path).await.unwrap_err().status, 403);
}
