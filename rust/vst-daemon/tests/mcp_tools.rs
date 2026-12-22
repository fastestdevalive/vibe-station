//! The MCP tools against real routes and a temp store. Starts no daemon, no
//! tmux session and no real CLI (Rich Chat's adapter is a stub that exits).

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use serde_json::{json, Value};
use tempfile::{tempdir, TempDir};
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_git::paths::Paths;
use vst_store::transcript::open_transcript_store;
use vst_store::StoreHandle;
use vst_types::rest::mcp::McpAccess;
use vst_types::{
    Broadcaster, Channel, CliId, HomeId, LifecycleState, NormalizedEvent, ProjectRecord,
    SessionLifecycle, SessionRecord, SessionType, VibeRecord,
};

use vst_daemon::mcp::contracts::{GrantCtx, Tools};
use vst_daemon::mcp::tools::ToolHost;
use vst_daemon::mcp::McpDeps;
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, BuildServerOptions};

const CLI_TOKEN: &str = "vst-cli-token-0123456789";

/// One home for the whole binary: modes, transcripts and worktrees live in it.
fn home() -> PathBuf {
    static HOME: OnceLock<TempDir> = OnceLock::new();
    HOME.get_or_init(|| {
        let dir = tempdir().unwrap();
        let vst = dir.path().join(".vibe-station");
        std::fs::create_dir_all(&vst).unwrap();
        let modes: Vec<_> = ["claude", "cursor"]
            .iter()
            .map(|cli| {
                json!({
                    "id": cli, "name": cli, "cli": cli, "context": "",
                    "createdAt": "2026-01-01T00:00:00.000Z"
                })
            })
            .collect();
        std::fs::write(
            vst.join("modes.json"),
            serde_json::to_string(&modes).unwrap(),
        )
        .unwrap();
        std::fs::write(
            vst.join("config.json"),
            json!({ "cliToken": CLI_TOKEN }).to_string(),
        )
        .unwrap();
        // Never the real adapter, which would use the owner's account.
        let stub = dir.path().join("claude-acp-stub");
        std::fs::write(&stub, "#!/bin/sh\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::env::set_var("VST_CLAUDE_ACP_BIN", &stub);
        std::env::set_var("HOME", dir.path());
        dir
    })
    .path()
    .to_path_buf()
}

struct Env {
    store: StoreHandle,
    tools: ToolHost,
    project_id: String,
    _dir: TempDir,
}

fn session(project_id: &str, id: &str, r#type: SessionType) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        home: HomeId::Project(project_id.into()),
        dir: String::new(),
        cli: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
        is_main: false,
        sort_order: 1.0,
        r#type,
        mode_id: (r#type == SessionType::Agent).then(|| "claude".into()),
        mode_icon: None,
        account_id: None,
        name: Some(id.into()),
        name_source: None,
        tmux_name: format!("vst-mcp-tools-{id}"),
        use_tmux: r#type == SessionType::Terminal,
        channel: Some(if r#type == SessionType::Agent {
            Channel::Json
        } else {
            Channel::Tmux
        }),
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
    }
}

