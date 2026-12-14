//! HTTP-level tests for `GET /api/doctor` and `POST /api/oobe/step2`.
//!
//! Follows `worktree_routes_http.rs` pattern: `vst_daemon::server::build_app` +
//! `tower::ServiceExt::oneshot`, `tempfile::tempdir()` for isolation, no real
//! TCP port is bound. `no_auth = true` so no token is needed.

use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use tempfile::tempdir;
use tower::ServiceExt;

use vst_agents::home::with_home;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_git::paths::Paths;
use vst_scm::provider::{BoxFuture, ScmProvider};
use vst_scm::remote::{RemoteClass, ResolvedRemote, ScmRepo};
use vst_scm::{ForgeDiagnosis, PollBatchOutcome, ToolCheck};
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::rest::doctor::DoctorReport;
use vst_types::rest::oobe::OobeStateResponse;
use vst_types::ForgeProvider;

use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_app, build_state, router_from_state, BuildServerOptions};

fn make_opts(tmp: &std::path::Path, store: StoreHandle) -> BuildServerOptions {
    let broadcaster = Broadcaster::new(16);
    let json_registry = Arc::new(JsonAgentRegistry::<JsonAgentSession>::new());
    let paths = Paths::with_home(tmp.to_path_buf());
    BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: None,
        no_auth: true,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store,
        broadcaster,
        json_registry,
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths,
        limits: vst_harness_limits::LimitsHandle::inert(
            vst_types::events::Broadcaster::new(16),
            "test".to_string(),
        ),
        update: vst_daemon::update::UpdateService::for_tests(tmp),
    }
}

/// The app with an empty forge registry, so doctor runs no real `gh`/`glab`.
fn app_without_forges(opts: BuildServerOptions) -> axum::Router {
    let mut state = build_state(opts);
    state.scm = Arc::new(vst_scm::Multi::with_providers(Vec::new()));
    router_from_state(state)
}

#[tokio::test]
async fn test_get_api_doctor_returns_report_with_checks() {
    let tmp = tempdir().unwrap();
    let _guard = with_home(tmp.path().to_path_buf());

    let db_path = tmp.path().join("test.db");
    let store = StoreHandle::open(&db_path).unwrap();

    let router = app_without_forges(make_opts(tmp.path(), store));

    let resp = router
        .oneshot(
            Request::builder()
                .uri("/api/doctor")
                .method("GET")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);

    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let report: DoctorReport = serde_json::from_slice(&bytes).unwrap();

    assert!(
        report.checks.len() >= 9,
        "Expected at least 9 checks, got {}",
        report.checks.len()
    );

    let names: Vec<&str> = report.checks.iter().map(|c| c.name.as_str()).collect();
    assert!(names.contains(&"tmux"));
    assert!(names.contains(&"git"));
    assert!(names.contains(&"daemon-reachable"));
    assert!(names.contains(&"plugin-claude"));
    assert!(names.contains(&"cloudflared"));
    assert!(names.contains(&"tailscale"));
    assert!(names.contains(&"orphan-sessions"));
    assert!(names.contains(&"orphan-worktrees"));
}

