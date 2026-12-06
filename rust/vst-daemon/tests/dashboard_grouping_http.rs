//! HTTP-level tests for the dashboard-grouping routes (plan 1.B.6): the `/api`
//! mount, the default doc, the push event, no-op rewrites, LWW across clients
//! and the coded 400s.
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
use vst_daemon::server::{build_state, router_from_state, BuildServerOptions};
use vst_git::paths::Paths;
use vst_proc::tmux::Tmux;
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};

struct H {
    _tmp: TempDir,
    router: Router,
    broadcaster: Broadcaster,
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
            tmux: Tmux::with_socket("vst-dgh-test"),
            started_at: Instant::now(),
            version: "test".into(),
            update: vst_daemon::update::UpdateService::for_tests(paths.vst_home()),
            paths,
            limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".into()),
        });
        H {
            _tmp: tmp,
            router: router_from_state(state),
            broadcaster,
        }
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

    async fn put(&self, grouping: &str, client_id: &str) -> (StatusCode, Value) {
        self.json(
            Method::PUT,
            "/api/dashboard-grouping",
            Some(json!({ "grouping": grouping, "clientId": client_id })),
        )
        .await
    }

    async fn get(&self) -> (StatusCode, Value) {
        self.json(Method::GET, "/api/dashboard-grouping", None)
            .await
    }
}

#[tokio::test]
async fn get_default_doc() {
    let h = H::new().await;
    let (st, doc) = h.get().await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(
        doc,
        json!({"grouping": "worktrees", "revision": 0, "updatedAt": null, "clientId": null})
    );
}

#[tokio::test]
async fn stored_agents_row_still_reads_agents() {
    let h = H::new().await;
    let (st, _) = h.put("agents", "client-a").await;
    assert_eq!(st, StatusCode::OK);
    let (st, doc) = h.get().await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(doc["grouping"], "agents");
    assert_eq!(doc["revision"], 1);
}

#[tokio::test]
async fn put_writes_revision_1_and_broadcasts_once() {
    let h = H::new().await;
    let mut rx = h.broadcaster.subscribe();
    let (st, doc) = h.put("worktrees", "client-a").await;
    assert_eq!(st, StatusCode::OK, "{doc}");
    assert_eq!(doc["grouping"], "worktrees");
    assert_eq!(doc["revision"], 1);
    assert_eq!(doc["clientId"], "client-a");
    assert!(doc["updatedAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!(h.get().await.1, doc);

    match rx.try_recv().expect("one event per real change") {
        ServerEvent::DashboardGroupingChanged {
            grouping,
            revision,
            client_id,
            ..
        } => {
            assert_eq!(grouping.as_str(), "worktrees");
            assert_eq!(revision, 1);
            assert_eq!(client_id.as_deref(), Some("client-a"));
        }
        other => panic!("unexpected event: {other:?}"),
    }
    assert!(rx.try_recv().is_err(), "exactly one event per PUT");
}

#[tokio::test]
async fn same_value_is_silent() {
    let h = H::new().await;
    h.put("worktrees", "client-a").await;
    let mut rx = h.broadcaster.subscribe();
    let (st, doc) = h.put("worktrees", "client-b").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(doc["revision"], 1);
    assert_eq!(doc["clientId"], "client-a");
    assert!(rx.try_recv().is_err(), "no event for an unchanged value");
}

#[tokio::test]
async fn two_clients_last_writer_wins() {
    let h = H::new().await;
    h.put("worktrees", "client-a").await;
    let (_, doc) = h.put("agents", "client-b").await;
    assert_eq!(doc["revision"], 2);
    assert_eq!(doc["grouping"], "agents");
    assert_eq!(doc["clientId"], "client-b");
    assert_eq!(h.get().await.1, doc);
}

#[tokio::test]
async fn bad_grouping_400() {
    let h = H::new().await;
    let (st, body) = h.put("columns", "client-a").await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "bad_grouping");
    assert!(body["message"].is_string());
    assert_eq!(h.get().await.1["revision"], 0, "nothing written");
}

#[tokio::test]
async fn bad_client_id_400() {
    let h = H::new().await;
    for id in ["".to_string(), "c".repeat(65)] {
        let (st, body) = h.put("worktrees", &id).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "bad_client_id");
    }
    assert_eq!(h.put("worktrees", &"c".repeat(64)).await.0, StatusCode::OK);
}
