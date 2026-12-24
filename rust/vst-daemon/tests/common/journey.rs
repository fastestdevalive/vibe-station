#![allow(dead_code, reason = "shared test harness across integration binaries")]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use serde::Serialize;
use tempfile::{tempdir, TempDir};
use tokio::sync::broadcast;
use tower::ServiceExt;

use vst_agents::home::{with_home, HomeGuard};
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_app, BuildServerOptions};
use vst_git::paths::Paths;
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::shared::Mode;
use vst_types::{
    Channel, CliId, HomeId, LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord,
    SessionType, VibeRecord, WorktreeRecord,
};

pub struct JourneyEnv {
    pub _tmp: TempDir,
    pub _home_guard: HomeGuard,
    pub home: PathBuf,
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    pub json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    pub router: Router,
    pub rx: broadcast::Receiver<ServerEvent>,
}

impl JourneyEnv {
    pub fn new() -> Self {
        let tmp = tempdir().unwrap();
        let home = tmp.path().to_path_buf();
        let home_guard = with_home(home.clone());
        std::fs::create_dir_all(home.join(".vibe-station")).unwrap();

        let store = StoreHandle::open(home.join("test.db")).unwrap();
        let broadcaster = Broadcaster::new(256);
        let rx = broadcaster.subscribe();
        let json_registry = Arc::new(JsonAgentRegistry::<JsonAgentSession>::new());
        let paths = Paths::with_home(home.clone());

        let router = build_app(BuildServerOptions {
            network: NetworkControl::fixed(false),
            port: 0,
            auth_state: None,
            no_auth: true,
            stop_requested: Arc::new(tokio::sync::Notify::new()),
            dist_path: None,
            persist_epoch: None,
            store: store.clone(),
            broadcaster: broadcaster.clone(),
            json_registry: json_registry.clone(),
            tmux: vst_proc::test_support::isolated_tmux(),
            started_at: Instant::now(),
            version: "test".to_string(),
            paths,
            limits: vst_harness_limits::LimitsHandle::inert(
                Broadcaster::new(16),
                "test".to_string(),
            ),
            update: vst_daemon::update::UpdateService::for_tests(&home),
        });

        Self {
            _tmp: tmp,
            _home_guard: home_guard,
            home,
            store,
            broadcaster,
            json_registry,
            router,
            rx,
        }
    }

    pub fn write_modes(&self, modes: &[Mode]) {
        let vst_dir = self.home.join(".vibe-station");
        std::fs::create_dir_all(&vst_dir).unwrap();
        std::fs::write(
            vst_dir.join("modes.json"),
            serde_json::to_string(modes).unwrap(),
        )
        .unwrap();
    }

    pub fn write_default_modes(&self) {
        self.write_modes(&[
            sample_mode("claude-mode", CliId::Claude, Some("sonnet"), "test"),
            sample_mode("cursor-mode", CliId::Cursor, None, "test"),
        ]);
    }

