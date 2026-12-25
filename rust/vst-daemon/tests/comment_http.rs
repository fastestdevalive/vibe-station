//! HTTP-level tests for the comment-thread routes: worktree and project twins
//! mounted under `/api`, the 4xx taxonomy, pictures, the push event, Terminal
//! deliveries and draft starts.
//!
//! Real sqlite store, real router driven with `oneshot`; no TCP port is bound.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::Router;
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_agents::plugin::{
    AgentPlugin, ComposePromptInput, ComposePromptResult, LaunchConfig, ListModelsResult,
    PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, router_from_state, BuildServerOptions};
use vst_git::paths::Paths;
use vst_proc::tmux::Tmux;
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::{
    LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord, SessionType, WorktreeRecord,
};

const ISO: &str = "2026-01-01T00:00:00.000Z";

fn session(id: &str, worktree: Option<&str>, archived: bool) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: worktree.map(Into::into),
        home: vst_types::HomeId::Project("p1".into()),
        is_main: false,
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: format!("{id}-pane"),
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
        archived_at: archived.then(|| ISO.to_string()),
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

fn worktree(id: &str, sessions: Vec<SessionRecord>) -> WorktreeRecord {
    WorktreeRecord {
        name_source: None,
        id: id.into(),
        name: None,
        branch: format!("feat-{id}"),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "a".repeat(40),
        created_at: ISO.into(),
        pinned_at: None,
        hidden_at: None,
        sort_order: 0.0,
        terminal_seq: Some(0),
        agent_seq: Some(1),
        lsp_enabled: None,
        sessions,
        open_files: vec![],
    }
}

/// Project `p1` (folder `proj1`, direct session `sd1`) with worktree `w1` (branch `feat-w1`).
struct H {
    _tmp: TempDir,
    store: StoreHandle,
    router: Router,
    broadcaster: Broadcaster,
    socket: String,
    registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    _home: Option<vst_agents::home::HomeGuard>,
}

impl Drop for H {
    fn drop(&mut self) {
        // The delivery jobs only ever touch this isolated tmux socket.
        Tmux::with_socket(&self.socket).kill_server();
    }
}

impl H {
    async fn new() -> H {
        Self::build(false).await
    }

    /// With a claude mode on `s1` (a Terminal agent whose CLI can take comments).
    async fn with_terminal_agent() -> H {
        Self::build(true).await
    }

