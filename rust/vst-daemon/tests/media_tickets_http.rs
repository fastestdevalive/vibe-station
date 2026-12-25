//! Media tickets through the assembled router (`oneshot`, no port bound).

use std::net::SocketAddr;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use axum::response::Response;
use axum::Router;
use tempfile::{tempdir, TempDir};
use tower::ServiceExt;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_app, BuildServerOptions};
use vst_git::paths::Paths;
use vst_routes::auth::{mint_token, AuthState};
use vst_store::StoreHandle;
use vst_types::domain::{ProjectRecord, TokenScope};
use vst_types::events::Broadcaster;
use vst_types::{LifecycleState, SessionLifecycle, SessionRecord, SessionType, WorktreeRecord};

const ISO: &str = "2026-01-01T00:00:00.000Z";

struct Env {
    _tmp: TempDir,
    project: PathBuf,
    worktree: PathBuf,
    /// Outside every root (and outside the daemon's home).
    outside: PathBuf,
    router: Router,
    desktop: String,
    cli: String,
}

/// The session `sd1`, through which the project registers artifacts.
fn direct_session() -> SessionRecord {
    SessionRecord {
        id: "sd1".into(),
        worktree_id: None,
        home: vst_types::HomeId::Project("p1".into()),
        is_main: false,
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: "sd1-pane".into(),
        use_tmux: true,
        channel: None,
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: ISO.into(),
        },
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        pinned_at: None,
        initial_prompt: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        draft_prompt: None,
        draft_config: None,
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

fn worktree_record() -> WorktreeRecord {
    WorktreeRecord {
        name_source: None,
        id: "w1".into(),
        name: None,
        branch: "feat-w1".into(),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "a".repeat(40),
        created_at: ISO.into(),
        pinned_at: None,
        hidden_at: None,
        sort_order: 0.0,
        terminal_seq: Some(0),
        agent_seq: Some(0),
        lsp_enabled: None,
        sessions: vec![],
        open_files: vec![],
    }
}

/// A daemon with auth on, network access on, and one project holding
/// `clip.mp4` and `notes.txt`, with a worktree `w1` holding its own `clip.mp4`.
async fn env() -> Env {
    let tmp = tempdir().unwrap();
    let project = tmp.path().join("proj");
    let outside = tmp.path().join("outside");
    let paths = Paths::with_home(tmp.path().join("home").join(".vibe-station"));
    let worktree = paths.worktree_path("p1", "w1");
    for dir in [&project, &outside, &worktree] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(worktree.join("clip.mp4"), b"0123456789").unwrap();
    std::fs::write(outside.join("secret.mp4"), b"secret").unwrap();
    std::fs::write(project.join("clip.mp4"), b"0123456789").unwrap();
    std::fs::write(project.join("notes.txt"), b"text").unwrap();

    let store = StoreHandle::open(tmp.path().join("test.db")).unwrap();
    store
        .add_project(ProjectRecord {
            id: "p1".into(),
            absolute_path: project.to_string_lossy().into(),
            prefix: "p".into(),
            is_git: false,
            default_branch: None,
            created_at: ISO.into(),
            hidden: None,
            direct_sessions: vec![direct_session()],
            direct_session_seq: Some(1),
            worktrees: vec![worktree_record()],
            next_worktree_num: Some(2),
            lsp_enabled: None,
            open_files: vec![],
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
        })
        .await
        .unwrap();

    let auth = AuthState::new("super-secret-token", 0);
    let desktop = mint_token(TokenScope::Tauri, &auth, None);
    let cli = mint_token(TokenScope::Cli, &auth, None);
    let router = build_app(BuildServerOptions {
        network: NetworkControl::fixed(true),
        port: 0,
        auth_state: Some(auth),
        no_auth: false,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store,
        broadcaster: Broadcaster::new(16),
        json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths,
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".to_string()),
        update: vst_daemon::update::UpdateService::for_tests(tmp.path()),
    });
    Env {
        _tmp: tmp,
        project,
        worktree,
        outside,
        router,
        desktop,
        cli,
    }
}

async fn send(env: &Env, req: Request<Body>) -> Response {
    env.router.clone().oneshot(req).await.unwrap()
}

async fn mint(env: &Env, token: &str, path: &str) -> Response {
    mint_at(
        env,
        token,
        "projects/p1",
        serde_json::json!({ "path": path }),
    )
    .await
}

async fn mint_at(env: &Env, token: &str, scope: &str, json: serde_json::Value) -> Response {
    send(
        env,
        authed(
            token,
            Request::post(format!("/api/{scope}/media-tickets")),
            json,
        ),
    )
    .await
}

fn authed(
    token: &str,
    req: axum::http::request::Builder,
    json: serde_json::Value,
) -> Request<Body> {
    req.header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(json.to_string()))
        .unwrap()
}

/// Mint (expecting success) and return the ticket URL.
async fn ticket(env: &Env, scope: &str, json: serde_json::Value) -> String {
    let resp = mint_at(env, &env.desktop, scope, json).await;
    assert_eq!(resp.status(), StatusCode::CREATED);
    let json: serde_json::Value = serde_json::from_slice(&body(resp).await).unwrap();
    json["url"].as_str().unwrap().to_string()
}