    pub async fn request(
        &self,
        method: Method,
        uri: &str,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, Vec<u8>) {
        let mut builder = Request::builder().method(method).uri(uri);
        let body = match body {
            Some(v) => {
                builder = builder.header("content-type", "application/json");
                Body::from(serde_json::to_vec(&v).unwrap())
            }
            None => Body::empty(),
        };
        let resp = self
            .router
            .clone()
            .oneshot(builder.body(body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec();
        (status, bytes)
    }

    pub async fn request_json<B: Serialize>(
        &self,
        method: Method,
        uri: &str,
        body: Option<B>,
    ) -> (StatusCode, serde_json::Value) {
        let val = body.map(|b| serde_json::to_value(b).unwrap());
        let (status, bytes) = self.request(method, uri, val).await;
        let json = if bytes.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                panic!(
                    "invalid JSON ({status}): {e}: {}",
                    String::from_utf8_lossy(&bytes)
                )
            })
        };
        (status, json)
    }

    pub async fn get_json(&self, uri: &str) -> (StatusCode, serde_json::Value) {
        self.request_json::<serde_json::Value>(Method::GET, uri, None)
            .await
    }

    pub async fn post_json<B: Serialize>(
        &self,
        uri: &str,
        body: B,
    ) -> (StatusCode, serde_json::Value) {
        self.request_json(Method::POST, uri, Some(body)).await
    }

    pub async fn patch_json<B: Serialize>(
        &self,
        uri: &str,
        body: B,
    ) -> (StatusCode, serde_json::Value) {
        self.request_json(Method::PATCH, uri, Some(body)).await
    }

    pub async fn put_json<B: Serialize>(
        &self,
        uri: &str,
        body: B,
    ) -> (StatusCode, serde_json::Value) {
        self.request_json(Method::PUT, uri, Some(body)).await
    }

    pub async fn delete_json(&self, uri: &str) -> (StatusCode, serde_json::Value) {
        self.request_json::<serde_json::Value>(Method::DELETE, uri, None)
            .await
    }

    pub fn drain_events(&mut self) -> Vec<ServerEvent> {
        let mut out = Vec::new();
        while let Ok(ev) = self.rx.try_recv() {
            out.push(ev);
        }
        out
    }

    pub async fn wait_event<F>(&mut self, mut pred: F) -> ServerEvent
    where
        F: FnMut(&ServerEvent) -> bool,
    {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            match tokio::time::timeout_at(deadline, self.rx.recv()).await {
                Ok(Ok(ev)) => {
                    if pred(&ev) {
                        return ev;
                    }
                }
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(broadcast::error::RecvError::Closed)) => {
                    panic!("broadcaster closed while waiting for event");
                }
                Err(_) => panic!("timed out waiting for expected ServerEvent"),
            }
        }
    }

    pub fn assert_no_event<F>(&mut self, mut pred: F)
    where
        F: FnMut(&ServerEvent) -> bool,
    {
        for ev in self.drain_events() {
            assert!(!pred(&ev), "unexpected ServerEvent: {ev:?}");
        }
    }
}

pub fn sample_mode(id: &str, cli: CliId, model: Option<&str>, context: &str) -> Mode {
    Mode {
        id: id.into(),
        name: format!("Mode {id}"),
        cli,
        context: context.into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        model: model.map(str::to_string),
        icon: Some("code".into()),
    }
}

pub fn make_project(id: &str, path: &Path, is_git: bool) -> ProjectRecord {
    ProjectRecord {
        id: id.into(),
        absolute_path: path.to_string_lossy().to_string(),
        prefix: id.into(),
        is_git,
        default_branch: is_git.then(|| "main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(0),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    }
}

pub fn make_worktree(id: &str, _path: &Path, branch: &str) -> WorktreeRecord {
    WorktreeRecord {
        id: id.into(),
        name: None,
        name_source: None,
        branch: branch.into(),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "000000".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden_at: None,
        pinned_at: None,
        sort_order: 1.0,
        terminal_seq: None,
        agent_seq: None,
        lsp_enabled: None,
        sessions: vec![],
        open_files: vec![],
    }
}

pub fn make_vibe(id: &str, folder: &Path, chats: Vec<SessionRecord>) -> VibeRecord {
    VibeRecord {
        id: id.into(),
        name: id.into(),
        icon: "bot".into(),
        folder: folder.to_string_lossy().to_string(),
        default_mode_id: None,
        default_cli: CliId::Claude,
        default_model: None,
        pinned_at: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        last_activity_at: None,
        chats,
    }
}

pub fn make_session(id: &str, home: HomeId, worktree_id: Option<&str>) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: worktree_id.map(str::to_string),
        home,
        is_main: false,
        sort_order: 1.0,
        r#type: SessionType::Agent,
        mode_id: Some("claude-mode".into()),
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: format!("vst-{id}"),
        use_tmux: false,
        channel: Some(Channel::Json),
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00.000Z".into(),
        },
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        pinned_at: None,
        initial_prompt: None,
        draft_prompt: None,
        draft_config: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        dir: String::new(),
        cli: Some(CliId::Claude),
        last_turn_ended_at: None,
        last_viewed_at: None,
    }
}

pub fn init_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "Test"]);
    std::fs::write(dir.join("README.md"), "# test\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "init"]);
}
