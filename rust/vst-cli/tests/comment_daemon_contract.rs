//! Contract tests for `vst comment list|show`.
//!
//! The mock daemon mounts every route under `/api/...` (only `/health` stays at
//! root), exactly like the real `.nest("/api", api)` -- an unprefixed mock route
//! would pass while encoding the wrong convention (docs/API-CONTRACT.md "CLI").
//!
//! The CLI reads `VST_DAEMON_URL`/`VST_WORKTREE`/`VST_PROJECT`, which are
//! process-global, so every test that sets them holds `ENV_LOCK`.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::extract::{Json, Path, Query};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};

use vst_cli::commands::comment::answer::{parse_comment_reply, parse_comment_resolve, send_answer};
use vst_cli::commands::comment::list::{
    fetch_threads, parse_comment_list_options, render_output as render_list, request_path,
};
use vst_cli::commands::comment::show::{
    fetch_thread, parse_comment_show_options, render_output as render_show,
};
use vst_cli::program::{parse_args, Command, CommentCommand};

static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn thread(id: &str, number: u32, path: &str, text: &str) -> Value {
    json!({
        "id": id, "scopeKind": "worktree", "scopeId": "wt-1", "number": number, "key": path,
        "target": { "kind": "text", "surface": "file", "path": path, "pathKind": "repo",
            "lines": { "start": 4, "end": 6 }, "quote": "let x = 1;", "prefix": "",
            "suffix": "", "occurrence": 0 },
        "anchor": { "state": "anchored" },
        "messages": [{ "id": format!("{id}-m"), "author": "user", "text": text, "state": "sent",
            "createdAt": "2026-10-27T10:00:00.000Z", "updatedAt": "2026-10-27T10:00:00.000Z" }],
        "createdAt": "2026-10-27T10:00:00.000Z", "updatedAt": "2026-10-27T10:00:00.000Z"
    })
}

async fn serve(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    format!("http://{addr}")
}

fn health() -> axum::routing::MethodRouter {
    get(|| async { Json(json!({ "ok": true, "version": "0.1.0", "port": 1, "uptime": 1 })) })
}

struct Env;
impl Env {
    fn set(url: &str) -> Env {
        std::env::set_var("VST_DAEMON_URL", url);
        std::env::remove_var("VST_WORKTREE");
        std::env::remove_var("VST_PROJECT");
        std::env::remove_var("VST_SESSION");
        Env
    }
}
impl Drop for Env {
    fn drop(&mut self) {
        for k in [
            "VST_DAEMON_URL",
            "VST_WORKTREE",
            "VST_PROJECT",
            "VST_SESSION",
        ] {
            std::env::remove_var(k);
        }
    }
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

#[derive(serde::Deserialize)]
struct ListQuery {
    status: Option<String>,
}

/// The scopes and `status` values the mock was asked for.
type Seen = Arc<Mutex<Vec<(String, Option<String>)>>>;

fn router(seen: Seen) -> Router {
    let list = |scope: &'static str, seen: Seen| {
        get(move |Path(id): Path<String>, Query(q): Query<ListQuery>| {
            let seen = seen.clone();
            async move {
                seen.lock()
                    .unwrap()
                    .push((format!("{scope}/{id}"), q.status.clone()));
                let mut threads = vec![thread("c1", 1, "src/a.rs", "rename this")];
                if q.status.as_deref() == Some("all") {
                    threads.push(thread("d2-long-id", 2, "src/b.rs", "resolved one"));
                }
                Json(
                    json!({ "threads": threads, "nextNumber": 3, "resolvedCount": 1,
                    "attachedTo": null, "terminalDeliveries": [] }),
                )
            }
        })
    };
    Router::new()
        .route("/health", health())
        .route(
            "/api/worktrees/:id/comment-threads",
            list("worktrees", seen.clone()),
        )
        .route("/api/projects/:id/comment-threads", list("projects", seen))
        .route(
            "/api/comment-threads/:id",
            get(|Path(id): Path<String>| async move {
                if id == "c1" {
                    Json(json!({ "thread": thread("c1", 1, "src/a.rs", "rename this") }))
                        .into_response()
                } else {
                    (
                        StatusCode::NOT_FOUND,
                        Json(json!({ "error": "not_found", "message": "x" })),
                    )
                        .into_response()
                }
            }),
        )
}

#[test]
fn comment_subcommands_parse() {
    assert_eq!(
        parse_args(["vst", "comment", "list", "--all", "--json"]),
        Command::Comment(CommentCommand::List {
            args: s(&["--all", "--json"])
        })
    );
    assert!(matches!(
        parse_args(["vst", "comment", "show", "c1"]),
        Command::Comment(CommentCommand::Show { .. })
    ));
    assert!(matches!(
        parse_args(["vst", "comment", "nope"]),
        Command::Comment(CommentCommand::Unknown(_))
    ));
    assert!(parse_comment_show_options(&s(&[])).is_err());
    assert!(parse_comment_show_options(&s(&["a", "b"])).is_err());
    assert!(parse_comment_list_options(&s(&["extra"])).is_err());
}

