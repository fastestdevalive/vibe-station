//! HTTP-level tests for the dashboard-layout routes: the `/api` mount,
//! absent-row defaults, patch-merge semantics, pruning on write, GC subscriber
//! on `WorktreeDeleted`, coded 400s, and the root-level SPA fallback check.
//!
//! Real sqlite store, real router driven with `oneshot`; no TCP port is bound
//! and no daemon is spawned.

use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::Router;
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;

use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, router_from_state, AppState, BuildServerOptions};
use vst_git::paths::Paths;
use vst_proc::tmux::Tmux;
use vst_store::StoreHandle;
use vst_types::domain::{ProjectRecord, WorktreeRecord};
use vst_types::events::{Broadcaster, ServerEvent};

struct H {
    _tmp: TempDir,
    router: Router,
    store: StoreHandle,
    broadcaster: Broadcaster,
    state: AppState,
}

impl H {
    async fn new() -> H {
        let tmp = tempfile::tempdir().unwrap();
        let vst_home = tmp.path().join("home").join(".vibe-station");
        let paths = Paths::with_home(vst_home);
        let store = StoreHandle::open(tmp.path().join("t.db")).unwrap();
        let broadcaster = Broadcaster::new(1024);
        let state = build_state(BuildServerOptions {
            network: NetworkControl::fixed(false),
            port: 0,
            auth_state: None,
            no_auth: true,
            stop_requested: Arc::new(tokio::sync::Notify::new()),
            dist_path: None,
            persist_epoch: None,
            store: store.clone(),
            broadcaster: broadcaster.clone(),
            json_registry: Arc::new(vst_agents::json_agent_registry::JsonAgentRegistry::<
                vst_agents::json_agent_session::JsonAgentSession,
            >::new()),
            tmux: Tmux::with_socket("vst-dlh-test"),
            started_at: Instant::now(),
            version: "test".into(),
            update: vst_daemon::update::UpdateService::for_tests(paths.vst_home()),
            paths,
            limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".into()),
        });
        let router = router_from_state(state.clone());
        H {
            _tmp: tmp,
            router,
            store,
            broadcaster,
            state,
        }
    }

    async fn seed_worktrees(&self, project_id: &str, ids: &[&str]) {
        let worktrees = ids
            .iter()
            .enumerate()
            .map(|(i, id)| WorktreeRecord {
                name_source: None,
                id: (*id).into(),
                name: None,
                branch: format!("branch-{id}"),
                branch_is_placeholder: None,
                base_branch: "main".into(),
                base_sha: "0".repeat(40),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                pinned_at: None,
                hidden_at: None,
                sort_order: i as f64,
                terminal_seq: Some(0),
                agent_seq: Some(0),
                lsp_enabled: None,
                sessions: vec![],
                open_files: vec![],
            })
            .collect();
        self.store
            .add_project(ProjectRecord {
                id: project_id.into(),
                absolute_path: self._tmp.path().join(project_id).to_string_lossy().into(),
                prefix: "vs".into(),
                is_git: true,
                default_branch: Some("main".into()),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                hidden: None,
                direct_sessions: vec![],
                direct_session_seq: Some(0),
                worktrees,
                next_worktree_num: Some(ids.len() as i64 + 1),
                lsp_enabled: None,
                open_files: vec![],
                icon: None,
                icon_placeholder: None,
                pinned_at: None,
            })
            .await
            .unwrap();
    }

    async fn json(&self, method: Method, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut req = Request::builder().uri(uri).method(method);
        let body = match body {
            Some(b) => {
                req = req.header("content-type", "application/json");
                Body::from(b.to_string())
            }
            None => Body::empty(),
        };
        let resp = self
            .router
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn put(&self, body: Value) -> (StatusCode, Value) {
        self.json(Method::PUT, "/api/dashboard-layout", Some(body))
            .await
    }

    async fn get(&self) -> (StatusCode, Value) {
        self.json(Method::GET, "/api/dashboard-layout", None).await
    }
}

#[tokio::test]
async fn get_default_doc() {
    let h = H::new().await;
    let (st, doc) = h.get().await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(
        doc,
        json!({
            "expandedWorktrees": [],
            "hiddenDirectAgentProjects": [],
            "hideDirectAgentsOnHome": false,
            "revision": 0,
            "updatedAt": null,
            "clientId": null
        })
    );
}

#[tokio::test]
async fn expand_then_get_and_collapse() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-2", "wt-1"]).await;
    let mut rx = h.broadcaster.subscribe();