async fn get_status(env: &Env, url: &str) -> StatusCode {
    let req = Request::get(url).body(Body::empty()).unwrap();
    send(env, req).await.status()
}

/// Put a symlink to the video outside the root where `clip` was.
fn swap_for_outside_link(env: &Env, clip: &Path) {
    std::fs::remove_file(clip).unwrap();
    symlink(env.outside.join("secret.mp4"), clip).unwrap();
}

async fn body(resp: Response) -> Vec<u8> {
    axum::body::to_bytes(resp.into_body(), 4096)
        .await
        .unwrap()
        .to_vec()
}

#[tokio::test]
async fn a_ticket_streams_the_video_without_a_token() {
    let env = env().await;
    let resp = mint(&env, &env.desktop, "clip.mp4").await;
    assert_eq!(resp.status(), StatusCode::CREATED);
    let json: serde_json::Value = serde_json::from_slice(&body(resp).await).unwrap();
    assert!(json["expiresAt"].is_string());
    let url = json["url"].as_str().unwrap().to_string();
    assert!(url.starts_with("/api/media/"));

    let req = Request::get(&url)
        .header("range", "bytes=2-5")
        .header("origin", "tauri://localhost")
        .body(Body::empty())
        .unwrap();
    let resp = send(&env, req).await;
    assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        resp.headers()["access-control-allow-origin"],
        "tauri://localhost"
    );
    // A re-rendered video keeps its name, so the player must revalidate.
    assert_eq!(resp.headers()["cache-control"], "no-cache");
    assert_eq!(body(resp).await, b"2345");

    let resp = send(&env, Request::head(&url).body(Body::empty()).unwrap()).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()["content-length"], "10");

    // Only GET/HEAD skip the token check.
    let resp = send(&env, Request::post(&url).body(Body::empty()).unwrap()).await;
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

    let unknown = Request::get("/api/media/nope").body(Body::empty()).unwrap();
    assert_eq!(send(&env, unknown).await.status(), StatusCode::NOT_FOUND);

    // A leaked ticket is useless off the machine.
    let tunnel = Request::get(&url)
        .header("cf-connecting-ip", "1.2.3.4")
        .body(Body::empty())
        .unwrap();
    assert_eq!(send(&env, tunnel).await.status(), StatusCode::FORBIDDEN);
    let mut lan = Request::get(&url).body(Body::empty()).unwrap();
    lan.extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([192, 168, 1, 5], 4000))));
    assert_eq!(send(&env, lan).await.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn minting_is_desktop_only_and_refuses_what_the_file_route_refuses() {
    let env = env().await;
    let status = |token: &str, path: &str| {
        let (env, token, path) = (&env, token.to_string(), path.to_string());
        async move { mint(env, &token, &path).await.status() }
    };
    assert_eq!(status(&env.cli, "clip.mp4").await, StatusCode::FORBIDDEN);
    assert_eq!(
        status(&env.desktop, "../outside.mp4").await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(&env.desktop, "gone.mp4").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        status(&env.desktop, "notes.txt").await,
        StatusCode::UNPROCESSABLE_ENTITY
    );
}

#[tokio::test]
async fn serving_re_checks_that_the_file_is_still_inside_the_root() {
    let env = env().await;
    for (scope, root) in [
        ("projects/p1", &env.project),
        ("worktrees/w1", &env.worktree),
    ] {
        let url = ticket(&env, scope, serde_json::json!({ "path": "clip.mp4" })).await;
        assert_eq!(get_status(&env, &url).await, StatusCode::OK, "{scope}");
        swap_for_outside_link(&env, &root.join("clip.mp4"));
        assert_eq!(
            get_status(&env, &url).await,
            StatusCode::FORBIDDEN,
            "{scope}"
        );
    }
}

#[tokio::test]
async fn an_outside_video_needs_a_live_artifact_on_every_request() {
    let env = env().await;
    let path = std::fs::canonicalize(env.outside.join("secret.mp4")).unwrap();
    let want = serde_json::json!({ "path": path, "absolute": true });

    let add = serde_json::json!({ "spawnToken": "sd1", "paths": [path] });
    let req = authed(&env.desktop, Request::post("/api/artifacts"), add);
    let resp = send(&env, req).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let added: serde_json::Value = serde_json::from_slice(&body(resp).await).unwrap();
    let id = added["results"][0]["artifact"]["id"].as_str().unwrap();

    let url = ticket(&env, "projects/p1", want.clone()).await;
    assert_eq!(get_status(&env, &url).await, StatusCode::OK);

    let remove = Request::delete(format!("/api/artifacts/{id}"));
    let req = authed(&env.desktop, remove, serde_json::Value::Null);
    assert_eq!(send(&env, req).await.status(), StatusCode::OK);
    assert_eq!(get_status(&env, &url).await, StatusCode::FORBIDDEN);
    let resp = mint_at(&env, &env.desktop, "projects/p1", want).await;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);
}