fn git(dir: &std::path::Path, args: &[&str]) {
    let ok = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
        .args(["-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap()
        .status
        .success();
    assert!(ok, "git {args:?}");
}

/// A project (its id unique per test) with an agent and a plain terminal.
async fn env(project_id: &str) -> Env {
    let vst_home = home().join(".vibe-station");
    let dir = tempdir().unwrap();
    git(dir.path(), &["init", "-q", "-b", "main"]);
    git(dir.path(), &["commit", "-q", "--allow-empty", "-m", "one"]);
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    store
        .add_project(ProjectRecord {
            id: project_id.into(),
            prefix: project_id.into(),
            absolute_path: dir.path().to_string_lossy().into_owned(),
            is_git: true,
            default_branch: Some("main".into()),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            worktrees: vec![],
            direct_sessions: vec![
                session(
                    project_id,
                    &format!("{project_id}-agent"),
                    SessionType::Agent,
                ),
                session(
                    project_id,
                    &format!("{project_id}-shell"),
                    SessionType::Terminal,
                ),
            ],
            direct_session_seq: None,
            next_worktree_num: None,
            lsp_enabled: None,
            open_files: vec![],
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
        })
        .await
        .unwrap();
    let state = build_state(BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: None,
        no_auth: true,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store: store.clone(),
        broadcaster: Broadcaster::new(16),
        json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths: Paths::with_home(vst_home.clone()),
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".to_string()),
        update: vst_daemon::update::UpdateService::for_tests(dir.path()),
    });
    let tools = ToolHost::new(&McpDeps::from_state(&state, "/nonexistent/vst".into()));
    Env {
        store,
        tools,
        project_id: project_id.into(),
        _dir: dir,
    }
}

impl Env {
    async fn call(&self, access: McpAccess, tool: &str, args: Value) -> Result<Value, String> {
        let grant = GrantCtx {
            client_id: "c1".into(),
            client_name: "Claude".into(),
            access,
        };
        self.tools.call(grant, tool, args).await
    }

    async fn worktrees(&self) -> usize {
        self.store
            .get_project(&self.project_id)
            .await
            .unwrap()
            .worktrees
            .len()
    }
}

#[tokio::test]
async fn read_apps_write_nothing_and_terminals_are_never_reachable() {
    let env = env("levels").await;
    let agent = "levels-agent";
    for (tool, args) in [
        (
            "create_worktree",
            json!({"projectId": "levels", "modeId": "claude", "prompt": "do it"}),
        ),
        (
            "start_agent",
            json!({"projectId": "levels", "modeId": "claude", "prompt": "do it"}),
        ),
        ("send_message", json!({"agentId": agent, "text": "hi"})),
        ("stop_agent", json!({"agentId": agent})),
        ("resume_agent", json!({"agentId": agent})),
    ] {
        let err = env.call(McpAccess::Read, tool, args).await.unwrap_err();
        assert!(err.contains("read-only"), "{tool}: {err}");
    }
    assert_eq!(env.worktrees().await, 0);

    let shell = "levels-shell";
    for (tool, args) in [
        ("send_message", json!({"agentId": shell, "text": "hi"})),
        ("read_replies", json!({"agentId": shell})),
        ("stop_agent", json!({"agentId": shell})),
        ("resume_agent", json!({"agentId": shell})),
    ] {
        let err = env.call(McpAccess::Full, tool, args).await.unwrap_err();
        assert_eq!(err, "No agent with that id.", "{tool}");
    }
    let listed = env
        .call(McpAccess::Read, "list_agents", json!({}))
        .await
        .unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1, "{listed}");

    // Resuming a Rich Chat agent must not start a Terminal on its conversation.
    let resumed = env
        .call(
            McpAccess::ControlAsk,
            "resume_agent",
            json!({"agentId": agent}),
        )
        .await
        .unwrap();
    assert_eq!(resumed["note"], "Send a message to continue.");
    assert!(!vst_proc::test_support::isolated_tmux().has_session(&format!("vst-mcp-tools-{agent}")));
}

#[tokio::test]
async fn a_harness_that_cannot_ask_is_refused_before_a_worktree_exists() {
    let env = env("cursor").await;
    let err = env
        .call(
            McpAccess::ControlAsk,
            "create_worktree",
            json!({"projectId": "cursor", "modeId": "cursor", "prompt": "do it"}),
        )
        .await
        .unwrap_err();
    assert!(err.contains("can't ask before acting"), "{err}");
    assert_eq!(env.worktrees().await, 0);
}