    let (st, doc) = h
        .put(json!({ "clientId": "c1", "expandWorktrees": ["wt-2", "wt-1", "wt-1"] }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["expandedWorktrees"], json!(["wt-1", "wt-2"]));
    assert_eq!(doc["hiddenDirectAgentProjects"], json!([]));
    assert_eq!(doc["revision"], 1);
    assert_eq!(doc["clientId"], "c1");
    assert!(doc["updatedAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!(h.get().await.1, doc);

    match rx.try_recv().expect("one event on real change") {
        ServerEvent::DashboardLayoutChanged {
            expanded_worktrees,
            hidden_direct_agent_projects,
            revision,
            client_id,
            ..
        } => {
            assert_eq!(expanded_worktrees, vec!["wt-1", "wt-2"]);
            assert!(hidden_direct_agent_projects.is_empty());
            assert_eq!(revision, 1);
            assert_eq!(client_id.as_deref(), Some("c1"));
        }
        other => panic!("unexpected event: {other:?}"),
    }
    assert!(rx.try_recv().is_err());

    let (st, doc) = h
        .put(json!({ "clientId": "c2", "collapseWorktrees": ["wt-1"] }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["expandedWorktrees"], json!(["wt-2"]));
    assert_eq!(doc["revision"], 2);
    assert_eq!(doc["clientId"], "c2");
}

#[tokio::test]
async fn unknown_id_ignored_and_noop_silent() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-1"]).await;
    let mut rx = h.broadcaster.subscribe();

    // Expanding only an unknown id when absent is a no-op (stays revision 0, no event).
    let (st, doc) = h
        .put(json!({ "clientId": "c1", "expandWorktrees": ["wt-missing"] }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["revision"], 0);
    assert_eq!(doc["expandedWorktrees"], json!([]));
    assert!(rx.try_recv().is_err());

    // Real expand -> revision 1.
    let (st, doc) = h
        .put(json!({ "clientId": "c1", "expandWorktrees": ["wt-1", "wt-missing"] }))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(doc["revision"], 1);
    assert_eq!(doc["expandedWorktrees"], json!(["wt-1"]));
    assert!(rx.try_recv().is_ok());

    // Re-expanding the same id from another client is a no-op (same revision, no event).
    let (st, doc) = h
        .put(json!({ "clientId": "c2", "expandWorktrees": ["wt-1"] }))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(doc["revision"], 1);
    assert_eq!(doc["clientId"], "c1");
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn two_clients_patches_commute_across_both_fields() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-a", "wt-b"]).await;

    h.put(json!({ "clientId": "c1", "expandWorktrees": ["wt-a"] }))
        .await;
    let (st, doc) = h
        .put(json!({ "clientId": "c2", "expandWorktrees": ["wt-b"], "hideDirectAgentProjects": ["p1"] }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["expandedWorktrees"], json!(["wt-a", "wt-b"]));
    assert_eq!(doc["hiddenDirectAgentProjects"], json!(["p1"]));
    assert_eq!(doc["revision"], 2);
}

#[tokio::test]
async fn hide_and_show_direct_agents_per_project() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-1"]).await;
    h.seed_worktrees("p2", &["wt-2"]).await;

    let (st, doc) = h
        .put(json!({ "clientId": "c1", "hideDirectAgentProjects": ["p2", "p1", "p-missing"] }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["hiddenDirectAgentProjects"], json!(["p1", "p2"]));
    assert_eq!(h.get().await.1, doc);

    let (st, doc) = h
        .put(json!({ "clientId": "c2", "showDirectAgentProjects": ["p1"] }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["hiddenDirectAgentProjects"], json!(["p2"]));
    assert_eq!(doc["revision"], 2);

    let (st, body) = h
        .put(json!({
            "clientId": "c1",
            "hideDirectAgentProjects": ["p1"],
            "showDirectAgentProjects": ["p1"]
        }))
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "conflicting_ids");
}

#[tokio::test]
async fn home_direct_agents_flag_is_independent_of_project_filters() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-1"]).await;
    h.seed_worktrees("p2", &["wt-2"]).await;
    let mut rx = h.broadcaster.subscribe();

    // Home off: the per-project list is untouched.
    let (st, doc) = h
        .put(json!({ "clientId": "c1", "hideDirectAgentsOnHome": true }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["hideDirectAgentsOnHome"], true);
    assert_eq!(doc["hiddenDirectAgentProjects"], json!([]));
    assert_eq!(doc["revision"], 1);
    assert_eq!(h.get().await.1, doc);
    match rx.try_recv().expect("event on real change") {
        ServerEvent::DashboardLayoutChanged {
            hide_direct_agents_on_home,
            hidden_direct_agent_projects,
            ..
        } => {
            assert!(hide_direct_agents_on_home);
            assert!(hidden_direct_agent_projects.is_empty());
        }
        other => panic!("unexpected event: {other:?}"),
    }

    // Project p1 off: Home's flag is kept, p2 stays shown.
    let (st, doc) = h
        .put(json!({ "clientId": "c2", "hideDirectAgentProjects": ["p1"] }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["hideDirectAgentsOnHome"], true);
    assert_eq!(doc["hiddenDirectAgentProjects"], json!(["p1"]));

    // Home back on: p1 stays hidden on its dashboard.
    let (st, doc) = h
        .put(json!({ "clientId": "c1", "hideDirectAgentsOnHome": false }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["hideDirectAgentsOnHome"], false);
    assert_eq!(doc["hiddenDirectAgentProjects"], json!(["p1"]));
    assert_eq!(doc["revision"], 3);

    // Repeating the same value is a no-op: same revision, no event.
    while rx.try_recv().is_ok() {}
    let (_, doc) = h
        .put(json!({ "clientId": "c3", "hideDirectAgentsOnHome": false }))
        .await;
    assert_eq!(doc["revision"], 3);
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn home_flag_alone_on_an_absent_row_false_is_a_noop() {
    let h = H::new().await;
    let (st, doc) = h
        .put(json!({ "clientId": "c1", "hideDirectAgentsOnHome": false }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["revision"], 0);
}

#[tokio::test]
async fn older_stored_row_without_home_flag_still_loads() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-1"]).await;
    h.store
        .put_shared_pref(
            "dashboardLayout",
            r#"{"expandedWorktrees":["wt-1"],"hiddenDirectAgentProjects":["p1"]}"#,
            "old",
            "2026-01-01T00:00:00.000Z",
        )
        .await
        .unwrap();
    let (st, doc) = h.get().await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["expandedWorktrees"], json!(["wt-1"]));
    assert_eq!(doc["hiddenDirectAgentProjects"], json!(["p1"]));
    assert_eq!(doc["hideDirectAgentsOnHome"], false);

    // A later patch keeps the old fields and adds the flag.
    let (st, doc) = h
        .put(json!({ "clientId": "c1", "hideDirectAgentsOnHome": true }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["expandedWorktrees"], json!(["wt-1"]));
    assert_eq!(doc["hiddenDirectAgentProjects"], json!(["p1"]));
    assert_eq!(doc["hideDirectAgentsOnHome"], true);
}

#[tokio::test]
async fn gc_prune_keeps_home_flag() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-1"]).await;
    h.put(json!({
        "clientId": "c1",
        "hideDirectAgentProjects": ["p1"],
        "hideDirectAgentsOnHome": true
    }))
    .await;

    let sub = h.state.dashboard_layout.spawn_prune_subscriber();
    tokio::task::yield_now().await;
    h.store.delete_project("p1").await.unwrap();
    h.broadcaster.send(ServerEvent::ProjectDeleted {
        project_id: "p1".into(),
    });

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        let doc = h.get().await.1;
        if doc["hiddenDirectAgentProjects"] == json!([]) {
            assert_eq!(doc["hideDirectAgentsOnHome"], true);
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "not pruned: {doc}");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    sub.abort();
}

#[tokio::test]
async fn gc_subscriber_removes_deleted_project() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-1"]).await;
    h.put(json!({ "clientId": "c1", "hideDirectAgentProjects": ["p1"] }))
        .await;

    let sub = h.state.dashboard_layout.spawn_prune_subscriber();
    tokio::task::yield_now().await;
    h.store.delete_project("p1").await.unwrap();
    h.broadcaster.send(ServerEvent::ProjectDeleted {
        project_id: "p1".into(),
    });

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        let doc = h.get().await.1;
        if doc["hiddenDirectAgentProjects"] == json!([]) {
            assert_eq!(doc["clientId"], Value::Null);
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "not pruned: {doc}");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    sub.abort();
}

#[tokio::test]
async fn coded_400_errors() {
    let h = H::new().await;

    let (st, body) = h.put(json!({ "clientId": "c1" })).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "empty_patch");

    let (st, body) = h
        .put(json!({
            "clientId": "c1",
            "expandWorktrees": ["wt-1"],
            "collapseWorktrees": ["wt-1"]
        }))
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "conflicting_ids");

    for cid in ["".to_string(), "c".repeat(65)] {
        let (st, body) = h
            .put(json!({ "clientId": cid, "hideDirectAgentProjects": ["p1"] }))
            .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "bad_client_id");
    }

    for bad_id in ["".to_string(), "w".repeat(129)] {
        let (st, body) = h
            .put(json!({ "clientId": "c1", "expandWorktrees": [bad_id] }))
            .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "bad_id");
    }

    let too_many: Vec<String> = (0..5001).map(|i| format!("wt-{i}")).collect();
    let (st, body) = h
        .put(json!({ "clientId": "c1", "expandWorktrees": too_many }))
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "too_many_ids");

    assert_eq!(h.get().await.1["revision"], 0, "nothing written on 400s");
}

#[tokio::test]
async fn prunes_deleted_worktree_without_event_on_next_write() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-x", "wt-y"]).await;
    h.put(json!({ "clientId": "c1", "expandWorktrees": ["wt-x"] }))
        .await;

