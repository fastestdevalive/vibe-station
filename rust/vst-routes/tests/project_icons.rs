//! Project icon regression tests: `--if-unset` race/exclusivity and
//! `GET /projects/:id/icon` symlink-swap re-validation + SVG hardening headers.

use std::sync::Arc;

use axum::http::{header, StatusCode};
use axum::response::IntoResponse;
use tempfile::tempdir;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_git::paths::Paths;
use vst_routes::artifact_response::{harden, ARTIFACT_CSP};
use vst_routes::projects::{ProjectRouteError, ProjectRoutes};
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::rest::projects::PostProjectIconBody;
use vst_types::ProjectRecord;

fn test_env() -> (tempfile::TempDir, StoreHandle, Broadcaster, ProjectRoutes) {
    let dir = tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    let broadcaster = Broadcaster::new(32);
    let json_registry = Arc::new(JsonAgentRegistry::new());
    let tmux = vst_proc::test_support::isolated_tmux();
    let paths = Paths::with_home(dir.path().join(".vibe-station"));
    let routes = ProjectRoutes::new(
        store.clone(),
        broadcaster.clone(),
        json_registry,
        tmux,
        4000,
        Default::default(),
    )
    .with_paths(paths);
    (dir, store, broadcaster, routes)
}

fn make_project(id: &str, root: &std::path::Path) -> ProjectRecord {
    ProjectRecord {
        id: id.to_string(),
        absolute_path: root.to_string_lossy().to_string(),
        prefix: "p".to_string(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        hidden: None,
        direct_session_seq: Some(0),
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
        worktrees: vec![],
        direct_sessions: vec![],
    }
}

#[tokio::test]
async fn startup_backfill_finds_the_repo_icon_and_leaves_a_chosen_glyph_alone() {
    let (dir, store, _broadcaster, routes) = test_env();
    let with_icon = |name: &str| {
        let root = dir.path().join(name);
        std::fs::create_dir_all(root.join("web-ui/public/icons")).unwrap();
        std::fs::write(root.join("web-ui/public/icons/icon-192.png"), b"png").unwrap();
        std::fs::write(root.join("favicon.ico"), b"ico").unwrap();
        root
    };
    let unset = make_project("p1", &with_icon("a"));
    let mut chosen = make_project("p2", &with_icon("b"));
    chosen.icon_placeholder = Some("code".into());
    let ios_root = dir.path().join("c");
    let set = ios_root.join("App/Assets.xcassets/AppIcon.appiconset");
    std::fs::create_dir_all(&set).unwrap();
    std::fs::write(set.join("small.png"), b"1").unwrap();
    std::fs::write(set.join("big.png"), b"123").unwrap();
    for p in [unset, chosen, make_project("p3", &ios_root)] {
        store.add_project(p).await.unwrap();
    }

    routes.backfill_project_icons().await;

    let icon = |id: &'static str| {
        let store = store.clone();
        async move { store.get_project(id).await.unwrap().icon }
    };
    assert_eq!(
        icon("p1").await.as_deref(),
        Some("file:web-ui/public/icons/icon-192.png")
    );
    assert_eq!(icon("p2").await, None);
    assert_eq!(
        icon("p3").await.as_deref(),
        Some("file:App/Assets.xcassets/AppIcon.appiconset/big.png")
    );
}

#[tokio::test]
async fn post_project_icon_if_unset_race_and_exclusivity() {
    let (dir, store, _broadcaster, routes) = test_env();
    let proj_dir = dir.path().join("proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    std::fs::write(proj_dir.join("icon.svg"), b"<svg/>").unwrap();
    store
        .add_project(make_project("p1", &proj_dir))
        .await
        .unwrap();

    // Both path and placeholder -> icon_invalid
    let err = routes
        .post_project_icon(
            "p1",
            PostProjectIconBody {
                path: Some("icon.svg".into()),
                placeholder: Some("code".into()),
                if_unset: false,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(ref m) if m == "icon_invalid"));

    // Race two concurrent --if-unset calls: one wins, one gets 409 icon_already_set.
    let (r1, r2) = tokio::join!(
        routes.post_project_icon(
            "p1",
            PostProjectIconBody {
                path: Some("icon.svg".into()),
                placeholder: None,
                if_unset: true,
            }
        ),
        routes.post_project_icon(
            "p1",
            PostProjectIconBody {
                path: None,
                placeholder: Some("code".into()),
                if_unset: true,
            }
        )
    );
    let ok_count = usize::from(r1.is_ok()) + usize::from(r2.is_ok());
    let conflict_count = usize::from(matches!(
        r1,
        Err(ProjectRouteError::Conflict { ref message, .. }) if message == "icon_already_set"
    )) + usize::from(matches!(
        r2,
        Err(ProjectRouteError::Conflict { ref message, .. }) if message == "icon_already_set"
    ));
    assert_eq!(ok_count, 1);
    assert_eq!(conflict_count, 1);
}

#[tokio::test]
async fn get_project_icon_revalidates_symlink_swap_and_hardens_svg_headers() {
    let (dir, store, _broadcaster, routes) = test_env();
    let proj_dir = dir.path().join("proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    let svg_bytes = b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>";
    std::fs::write(proj_dir.join("logo.svg"), svg_bytes).unwrap();
    store
        .add_project(make_project("p1", &proj_dir))
        .await
        .unwrap();

    routes
        .post_project_icon(
            "p1",
            PostProjectIconBody {
                path: Some("logo.svg".into()),
                placeholder: None,
                if_unset: true,
            },
        )
        .await
        .unwrap();

    let (bytes, mime) = routes.get_project_icon("p1").await.unwrap();
    assert_eq!(mime, "image/svg+xml");
    assert_eq!(bytes, svg_bytes);

    let resp = harden(([(header::CONTENT_TYPE, mime)], bytes).into_response());
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
        "nosniff"
    );
    assert_eq!(
        resp.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
        ARTIFACT_CSP
    );
    assert_eq!(
        resp.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );

    // Swap logo.svg with a symlink pointing outside project root -> rejected on read.
    let outside = dir.path().join("secret.svg");
    std::fs::write(&outside, b"<svg/>").unwrap();
    std::fs::remove_file(proj_dir.join("logo.svg")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, proj_dir.join("logo.svg")).unwrap();

    #[cfg(unix)]
    {
        let err = routes.get_project_icon("p1").await.unwrap_err();
        assert!(matches!(err, ProjectRouteError::AccessDenied(_)));
    }
}