#[tokio::test]
async fn a_vibe_chat_starts_on_the_vibes_defaults() {
    let env = env("vibes").await;
    let folder = env._dir.path().join("vibe");
    std::fs::create_dir_all(&folder).unwrap();
    env.store
        .add_vibe(VibeRecord {
            id: "v1".into(),
            name: "Writing".into(),
            icon: "sparkles".into(),
            folder: folder.to_string_lossy().into_owned(),
            default_cli: CliId::Claude,
            default_mode_id: None,
            default_model: None,
            pinned_at: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            last_activity_at: None,
            chats: vec![],
        })
        .await
        .unwrap();
    let ask = McpAccess::ControlAsk;
    let vibes = env.call(ask, "list_vibes", json!({})).await.unwrap();
    assert_eq!(
        vibes,
        json!([{"id": "v1", "name": "Writing", "defaultHarness": "claude"}])
    );

    // Only a Vibe has defaults, and the harness gate still applies there.
    for (args, expected) in [
        (
            json!({"projectId": "vibes", "prompt": "hi"}),
            "Give modeId or harness.",
        ),
        (
            json!({"vibeId": "v1", "projectId": "vibes", "prompt": "hi"}),
            "Give one of projectId, worktreeId or vibeId.",
        ),
        (
            json!({"vibeId": "v1", "harness": "cursor", "prompt": "hi"}),
            "can't ask before acting",
        ),
        (
            json!({"vibeId": "nope", "prompt": "hi"}),
            "No Vibe with that id.",
        ),
    ] {
        let err = env.call(ask, "start_agent", args).await.unwrap_err();
        assert!(err.contains(expected), "{err}");
    }

    let started = env
        .call(ask, "start_agent", json!({"vibeId": "v1", "prompt": "hi"}))
        .await
        .unwrap();
    let listed = env
        .call(ask, "list_agents", json!({"vibeId": "v1"}))
        .await
        .unwrap();
    let listed = listed.as_array().unwrap();
    assert_eq!(listed.len(), 1, "{listed:?}");
    assert_eq!(listed[0]["id"], started["agentId"]);
    assert_eq!(listed[0]["harness"], "claude");
    assert_eq!(listed[0]["permission"], "ask");
}

#[tokio::test]
async fn a_repeated_create_makes_one_worktree() {
    let env = env("repeat").await;
    let args = json!({"projectId": "repeat", "modeId": "claude", "prompt": "do it"});
    let call = || env.call(McpAccess::ControlAsk, "create_worktree", args.clone());
    let (first, second) = tokio::join!(call(), call());
    let third = call().await.unwrap();
    let first = first.unwrap();
    assert_eq!(first, second.unwrap());
    assert_eq!(first, third);
    assert_eq!(env.worktrees().await, 1);

    let agent_id = first["agentId"].as_str().unwrap();
    let origin = env.store.mcp_session(agent_id).await.unwrap().unwrap();
    assert_eq!(origin.client_id, "c1");
    assert_eq!(
        env.store
            .get_session_permission_choice(agent_id)
            .await
            .unwrap(),
        vst_types::PermissionChoice::Ask
    );
}

#[tokio::test]
async fn a_finished_reply_is_returned_redacted_and_the_cursor_holds() {
    let env = env("replies").await;
    let agent = "replies-agent";
    let dir = Paths::default().direct_session_data_dir("replies", agent);
    let mut transcript = open_transcript_store(&dir, agent).unwrap();
    for (id, kind, text) in [
        ("u", "user", "what is the token?".to_string()),
        ("t", "thinking", "hmm".to_string()),
        ("a", "text", format!("it is {CLI_TOKEN}")),
    ] {
        let mut event: NormalizedEvent = serde_json::from_value(json!({
            "id": id, "sessionId": agent, "ts": "2026-01-01T00:00:00Z",
            "provider": "claude", "kind": kind, "turnId": "t1", "text": text,
        }))
        .unwrap();
        transcript.append(&mut event);
    }
    transcript.close();

    let read = |after: &str| {
        env.call(
            McpAccess::Read,
            "read_replies",
            json!({"agentId": agent, "after": after, "waitSeconds": 0}),
        )
    };
    // The reply was already there before the first read.
    let first = read("0").await.unwrap();
    let texts: Vec<&str> = first["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["text"].as_str().unwrap())
        .collect();
    assert_eq!(texts, ["what is the token?", "it is [redacted]"]);

    let cursor = first["cursor"].as_str().unwrap();
    let empty = read(cursor).await.unwrap();
    assert_eq!(empty["messages"], json!([]));
    assert_eq!(empty["cursor"], cursor);
}
