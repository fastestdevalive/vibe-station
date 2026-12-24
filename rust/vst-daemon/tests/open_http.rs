//! In-process HTTP + WS journey for `POST /api/open` choice, folder, nested prefix,
//! worktree, symlink resolution, and old-client default.

mod common;

use std::time::Duration;

use axum::http::StatusCode;
use futures::StreamExt;
use serde_json::json;
use tokio::net::TcpListener;
use tokio_tungstenite::{connect_async, tungstenite::Message};
use vst_git::paths::Paths;
use vst_types::events::ServerEvent;
use vst_types::ws::ServerMessage;

use common::journey::{make_project, make_worktree, JourneyEnv};

#[tokio::test]
async fn open_choice_journey() {
    let mut env = JourneyEnv::new();
    let paths = Paths::with_home(env.home.clone());

    let outer = env.home.join("outer");
    let nested = outer.join("packages").join("inner");
    let deep = nested.join("src");
    let submod = outer.join("submod");
    let submod_sub = submod.join("nested");
    std::fs::create_dir_all(&deep).unwrap();
    std::fs::create_dir_all(&submod_sub).unwrap();
    std::fs::write(submod.join(".git"), "gitdir: ../.git/modules/submod\n").unwrap();

    let wt_root = paths.worktree_path("outer", "wt-1");
    let wt_sub = wt_root.join("apps").join("web");
    std::fs::create_dir_all(&wt_sub).unwrap();

    let mut proj = make_project("outer", &outer, true);
    proj.worktrees.push(make_worktree("wt-1", &wt_root, "feat"));
    env.store.add_project(proj).await.unwrap();

    // 1. Exact path -> project, no dir.
    let (status, exact) = env
        .post_json("/api/open", json!({ "path": outer, "as": "auto" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(exact["projectId"], "outer");
    assert!(exact["worktreeId"].is_null());
    assert!(exact["dir"].is_null());

    // 2. Prefix with `as: "auto"` -> 409 choice_needed with submodule flag.
    let (status, choice) = env
        .post_json("/api/open", json!({ "path": submod_sub, "as": "auto" }))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(choice["projectId"], "outer");
    assert_eq!(choice["dir"], "submod/nested");
    assert_eq!(choice["submodule"], true);

    // 3. Prefix with `as: "folder"` -> Navigate event with dir, no new project.
    env.drain_events();
    let (status, folder_res) = env
        .post_json("/api/open", json!({ "path": deep, "as": "folder" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(folder_res["projectId"], "outer");
    assert_eq!(folder_res["dir"], "packages/inner/src");
    assert_eq!(env.store.get_all_projects().await.len(), 1);
    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::Navigate {
                project_id: Some(pid),
                dir: Some(d),
                ..
            } if pid == "outer" && d == "packages/inner/src"
        )
    })
    .await;

    // Newly connected WS client receives the replayed Navigate with `dir`.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve_router = env.router.clone();
    let serve_handle = tokio::spawn(async move {
        axum::serve(listener, serve_router.into_make_service())
            .await
            .unwrap();
    });
    let (mut ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
    let replayed = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Text(txt) = msg {
                if let Ok(ServerMessage::Navigate {
                    project_id: Some(pid),
                    dir: Some(d),
                    ..
                }) = serde_json::from_str::<ServerMessage>(&txt)
                {
                    if pid == "outer" && d == "packages/inner/src" {
                        return true;
                    }
                }
            }
        }
        false
    })
    .await
    .expect("timed out waiting for replayed Navigate");
    assert!(replayed, "WS replay did not carry Navigate with dir");
    serve_handle.abort();

    // 4. Nested project: longest prefix wins.
    let (status, nested_res) = env
        .post_json("/api/open", json!({ "path": nested, "as": "project" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(nested_res["projectId"], "inner");

    let (status, deep_choice) = env
        .post_json("/api/open", json!({ "path": deep, "as": "auto" }))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(deep_choice["projectId"], "inner");
    assert_eq!(deep_choice["dir"], "src");

    // 5. Worktree root opens worktree; subdir with folder succeeds, with project errors.
    let (status, wt_exact) = env
        .post_json("/api/open", json!({ "path": wt_root, "as": "auto" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(wt_exact["projectId"], "outer");
    assert_eq!(wt_exact["worktreeId"], "wt-1");
    assert!(wt_exact["dir"].is_null());

    let (status, _) = env
        .post_json("/api/open", json!({ "path": wt_sub, "as": "project" }))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, wt_folder) = env
        .post_json("/api/open", json!({ "path": wt_sub, "as": "folder" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(wt_folder["worktreeId"], "wt-1");
    assert_eq!(wt_folder["dir"], "apps/web");

    // 6. Symlink resolves to canonical dir.
    #[cfg(unix)]
    {
        let link = env.home.join("link-to-deep");
        std::os::unix::fs::symlink(&deep, &link).unwrap();
        let (status, sym_res) = env
            .post_json("/api/open", json!({ "path": link, "as": "folder" }))
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(sym_res["projectId"], "inner");
        assert_eq!(sym_res["dir"], "src");
    }

    // 7. Old client (no `as`) on prefix registers a new project.
    let old_sub = outer.join("legacy-sub");
    std::fs::create_dir_all(&old_sub).unwrap();
    let (status, old_res) = env.post_json("/api/open", json!({ "path": old_sub })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(old_res["projectId"], "legacy-sub");

    // 8. `as: "folder"` outside any project -> 404.
    let outside = env.home.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    let (status, _) = env
        .post_json("/api/open", json!({ "path": outside, "as": "folder" }))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