    async fn build(terminal_agent: bool) -> H {
        let tmp = tempfile::tempdir().unwrap();
        let socket = format!(
            "vst-rh-test-{}-{}",
            std::process::id(),
            tmp.path()
                .file_name()
                .unwrap()
                .to_string_lossy()
                .replace('.', "")
        );
        let home_guard = terminal_agent.then(|| {
            let dir = tmp.path().join("home").join(".vibe-station");
            std::fs::create_dir_all(&dir).unwrap();
            let mode = json!({
                "id": "m-claude", "name": "m-claude", "cli": "claude", "context": "",
                "createdAt": ISO, "model": null, "icon": "claude",
            });
            std::fs::write(dir.join("modes.json"), json!([mode]).to_string()).unwrap();
            // The agent's pane exists (a `sleep` that never shows a prompt), so a
            // delivery to it keeps waiting. Isolated socket, killed in `Drop`.
            Tmux::with_socket(&socket)
                .new_session(&vst_proc::tmux::NewSessionOptions {
                    name: "s1-pane".into(),
                    cwd: None,
                    env: Default::default(),
                    command: Some(vec!["sleep".into(), "600".into()]),
                    remain_on_exit: false,
                })
                .unwrap();
            vst_agents::home::with_home(tmp.path().join("home"))
        });
        let vst_home = tmp.path().join("home").join(".vibe-station");
        let proj = tmp.path().join("proj1");
        let paths = Paths::with_home(vst_home);
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::create_dir_all(paths.worktree_path("p1", "w1")).unwrap();
        let store = StoreHandle::open(tmp.path().join("t.db")).unwrap();
        store
            .add_project(ProjectRecord {
                id: "p1".into(),
                absolute_path: proj.to_string_lossy().to_string(),
                prefix: "vs".into(),
                is_git: false,
                default_branch: None,
                created_at: ISO.into(),
                hidden: None,
                direct_sessions: {
                    let mut v = vec![session("sd1", None, false)];
                    if terminal_agent {
                        let mut d = session("dr1", None, false);
                        d.lifecycle.state = LifecycleState::Drafting;
                        v.push(d);
                    }
                    v
                },
                direct_session_seq: Some(1),
                worktrees: vec![worktree("w1", {
                    let mut s1 = session("s1", Some("w1"), false);
                    if terminal_agent {
                        s1.mode_id = Some("m-claude".into());
                        s1.channel = Some(vst_types::Channel::Tmux);
                    }
                    vec![s1]
                })],
                next_worktree_num: Some(2),
                lsp_enabled: None,
                open_files: vec![],
                icon: None,
                icon_placeholder: None,
                pinned_at: None,
            })
            .await
            .unwrap();
        let broadcaster = Broadcaster::new(1024);
        let store_handle = store.clone();
        let registry = Arc::new(JsonAgentRegistry::<JsonAgentSession>::new());
        let state = build_state(BuildServerOptions {
            network: NetworkControl::fixed(false),
            port: 0,
            auth_state: None,
            no_auth: true,
            stop_requested: Arc::new(tokio::sync::Notify::new()),
            dist_path: None,
            persist_epoch: None,
            store,
            broadcaster: broadcaster.clone(),
            json_registry: registry.clone(),
            tmux: Tmux::with_socket(&socket),
            started_at: Instant::now(),
            version: "test".into(),
            update: vst_daemon::update::UpdateService::for_tests(paths.vst_home()),
            paths,
            limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".into()),
        });
        H {
            _tmp: tmp,
            store: store_handle,
            router: router_from_state(state),
            broadcaster,
            socket,
            registry,
            _home: home_guard,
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
}

fn create_body(id: &str, path: &str, line: u32) -> Value {
    json!({
        "id": id,
        "target": {
            "kind": "text", "surface": "file", "path": path, "pathKind": "repo",
            "lines": {"start": line, "end": line},
            "quote": format!("quote of {id}"), "prefix": "before ", "suffix": " after",
            "occurrence": 0
        },
        "text": format!("text of {id}")
    })
}

const WT: &str = "/api/worktrees/w1/comment-threads";
const PROJ: &str = "/api/projects/p1/comment-threads";

async fn add(h: &H, base: &str, body: Value) {
    let (st, v) = h.json(Method::POST, base, Some(body)).await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
}

/// The state of the only message of a thread.
async fn state(h: &H, id: &str) -> String {
    let (st, v) = h
        .json(Method::GET, &format!("/api/comment-threads/{id}"), None)
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    v["thread"]["messages"][0]["state"]
        .as_str()
        .unwrap()
        .to_string()
}

#[tokio::test]
async fn thread_routes_work_for_worktree_and_project_scopes() {
    let h = H::new().await;
    for (base, id) in [(WT, "w"), (PROJ, "p")] {
        let (st, v) = h
            .json(Method::POST, base, Some(create_body(id, "src/a.rs", 3)))
            .await;
        assert_eq!(st, StatusCode::CREATED, "{base}: {v}");
        assert_eq!(v["thread"]["number"], 1);
        // Same id again: 200 with the first thread.
        let (st, again) = h
            .json(Method::POST, base, Some(create_body(id, "src/a.rs", 3)))
            .await;
        assert_eq!(
            (st, &again["thread"]["id"]),
            (StatusCode::OK, &v["thread"]["id"])
        );

        let (st, list) = h.json(Method::GET, base, None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(list["threads"].as_array().unwrap().len(), 1);
        assert_eq!(list["nextNumber"], 2);
        assert_eq!(list["terminalDeliveries"], json!([]));
        let (_, other) = h
            .json(Method::GET, &format!("{base}?key=src/none.rs"), None)
            .await;
        assert_eq!(other["threads"], json!([]));

        let url = format!("/api/comment-threads/{id}");
        let (st, p) = h
            .json(
                Method::PUT,
                &format!("{url}/draft"),
                Some(json!({ "text": "edited" })),
            )
            .await;
        assert_eq!(st, StatusCode::OK, "{p}");
        assert_eq!(p["thread"]["messages"][0]["text"], "edited");

        // A thread with an unsent comment cannot be resolved.
        let (st, r) = h.json(Method::POST, &format!("{url}/resolve"), None).await;
        assert_eq!(
            (st, r["error"].as_str()),
            (StatusCode::CONFLICT, Some("has_draft"))
        );

        let (st, d) = h.json(Method::DELETE, &format!("{url}/draft"), None).await;
        assert_eq!((st, &d["threadDeleted"]), (StatusCode::OK, &json!(true)));
        let (st, e) = h.json(Method::GET, &url, None).await;
        assert_eq!(
            (st, e["error"].as_str()),
            (StatusCode::NOT_FOUND, Some("not_found"))
        );
    }
}

impl H {
    /// Mark the thread's draft sent to `s1`, as a delivered turn does.
    async fn deliver(&self, send_id: &str, thread: &str) {
        let spec = vst_store::comment_sends::BeginSpec {
            send_id: send_id.into(),
            scope: vst_types::artifacts::ScopeKey::worktree("w1"),
            session_id: "s1".into(),
            thread_ids: vec![thread.into()],
            receiver: vst_store::comment_sends::SendReceiver::Terminal,
        };
        let begun = self
            .store
            .begin_comment_send(spec, ISO, Box::new(|_| Ok(())))
            .await;
        begun.unwrap().unwrap();
        let done = self
            .store
            .finish_comment_send(send_id, "s1", Some("t1"), ISO)
            .await;
        done.unwrap().unwrap();
    }

    /// `POST /api/comment-threads/:id/:verb` as the session `agent`.
    async fn as_agent(
        &self,
        agent: &str,
        thread: &str,
        verb: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        let req = Request::builder()
            .method(Method::POST)
            .uri(format!("/api/comment-threads/{thread}/{verb}"))
            .header("x-vst-session", agent)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let resp = self.router.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }
}

fn refusal(r: &(StatusCode, Value)) -> (u16, &str) {
    (r.0.as_u16(), r.1["error"].as_str().unwrap_or(""))
}

/// Journey 2: the agent replies, the user answers, the agent resolves with a note.
#[tokio::test]
async fn an_agent_replies_and_resolves_a_sent_thread() {
    let h = H::new().await;
    add(&h, WT, create_body("a", "f.rs", 1)).await;
    let text = json!({ "text": "which one?" });

    // Nothing was sent yet; an unsent comment keeps the thread open.
    let r = h.as_agent("s1", "a", "replies", text.clone()).await;
    assert_eq!(refusal(&r), (409, "not_sent"));
    let r = h.as_agent("s1", "a", "resolve", json!({})).await;
    assert_eq!(refusal(&r), (409, "has_draft"));
    let r = h
        .json(
            Method::POST,
            "/api/comment-threads/a/replies",
            Some(text.clone()),
        )
        .await;
    assert_eq!(refusal(&r), (403, "agent_only"));

    h.deliver("send-1", "a").await;
    let r = h.as_agent("sd1", "a", "replies", text.clone()).await;
    assert_eq!(refusal(&r), (403, "wrong_scope"));
    let blank = h
        .as_agent("s1", "a", "replies", json!({ "text": " \n" }))
        .await;
    assert_eq!(refusal(&blank), (400, "empty_text"));
    let (st, v) = h.as_agent("s1", "a", "replies", text).await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    // No Rich Chat turn is running, so the reply belongs to none.
    assert_eq!(v["thread"]["messages"][1].get("turnId"), None);
    let reply = &v["thread"]["messages"][1];
    assert_eq!(
        (&reply["author"], &reply["state"]),
        (&json!("s1"), &json!("sent"))
    );

    // The user's answer is a draft, and blocks the resolve until it is sent.
    let draft = json!({ "text": "the second" });
    let (st, _) = h
        .json(Method::PUT, "/api/comment-threads/a/draft", Some(draft))
        .await;
    assert_eq!(st, StatusCode::OK);
    let r = h.as_agent("s1", "a", "resolve", json!({})).await;
    assert_eq!(refusal(&r), (409, "has_draft"));
    h.deliver("send-2", "a").await;

    let (st, v) = h
        .as_agent("s1", "a", "resolve", json!({ "note": "done" }))
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["thread"]["resolvedBy"], "s1");
    let note = v["thread"]["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(
        (&note["text"], &note["resolves"]),
        (&json!("done"), &json!(true))
    );

    // Reopening is the user's alone.
    let r = h.as_agent("s1", "a", "reopen", json!({})).await;
    assert_eq!(refusal(&r), (403, "user_only"));
}

#[tokio::test]
async fn refusals_carry_their_status_and_code() {
    let h = H::new().await;
    for uri in [
        "/api/worktrees/nope/comment-threads",
        "/api/projects/nope/comment-threads",
    ] {
        let (st, v) = h.json(Method::GET, uri, None).await;
        assert_eq!(
            (st, v["error"].as_str()),
            (StatusCode::NOT_FOUND, Some("not_found")),
            "{uri}"
        );
    }
    // Unprefixed, the path hits the SPA fallback, never the list.
    let (_, v) = h
        .json(Method::GET, "/worktrees/w1/comment-threads", None)
        .await;
    assert!(v.get("threads").is_none());
    let (st, v) = h
        .json(Method::GET, "/api/vibes/v1/comment-threads", None)
        .await;
    assert_eq!(v["error"], "comments_unsupported_for_vibe", "{st} {v}");
    let mut long_text = create_body("a", "f.rs", 1);
    long_text["text"] = json!("x".repeat(8193));
    let (st, v) = h.json(Method::POST, WT, Some(long_text)).await;
    assert_eq!(
        (st, v["error"].as_str()),
        (StatusCode::PAYLOAD_TOO_LARGE, Some("text_too_long"))
    );
    for path in ["a\nb.rs", "../x", "/abs.rs"] {
        let (st, v) = h
            .json(Method::POST, WT, Some(create_body("a", path, 1)))
            .await;
        assert_eq!(
            (st, v["error"].as_str()),
            (StatusCode::UNPROCESSABLE_ENTITY, Some("invalid_path")),
            "{path:?}"
        );
    }
    let (_, list) = h.json(Method::GET, WT, None).await;
    assert_eq!(list["threads"], json!([]));
}

#[tokio::test]
async fn render_and_attach_name_the_scope_and_the_agent() {
    let h = H::new().await;
    add(&h, WT, create_body("a", "f.rs", 1)).await;
    let (st, v) = h
        .json(
            Method::POST,
            &format!("{WT}/render"),
            Some(json!({ "message": "Please look" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["count"], 1);
    assert!(v["text"]
        .as_str()
        .unwrap()
        .starts_with("Please look\n\nReview comments (1) · feat-w1\n"));
    let (st, v) = h
        .json(
            Method::POST,
            &format!("{WT}/attach"),
            Some(json!({ "sessionId": "nope" })),
        )
        .await;
    assert_eq!(v["error"], "cannot_attach", "{st} {v}");
    let (st, v) = h
        .json(
            Method::POST,
            &format!("{WT}/attach"),
            Some(json!({ "sessionId": null })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
}

#[tokio::test]
async fn pictures_upload_and_serve_with_nosniff_and_a_size_limit() {
    let h = H::new().await;
    let upload = |bytes: Vec<u8>| {
        let router = h.router.clone();
        async move {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/api/worktrees/w1/comment-pictures")
                .header("content-type", "image/png")
                .body(Body::from(bytes))
                .unwrap();
            let resp = router.oneshot(req).await.unwrap();
            let status = resp.status();
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let v: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            (status, v)
        }
    };
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    png.extend([0, 0, 0, 7, 0, 0, 0, 5]);
    let (st, v) = upload(png.clone()).await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    let id = v["pictureId"].as_str().unwrap();
    let req = Request::builder()
        .uri(format!("/api/worktrees/w1/comment-pictures/{id}"))
        .body(Body::empty())
        .unwrap();
    let resp = h.router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()["content-type"], "image/png");
    assert_eq!(resp.headers()["x-content-type-options"], "nosniff");

    png.resize(10 * 1024 * 1024 + 1, 0);
    let (st, v) = upload(png).await;
    assert_eq!(
        (st, v["error"].as_str()),
        (StatusCode::PAYLOAD_TOO_LARGE, Some("picture_too_large"))
    );
}

#[tokio::test]
async fn changes_are_pushed_as_one_coalesced_event() {
    let h = H::new().await;
    let mut rx = h.broadcaster.subscribe();
    add(&h, PROJ, create_body("a", "f.rs", 1)).await;
    add(&h, PROJ, create_body("b", "f.rs", 2)).await;
    let ev = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let ServerEvent::CommentThreadsChanged {
                scope_id,
                upserted,
                deleted,
                ..
            } = rx.recv().await.unwrap()
            {
                return (scope_id, upserted, deleted);
            }
        }
    })
    .await
    .expect("comment-threads:changed within the coalesce window");
    assert_eq!(ev.0, "p1");
    assert_eq!(ev.1.len(), 2);
    assert!(ev.2.is_empty());
}

// ── Terminal deliveries ─────────────────────────────────────────────────────

#[tokio::test]
async fn terminal_delivery_routes_live_under_api_with_their_status_codes() {
    let h = H::with_terminal_agent().await;
    for id in ["c1", "c2", "c3"] {
        add(&h, WT, create_body(id, "src/a.rs", 3)).await;
    }
    let mut rx = h.broadcaster.subscribe();
    let delivery = |id: &str, session: &str, ids: Value| json!({ "terminalDeliveryId": id, "sessionId": session, "threadIds": ids, "message": "look" });
    let post = "/api/worktrees/w1/terminal-deliveries";

    // Unsupported: a session without a Terminal-capable CLI is 400.
    add(&h, PROJ, create_body("d1", "src/a.rs", 3)).await;
    let (st, v) = h
        .json(
            Method::POST,
            "/api/projects/p1/terminal-deliveries",
            Some(delivery("td-0", "sd1", json!(["d1"]))),
        )
        .await;
    assert_eq!(
        (st, v["error"].as_str()),
        (
            StatusCode::BAD_REQUEST,
            Some("TERMINAL_DELIVERY_UNSUPPORTED")
        ),
        "{v}"
    );
    let (st, v) = h
        .json(
            Method::POST,
            post,
            Some(delivery("td-empty", "s1", json!([]))),
        )
        .await;
    assert_eq!(
        (st, v["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("no_comments")),
        "{v}"
    );
    // Unknown session is 404; stale ids are 409; another scope's session is 403.
    let (st, _) = h
        .json(
            Method::POST,
            post,
            Some(delivery("td-0", "nope", json!(["c1"]))),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, v) = h
        .json(
            Method::POST,
            post,
            Some(delivery("td-0", "s1", json!(["c1", "ghost"]))),
        )
        .await;
    assert_eq!(
        (st, v["error"].as_str()),
        (StatusCode::CONFLICT, Some("comments_changed")),
        "{v}"
    );
    let (st, v) = h
        .json(
            Method::POST,
            post,
            Some(delivery("td-0", "sd1", json!(["c1"]))),
        )
        .await;
    assert_eq!(
        (st, v["error"].as_str()),
        (StatusCode::FORBIDDEN, Some("wrong_scope")),
        "{v}"
    );

    // 202 { delivery }: waiting, the comments are `sending`, the Send menu gets it.
    let (st, v) = h
        .json(
            Method::POST,
            post,
            Some(delivery("td-1", "s1", json!(["c1", "c2"]))),
        )
        .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");
    assert_eq!(v["delivery"]["id"], "td-1");
    assert_eq!(v["delivery"]["state"], "waiting");
    assert_eq!(v["delivery"]["commentCount"], 2);
    assert_eq!(v["delivery"]["scopeKind"], "worktree");
    assert_eq!(state(&h, "c1").await, "sending");
    let (_, list) = h.json(Method::GET, WT, None).await;
    assert_eq!(list["terminalDeliveries"][0]["id"], "td-1");
    let mut saw = false;
    while let Ok(ev) = rx.try_recv() {
        if let ServerEvent::TerminalDeliveryUpdated { delivery } = ev {
            saw |= delivery.id == "td-1";
        }
    }
    assert!(saw, "terminal-delivery:updated is pushed");

    // Same id again: the first delivery, no second job.
    let (st, again) = h
        .json(
            Method::POST,
            post,
            Some(delivery("td-1", "s1", json!(["c1", "c2"]))),
        )
        .await;
    assert_eq!(
        (st, &again["delivery"]["id"]),
        (StatusCode::ACCEPTED, &v["delivery"]["id"])
    );
    // A second delivery to the busy session is 409 delivery_in_flight.
    let (st, busy) = h
        .json(
            Method::POST,
            post,
            Some(delivery("td-2", "s1", json!(["c3"]))),
        )
        .await;
    assert_eq!(
        (st, busy["error"].as_str()),
        (StatusCode::CONFLICT, Some("delivery_in_flight")),
        "{busy}"
    );
    assert_eq!(state(&h, "c3").await, "draft");

    // Readiness is a bounded probe: this pane does not exist, so `unknown`.
    let (st, r) = h
        .json(Method::GET, "/api/sessions/s1/terminal-readiness", None)
        .await;
    assert_eq!(
        (st, r["readiness"].as_str()),
        (StatusCode::OK, Some("unknown"))
    );
    let (_, fallback) = h
        .json(Method::GET, "/sessions/s1/terminal-readiness", None)
        .await;
    assert!(fallback.get("readiness").is_none());

    // Cancel: 200 and the drafts come back; unknown id is 404.
    let (st, _) = h
        .json(Method::DELETE, "/api/terminal-deliveries/nope", None)
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, v) = h
        .json(Method::DELETE, "/api/terminal-deliveries/td-1", None)
        .await;
    assert_eq!((st, &v["ok"]), (StatusCode::OK, &json!(true)));
    let start = Instant::now();
    while state(&h, "c1").await != "draft" {
        assert!(start.elapsed() < Duration::from_secs(10), "never restored");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

// ── Draft starts ────────────────────────────────────────────────────────────

fn start(entry: &str, channel: &str, choice: Option<&str>, prompt: &str, ids: Value) -> Value {
    let mut cfg = json!({
        "entryPoint": entry, "modeId": "m-claude", "channel": channel, "useWorktree": false
    });
    if let Some(c) = choice {
        cfg["worktreeChoice"] = json!(c);
        cfg["branch"] = json!("feat/x");
    }
    json!({ "draftPrompt": prompt, "draftConfig": cfg, "threadIds": ids })
}

#[tokio::test]
async fn starting_a_draft_with_comments_maps_the_refusals() {
    let h = H::with_terminal_agent().await;
    add(&h, PROJ, create_body("c1", "src/a.rs", 3)).await;
    let url = "/api/sessions/dr1/start";
    // A new worktree would leave the comments' scope: 409 scope_changed.
    let body = start("worktree", "json", Some("new"), "", json!(["c1"]));
    let (st, v) = h.json(Method::POST, url, Some(body)).await;
    assert_eq!(
        (st, v["error"].as_str()),
        (StatusCode::CONFLICT, Some("scope_changed")),
        "{v}"
    );
    let body = start("direct", "json", None, "", json!(["c1", "ghost"]));
    let (st, v) = h.json(Method::POST, url, Some(body)).await;
    assert_eq!(
        (st, v["error"].as_str()),
        (StatusCode::CONFLICT, Some("comments_changed")),
        "{v}"
    );
    // An empty prompt without comments is still refused.
    let body = start("direct", "json", None, "", json!([]));
    let (st, _) = h.json(Method::POST, url, Some(body)).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(state(&h, "c1").await, "draft");
}

/// A Terminal launch prompt has a byte budget that counts the draft text and
/// shell quoting; over it the start is refused and the comments stay drafts.
#[tokio::test]
async fn a_terminal_start_over_the_launch_budget_is_413_and_keeps_the_drafts() {
    let h = H::with_terminal_agent().await;
    for id in ["q1", "q2", "q3"] {
        let mut body = create_body(id, "src/a.rs", 3);
        body["text"] = json!("'".repeat(1000));
        add(&h, PROJ, body).await;
    }
    let body = start(
        "direct",
        "tmux",
        None,
        &"w".repeat(6 * 1024),
        json!(["q1", "q2", "q3"]),
    );
    let (st, v) = h
        .json(Method::POST, "/api/sessions/dr1/start", Some(body))
        .await;
    assert_eq!(
        (st, v["error"].as_str()),
        (StatusCode::PAYLOAD_TOO_LARGE, Some("comments_too_large")),
        "{v}"
    );
    assert_eq!(state(&h, "q1").await, "draft");
}

/// Every turn runs until it is cancelled.
struct BlockingPlugin;

impl AgentPlugin for BlockingPlugin {
    fn name(&self) -> &str {
        "blocking"
    }
    fn default_model(&self) -> &str {
        "m"
    }
    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "m"
    }
    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::Inline
    }
    fn get_launch_command(&self, _cfg: &LaunchConfig) -> Vec<String> {
        vec![]
    }
    fn get_environment(&self, _cfg: &LaunchConfig) -> std::collections::BTreeMap<String, String> {
        Default::default()
    }
    fn get_ready_signal(&self) -> ReadySignal {
        ReadySignal {
            sentinel: None,
            fallback_ms: 0,
        }
    }
    fn compose_launch_prompt(&self, _input: ComposePromptInput) -> ComposePromptResult {
        ComposePromptResult::default()
    }
    fn default_channel(&self) -> vst_types::Channel {
        vst_types::Channel::Json
    }
    fn list_models(&self) -> vst_agents::plugin::AsyncResult<ListModelsResult> {
        Box::pin(async { ListModelsResult::default() })
    }
    fn supports_json(&self) -> bool {
        true
    }
    fn supports_acp(&self) -> bool {
        true
    }
    fn run_turn(
        &self,
        _input: TurnInput,
        _ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<vst_types::NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            cancel.cancelled().await;
            drop(tx);
        });
        rx
    }
}

#[tokio::test]
async fn a_reply_written_during_a_rich_chat_turn_carries_its_turn_id() {
    let h = H::new().await;
    let _home = vst_agents::home::with_home(h._tmp.path().join("home"));
    add(&h, WT, create_body("a", "f.rs", 1)).await;
    h.deliver("send-1", "a").await;
    let agent = h.registry.get_or_insert_with("s1", || {
        JsonAgentSession::new(JsonAgentSessionOptions {
            home: vst_types::SessionHome::Project(vst_types::ProjectRecord {
                id: "p1".into(),
                absolute_path: h._tmp.path().join("proj1").to_string_lossy().to_string(),
                prefix: "vs".into(),
                is_git: false,
                default_branch: None,
                created_at: ISO.into(),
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
            }),
            worktree: Some(worktree("w1", vec![])),
            session: session("s1", Some("w1"), false),
            plugin: Arc::new(BlockingPlugin),
            daemon_port: 0,
            cli: vst_types::NormalizedEventProvider::Claude,
            model: None,
            mode_id: None,
            mode_name: None,
            store_handle: h.store.clone(),
            broadcaster: h.broadcaster.clone(),
        })
    });
    agent.enqueue("go".into(), vec![], None, None);
    let turn = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(turn) = agent.active_turn_id() {
                return turn;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the turn starts");
    let (st, v) = h
        .as_agent("s1", "a", "replies", json!({ "text": "which one?" }))
        .await;
    agent.abort_and_drain();
    assert_eq!(st, StatusCode::CREATED, "{v}");
    assert_eq!(v["thread"]["messages"][1]["turnId"], json!(turn));
}

#[tokio::test]
async fn limits_are_refused_with_their_codes() {
    let h = H::new().await;

    let mut long_quote = create_body("q", "f.rs", 1);
    long_quote["target"]["quote"] = json!("x".repeat(2049));
    let r = h.json(Method::POST, WT, Some(long_quote)).await;
    assert_eq!(refusal(&r), (413, "quote_too_long"));

    // An id belongs to one scope.
    add(&h, WT, create_body("a", "f.rs", 1)).await;
    let r = h
        .json(Method::POST, PROJ, Some(create_body("a", "f.rs", 1)))
        .await;
    assert_eq!(refusal(&r), (409, "id_taken"));

    h.deliver("send-1", "a").await;
    for i in 1..100 {
        let (st, v) = h
            .as_agent("s1", "a", "replies", json!({ "text": format!("r{i}") }))
            .await;
        assert_eq!(st, StatusCode::CREATED, "{i}: {v}");
    }
    let r = h
        .as_agent("s1", "a", "replies", json!({ "text": "one more" }))
        .await;
    assert_eq!(refusal(&r), (409, "thread_full"));

    // Unsent comments, per scope ("a" no longer has one).
    for i in 0..500 {
        add(&h, WT, create_body(&format!("d{i}"), "f.rs", 1)).await;
    }
    let r = h
        .json(Method::POST, WT, Some(create_body("over", "f.rs", 1)))
        .await;
    assert_eq!(refusal(&r), (409, "cap_reached"));
    add(&h, PROJ, create_body("other-scope", "f.rs", 1)).await;
}

/// The bodies the in-app browser sends: a spot on a rendered report (a `page`
/// target on a file), a spot on a dev server page, and text selected in a report.
#[tokio::test]
async fn browser_targets_are_accepted_and_the_daemon_fills_file_facts() {
    let h = H::new().await;
    let root = Paths::with_home(h._tmp.path().join("home").join(".vibe-station"))
        .worktree_path("p1", "w1");
    std::fs::write(
        root.join("report.html"),
        "<html>\n<body>\n<p>North total</p>\n</body>\n</html>\n",
    )
    .unwrap();
    let element = json!({ "name": "Export", "role": "Button", "selector": "#export" });
    let page = |key: &str, path_kind: Option<&str>| {
        let mut t = json!({
            "kind": "page", "key": key, "element": element,
            "region": { "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.1 },
            "size": { "w": 800, "h": 600 }
        });
        if let Some(k) = path_kind {
            t["pathKind"] = json!(k);
        }
        t
    };

    let cases = [
        ("report", page("report.html", Some("repo"))),
        ("dev", page("http://localhost:5199/settings", None)),
        (
            "text",
            json!({
                "kind": "text", "surface": "html", "path": "report.html", "pathKind": "repo",
                "quote": "North total", "prefix": "", "suffix": "", "occurrence": 0
            }),
        ),
    ];
    let mut threads = Vec::new();
    for (id, target) in cases {
        let body = json!({ "id": id, "target": target, "text": "fix", "openedBy": "s1" });
        let (st, v) = h.json(Method::POST, WT, Some(body)).await;
        assert_eq!(st, StatusCode::CREATED, "{id}: {v}");
        threads.push(v["thread"].clone());
    }
    let [report, dev, text] = &threads[..] else {
        panic!("three threads");
    };
    assert_eq!(report["key"], "report.html");
    assert_eq!(report["target"]["pathKind"], "repo");
    assert!(report["target"]["sourceTag"].is_string(), "{report}");
    assert_eq!(dev["key"], "http://localhost:5199/settings");
    assert!(dev["target"].get("sourceTag").is_none(), "{dev}");
    assert_eq!(text["target"]["lines"], json!({ "start": 3, "end": 3 }));

    // A report outside the checkout that is no artifact is refused.
    let body = json!({ "id": "out", "target": page("/etc/hosts", Some("artifact")), "text": "x" });
    let (st, v) = h.json(Method::POST, WT, Some(body)).await;
    assert_eq!(
        (st, v["error"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("invalid_path"))
    );
}
