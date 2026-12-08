//! Contract tests for `vst agent name` (Phase 3, 3.T2).
//!
//! ## Behavior contract
//!
//! - `vst agent name <title> --session=<id>` POSTs `{ "name": <title> }` to
//!   `/api/sessions/<id>/self-name` (root-relative `/sessions/...`; `api_path`
//!   adds the `/api` prefix).
//! - `applied:true` prints a `Named: <name>` line and returns `Ok(())` (exit 0).
//! - `vst worktree name <title> --worktree=<w> --session=<s>` POSTs
//!   `{ "name", "sessionId" }` to `/api/worktrees/<w>/self-name`; a skip still
//!   exits 0, a 404 exits 2.
//! - `applied:false` still returns `Ok(())` (exit 0) and prints
//!   `Already named: <name> (unchanged)`.
//! - A 404 maps to exit code 2; any other error maps to exit code 1.

use axum::extract::{Json, Path};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::Router;
use serde_json::json;
use std::env;
use std::sync::{Arc, Mutex};

use vst_cli::commands::agent::name::{
    parse_agent_name_options, run_agent_name, self_name_line, AgentNameOptions,
};
use vst_cli::commands::worktree::name::{parse_worktree_name_options, run_worktree_name};

/// Serializes mock-daemon tests that mutate the process-global `VST_DAEMON_URL`
/// env var (same pattern as `session_mode_contract.rs`).
static MOCK_DAEMON_URL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn test_agent_name_contract() {
    let _url_guard = MOCK_DAEMON_URL_LOCK.lock().unwrap();

    let captured: Arc<Mutex<Option<(String, serde_json::Value)>>> = Arc::new(Mutex::new(None));

    let app = Router::new()
        .route(
            "/health",
            get(|| async {
                Json(json!({ "ok": true, "version": "0.1.0", "port": 8888, "uptime": 1 }))
            }),
        )
        .route(
            "/api/sessions/:id/self-name",
            post({
                let captured = captured.clone();
                move |Path(id): Path<String>, Json(body): Json<serde_json::Value>| {
                    let captured = captured.clone();
                    async move {
                        if id == "s-404" {
                            return (
                                StatusCode::NOT_FOUND,
                                Json(json!({ "error": "no agent session with that id", "code": "not_found" })),
                            );
                        }
                        *captured.lock().unwrap() = Some((id.clone(), body));
                        if id == "s-skip" {
                            return (
                                StatusCode::OK,
                                Json(json!({
                                    "ok": true,
                                    "applied": false,
                                    "name": "user name",
                                    "reason": "user_named"
                                })),
                            );
                        }
                        (
                            StatusCode::OK,
                            Json(json!({
                                "ok": true,
                                "applied": true,
                                "name": "Fix tab badge"
                            })),
                        )
                    }
                }
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let base_url = format!("http://{addr}");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    env::set_var("VST_DAEMON_URL", &base_url);

    // applied:true — exact request body and `Named:` line.
    let opts = parse_agent_name_options(&[
        "Fix".to_string(),
        "tab".to_string(),
        "badge".to_string(),
        "--session=s-applied".to_string(),
    ])
    .expect("parse ok");
    assert!(run_agent_name(opts).await.is_ok(), "applied call exits 0");

    let (id, body) = captured.lock().unwrap().clone().expect("body captured");
    assert_eq!(id, "s-applied");
    assert_eq!(body, json!({ "name": "Fix tab badge" }));

    let applied = vst_types::rest::self_name::SelfNameResult {
        ok: true,
        applied: true,
        name: Some("Fix tab badge".to_string()),
        reason: None,
    };
    let line = self_name_line(&applied);
    assert_eq!(line, "Named: Fix tab badge");

    // applied:false — still exit 0, with the "unchanged" wording.
    let opts = AgentNameOptions {
        session: Some("s-skip".to_string()),
        name: "Fix tab badge".to_string(),
    };
    assert!(
        run_agent_name(opts).await.is_ok(),
        "skipped call exits 0 (idempotent)"
    );
    let (id, body) = captured.lock().unwrap().clone().expect("body captured");
    assert_eq!(id, "s-skip");
    assert_eq!(body, json!({ "name": "Fix tab badge" }));

    let skipped = vst_types::rest::self_name::SelfNameResult {
        ok: true,
        applied: false,
        name: Some("user name".to_string()),
        reason: Some(vst_types::rest::self_name::SelfNameSkip::UserNamed),
    };
    let line = self_name_line(&skipped);
    assert_eq!(line, "Already named: user name (unchanged)");

    // 404 — exit code 2, daemon's `error` text surfaced.
    let opts = AgentNameOptions {
        session: Some("s-404".to_string()),
        name: "Fix tab badge".to_string(),
    };
    let (msg, code) = run_agent_name(opts).await.expect_err("404");
    assert_eq!(code, 2);
    assert_eq!(msg, "no agent session with that id");

    env::remove_var("VST_DAEMON_URL");
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn test_worktree_name_contract() {
    let _url_guard = MOCK_DAEMON_URL_LOCK.lock().unwrap();

    let captured: Arc<Mutex<Option<(String, serde_json::Value)>>> = Arc::new(Mutex::new(None));
    let app = Router::new()
        .route(
            "/health",
            get(|| async {
                Json(json!({ "ok": true, "version": "0.1.0", "port": 8888, "uptime": 1 }))
            }),
        )
        .route(
            "/api/worktrees/:id/self-name",
            post({
                let captured = captured.clone();
                move |Path(id): Path<String>, Json(body): Json<serde_json::Value>| {
                    let captured = captured.clone();
                    async move {
                        if id == "w-404" {
                            return (
                                StatusCode::NOT_FOUND,
                                Json(json!({ "error": "no such session or worktree", "code": "not_found" })),
                            );
                        }
                        *captured.lock().unwrap() = Some((id, body));
                        (
                            StatusCode::OK,
                            Json(json!({ "ok": true, "applied": false, "name": "Mine", "reason": "user_named" })),
                        )
                    }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let base_url = format!("http://{}", listener.local_addr().expect("local addr"));
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    env::set_var("VST_DAEMON_URL", &base_url);

    let args = |w: &str| {
        parse_worktree_name_options(&[
            "Draft".to_string(),
            "polish".to_string(),
            format!("--worktree={w}"),
            "--session=s1".to_string(),
        ])
        .expect("parse ok")
    };

    assert!(
        run_worktree_name(args("w1")).await.is_ok(),
        "a skip still exits 0"
    );
    let (id, body) = captured.lock().unwrap().clone().expect("body captured");
    assert_eq!(id, "w1");
    assert_eq!(body, json!({ "name": "Draft polish", "sessionId": "s1" }));

    let (msg, code) = run_worktree_name(args("w-404")).await.expect_err("404");
    assert_eq!(code, 2);
    assert_eq!(msg, "no such session or worktree");

    env::remove_var("VST_DAEMON_URL");
}