#[tokio::test]
async fn test_post_api_oobe_step2_advances_to_step_3() {
    let tmp = tempdir().unwrap();
    let _guard = with_home(tmp.path().to_path_buf());

    let db_path = tmp.path().join("test.db");
    let store = StoreHandle::open(&db_path).unwrap();

    let router = build_app(make_opts(tmp.path(), store));

    // Confirm step 1 first
    let projects_dir = tmp.path().join("projects");
    std::fs::create_dir_all(&projects_dir).unwrap();
    let step1_body = serde_json::json!({
        "defaultProjectsDir": projects_dir.to_string_lossy().to_string()
    });

    let resp1 = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/oobe/step1")
                .method("POST")
                .header("content-type", "application/json")
                .body(Body::from(step1_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp1.status(), StatusCode::OK);

    // Confirm step 2
    let resp2 = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/oobe/step2")
                .method("POST")
                .header("content-type", "application/json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp2.status(), StatusCode::OK);

    let bytes = axum::body::to_bytes(resp2.into_body(), usize::MAX)
        .await
        .unwrap();
    let val: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(val, serde_json::json!({ "ok": true }));

    // Verify GET /api/oobe/state shows currentStep: 3
    let resp_state = router
        .oneshot(
            Request::builder()
                .uri("/api/oobe/state")
                .method("GET")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_state.status(), StatusCode::OK);

    let bytes = axum::body::to_bytes(resp_state.into_body(), usize::MAX)
        .await
        .unwrap();
    let state: OobeStateResponse = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(state.current_step, 3);
}

#[tokio::test]
async fn test_post_kill_orphan_session_rejects_names_that_are_not_orphans() {
    let tmp = tempdir().unwrap();
    let _guard = with_home(tmp.path().to_path_buf());
    let store = StoreHandle::open(tmp.path().join("test.db")).unwrap();
    let router = build_app(make_opts(tmp.path(), store));

    let resp = router
        .oneshot(
            Request::builder()
                .uri("/api/doctor/orphan-sessions/vr-not-real/kill")
                .method("POST")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body, serde_json::json!({ "error": "NOT_ORPHAN" }));
}

#[tokio::test]
async fn test_get_api_doctor_every_check_carries_an_items_array() {
    let tmp = tempdir().unwrap();
    let _guard = with_home(tmp.path().to_path_buf());
    let store = StoreHandle::open(tmp.path().join("test.db")).unwrap();
    let router = app_without_forges(make_opts(tmp.path(), store));

    let resp = router
        .oneshot(
            Request::builder()
                .uri("/api/doctor")
                .method("GET")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    for check in body["checks"].as_array().unwrap() {
        assert!(
            check["items"].is_array(),
            "{} has no items array",
            check["name"]
        );
        assert!(
            check.get("hint").is_some(),
            "{} has no hint key",
            check["name"]
        );
    }
}

/// A forge whose two doctor rows are fixed.
struct FakeForge {
    kind: ForgeProvider,
    cli_ok: bool,
    auth_ok: bool,
}

impl ScmProvider for FakeForge {
    fn kind(&self) -> ForgeProvider {
        self.kind
    }

    fn classify(&self, _remote: &ResolvedRemote) -> RemoteClass {
        RemoteClass::Unknown
    }

    fn poll(
        &self,
        _queries: Vec<(ScmRepo, String)>,
        _deadline: tokio::time::Instant,
    ) -> BoxFuture<'_, PollBatchOutcome> {
        Box::pin(async { PollBatchOutcome::NoCredentials })
    }

    fn invalidate_if_no_credentials(&self) {}

    fn diagnose(&self) -> BoxFuture<'_, ForgeDiagnosis> {
        let check = |ok: bool, part: &str| ToolCheck {
            ok,
            message: format!("{} {part}", self.kind.as_str()),
        };
        let diagnosis = ForgeDiagnosis {
            cli: check(self.cli_ok, "cli"),
            auth: check(self.auth_ok, "auth"),
        };
        Box::pin(async move { diagnosis })
    }
}

/// `(name, status, installHint)` of the forge rows of `GET /api/doctor`.
async fn forge_rows(github_auth_ok: bool) -> Vec<(String, String, Option<String>)> {
    let tmp = tempdir().unwrap();
    let _guard = with_home(tmp.path().to_path_buf());
    let store = StoreHandle::open(tmp.path().join("test.db")).unwrap();
    let mut state = build_state(make_opts(tmp.path(), store));
    state.scm = Arc::new(vst_scm::Multi::with_providers(vec![
        Arc::new(FakeForge {
            kind: ForgeProvider::Github,
            cli_ok: false,
            auth_ok: github_auth_ok,
        }),
        Arc::new(FakeForge {
            kind: ForgeProvider::Gitlab,
            cli_ok: false,
            auth_ok: false,
        }),
    ]));

    let resp = router_from_state(state)
        .oneshot(
            Request::builder()
                .uri("/api/doctor")
                .method("GET")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    body["checks"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|check| {
            let name = check["name"].as_str()?;
            (name.starts_with("github-") || name.starts_with("gitlab-")).then(|| {
                (
                    name.to_string(),
                    check["status"].as_str().unwrap().to_string(),
                    check["installHint"].as_str().map(str::to_string),
                )
            })
        })
        .collect()
}

#[tokio::test]
async fn test_get_api_doctor_maps_forge_rows_and_relaxes_errors() {
    let row = |name: &str, status: &str| {
        let hint = (status != "ok").then(|| {
            vst_types::rest::doctor_hints::hint_for(name, std::env::consts::OS)
                .expect("every forge row has a hint")
                .to_string()
        });
        (name.to_string(), status.to_string(), hint)
    };

    // One forge signed in: every other forge failure is only a warning.
    assert_eq!(
        forge_rows(true).await,
        [
            row("github-cli", "warn"),
            row("github-auth", "ok"),
            row("gitlab-cli", "warn"),
            row("gitlab-auth", "warn"),
        ]
    );
    // No forge signed in: the failures stay errors.
    assert_eq!(
        forge_rows(false).await,
        [
            row("github-cli", "error"),
            row("github-auth", "error"),
            row("gitlab-cli", "error"),
            row("gitlab-auth", "error"),
        ]
    );
}