#[tokio::test]
async fn list_json_prints_the_array_from_the_prefixed_scope_route() {
    let _g = ENV_LOCK.lock().await;
    let seen: Seen = Arc::default();
    let _env = Env::set(&serve(router(seen.clone())).await);
    std::env::set_var("VST_WORKTREE", "wt-1");

    let opts = parse_comment_list_options(&s(&["--all", "--json"])).unwrap();
    assert_eq!(
        request_path(&opts),
        "/worktrees/wt-1/comment-threads?status=all"
    );
    let all = fetch_threads(&request_path(&opts)).await.expect("ok");
    let printed = render_list(opts.json, &all);
    let parsed: Value = serde_json::from_str(&printed[0]).unwrap();
    assert_eq!(parsed.as_array().expect("a bare array").len(), 2);

    // Without --all only the open threads are asked for.
    let open = parse_comment_list_options(&s(&[])).unwrap();
    let open = fetch_threads(&request_path(&open)).await.unwrap();
    assert_eq!(open.len(), 1);
    let table = render_list(false, &open).join("\n");
    assert!(
        table.contains("src/a.rs:L4-6") && table.contains("rename this"),
        "{table}"
    );

    let seen = seen.lock().unwrap();
    assert_eq!(seen[0].1.as_deref(), Some("all"));
    assert_eq!(seen[1], ("worktrees/wt-1".to_string(), None));
}

#[tokio::test]
async fn project_scope_comes_from_the_environment_when_no_worktree() {
    let _g = ENV_LOCK.lock().await;
    let seen: Seen = Arc::default();
    let _env = Env::set(&serve(router(seen.clone())).await);
    std::env::set_var("VST_PROJECT", "p-1");
    let opts = parse_comment_list_options(&s(&[])).unwrap();
    assert_eq!(opts.path, "/projects/p-1/comment-threads");
    fetch_threads(&request_path(&opts)).await.expect("ok");
    assert_eq!(seen.lock().unwrap()[0].0, "projects/p-1");
    // No scope at all is a usage error, before any request.
    std::env::remove_var("VST_PROJECT");
    assert!(parse_comment_list_options(&s(&[])).is_err());
}

#[tokio::test]
async fn show_prints_the_thread_takes_a_prefix_and_404_exits_2() {
    let _g = ENV_LOCK.lock().await;
    let _env = Env::set(&serve(router(Arc::default())).await);

    let t = fetch_thread("c1").await.expect("ok");
    assert_eq!(t.number, 1);
    let opts = parse_comment_show_options(&s(&["c1", "--json"])).unwrap();
    let json = render_show(opts.json, &t);
    assert_eq!(serde_json::from_str::<Value>(&json[0]).unwrap()["id"], "c1");
    let detail = render_show(false, &t).join("\n");
    assert!(detail.contains("Where:   src/a.rs:L4-6"), "{detail}");
    assert!(
        detail.contains("  | let x = 1;") && detail.contains("  | rename this"),
        "{detail}"
    );

    // Without a scope a prefix cannot be resolved.
    let err = fetch_thread("d2").await.unwrap_err();
    assert_eq!(err, ("not found".to_string(), 2));
    std::env::set_var("VST_WORKTREE", "wt-1");
    assert_eq!(fetch_thread("d2").await.unwrap().id, "d2-long-id");
    assert_eq!(fetch_thread("gone").await.unwrap_err().1, 2);
}

#[tokio::test]
async fn reply_and_resolve_post_as_the_session_to_the_full_id() {
    let _g = ENV_LOCK.lock().await;
    let posted: Arc<Mutex<Vec<(String, String, Value)>>> = Arc::default();
    let answer = |verb: &'static str| {
        let posted = posted.clone();
        axum::routing::post(
            move |Path(id): Path<String>,
                  headers: axum::http::HeaderMap,
                  Json(body): Json<Value>| {
                let posted = posted.clone();
                async move {
                    let session = headers
                        .get("x-vst-session")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_string();
                    posted
                        .lock()
                        .unwrap()
                        .push((format!("{id}/{verb}"), session, body));
                    Json(json!({ "thread": thread(&id, 1, "src/a.rs", "rename this") }))
                }
            },
        )
    };
    let router = router(Arc::default())
        .route("/api/comment-threads/:id/replies", answer("replies"))
        .route("/api/comment-threads/:id/resolve", answer("resolve"));
    let _env = Env::set(&serve(router).await);
    std::env::set_var("VST_SESSION", "s-1");
    std::env::set_var("VST_WORKTREE", "wt-1");

    let reply = parse_comment_reply(&s(&["d2", "which one?"])).unwrap();
    assert_eq!(send_answer(reply).await.unwrap(), "Replied to comment 1.");
    let resolve = parse_comment_resolve(&s(&["c1", "--note", "done"])).unwrap();
    assert_eq!(send_answer(resolve).await.unwrap(), "Resolved comment 1.");
    assert!(parse_comment_reply(&s(&["c1"])).is_err());

    let posted = posted.lock().unwrap();
    assert_eq!(
        posted[0],
        (
            "d2-long-id/replies".into(),
            "s-1".into(),
            json!({ "text": "which one?" })
        )
    );
    assert_eq!(posted[1].0, "c1/resolve");
    assert_eq!(posted[1].2, json!({ "note": "done" }));
}