    // Remove wt-x directly in the store WITHOUT firing WorktreeDeleted (simulates Lagged).
    h.store
        .mutate_project("p1", |p| {
            p.worktrees.retain(|w| w.id != "wt-x");
            Ok(p.clone())
        })
        .await
        .unwrap();

    let mut rx = h.broadcaster.subscribe();
    let (st, doc) = h
        .put(json!({ "clientId": "c2", "expandWorktrees": ["wt-y"] }))
        .await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["expandedWorktrees"], json!(["wt-y"]));
    match rx.try_recv().expect("event reflects pruned set") {
        ServerEvent::DashboardLayoutChanged {
            expanded_worktrees, ..
        } => {
            assert_eq!(expanded_worktrees, vec!["wt-y"]);
        }
        other => panic!("unexpected event: {other:?}"),
    }
}

#[tokio::test]
async fn gc_subscriber_removes_deleted_worktree_with_null_client_id() {
    let h = H::new().await;
    h.seed_worktrees("p1", &["wt-x", "wt-y"]).await;
    h.put(json!({ "clientId": "c1", "expandWorktrees": ["wt-x", "wt-y"] }))
        .await;

    let sub = h.state.dashboard_layout.spawn_prune_subscriber();
    tokio::task::yield_now().await;

    let mut rx = h.broadcaster.subscribe();
    h.store
        .mutate_project("p1", |p| {
            p.worktrees.retain(|w| w.id != "wt-x");
            Ok(p.clone())
        })
        .await
        .unwrap();
    h.broadcaster.send(ServerEvent::WorktreeDeleted {
        worktree_id: "wt-x".into(),
    });

    // Wait for the DashboardLayoutChanged GC event.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    let mut gc_event = None;
    while tokio::time::Instant::now() < deadline {
        if let Ok(ev) = tokio::time::timeout(std::time::Duration::from_millis(50), rx.recv()).await
        {
            if let Ok(ServerEvent::DashboardLayoutChanged {
                expanded_worktrees,
                revision,
                client_id,
                ..
            }) = ev
            {
                gc_event = Some((expanded_worktrees, revision, client_id));
                break;
            }
        }
    }
    let (expanded, rev, cid) = gc_event.expect("GC event received");
    assert_eq!(expanded, vec!["wt-y"]);
    assert_eq!(rev, 2);
    assert_eq!(cid, None, "GC event carries clientId: null");

    let (_, doc) = h.get().await;
    assert_eq!(doc["expandedWorktrees"], json!(["wt-y"]));
    assert_eq!(doc["revision"], 2);
    assert_eq!(doc["clientId"], Value::Null);

    // Second delete event for an already-absent id is a no-op (no event, revision stays 2).
    h.broadcaster.send(ServerEvent::WorktreeDeleted {
        worktree_id: "wt-x".into(),
    });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    while let Ok(ev) = rx.try_recv() {
        if matches!(ev, ServerEvent::DashboardLayoutChanged { .. }) {
            panic!("second delete event must be a no-op");
        }
    }
    assert_eq!(h.get().await.1["revision"], 2);

    sub.abort();
}

#[tokio::test]
async fn root_level_path_without_api_hits_fallback() {
    let h = H::new().await;
    let (st, val) = h.json(Method::GET, "/dashboard-layout", None).await;
    // Without `/api`, Axum falls through to `handle_fallback` (HTML/non-JSON, not the doc).
    assert!(
        st != StatusCode::OK || val == Value::Null,
        "root /dashboard-layout must not serve the API doc: {st} {val}"
    );
}
