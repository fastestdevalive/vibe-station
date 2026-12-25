//! `GET /api/browser/ports/running` against real listening processes: this test
//! binary run again as a helper.

#[path = "common/forward.rs"]
mod forward;

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};

use forward::*;
use serde_json::{json, Value};
use vst_browser::PageGrant;
use vst_store::tunnel::TunnelStateRow;
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::domain::{ProjectRecord, TokenScope};

const ROLE: &str = "VST_TEST_HELPER";

/// Not a test of its own: does nothing unless started by one. `parent` starts a
/// `listen` child without `VST_SESSION`; `listen` serves a titled page until its
/// stdin closes.
#[test]
fn helper() {
    match std::env::var(ROLE).as_deref() {
        Ok("parent") => {
            let mut child = helper_command("listen");
            child.env_remove("VST_SESSION");
            child.spawn().unwrap().wait().unwrap();
        }
        Ok("listen") => listen(),
        _ => return,
    }
    // Nobody reads the test report any more.
    std::process::exit(0);
}

fn helper_command(role: &str) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["helper", "--exact", "--nocapture", "--test-threads=1"])
        .env(ROLE, role);
    command
}

fn listen() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    println!("\nPORT={}", listener.local_addr().unwrap().port());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut request = [0; 1024];
            let _ = stream.read(&mut request);
            let body = "<title>Tom &amp; Jerry</title>";
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    let _ = std::io::stdin().read_to_end(&mut Vec::new());
}

/// A helper that exits when dropped, with the port it listens on.
struct Listening {
    child: Child,
    port: u16,
}

impl Listening {
    fn start(role: &str, dir: &Path, session: Option<&str>) -> Self {
        let mut command = helper_command(role);
        command
            .current_dir(dir)
            .env_remove("VST_SESSION")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        if let Some(session) = session {
            command.env("VST_SESSION", session);
        }
        let mut child = command.spawn().unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let port = lines
            .map_while(Result::ok)
            .find_map(|line| line.strip_prefix("PORT=")?.parse().ok())
            .expect("the helper's port");
        Self { child, port }
    }
}

impl Drop for Listening {
    fn drop(&mut self) {
        // Closing stdin ends the listener, and then its parent.
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}

fn project(path: &Path) -> ProjectRecord {
    let at = "2026-01-01T00:00:00.000Z";
    serde_json::from_value(json!({
        "id": "p1", "absolutePath": path, "prefix": "p", "isGit": true,
        "createdAt": at, "directSessions": [], "openFiles": [],
        "worktrees": [{
            "id": "w1", "branch": "b", "baseBranch": "main", "baseSha": "0",
            "createdAt": at, "sortOrder": 0, "openFiles": [],
            "sessions": [{
                "id": "vs-1-a", "worktreeId": "w1", "projectId": "p1", "isMain": true,
                "sortOrder": 0, "type": "agent", "tmuxName": "t", "useTmux": false,
                "lifecycle": { "state": "idle", "lastTransitionAt": at },
            }],
        }],
    }))
    .unwrap()
}

#[tokio::test]
async fn running_ports() {
    let d = daemon().await;
    let repo = d.tmp.path().join("repo");
    d.store.add_project(project(&repo)).await.unwrap();
    let worktree = d.tmp.path().join("projects/p1/worktrees/w1");
    let inside = worktree.join("app");
    std::fs::create_dir_all(&inside).unwrap();

    let by_parent = Listening::start("parent", d.tmp.path(), Some("vs-1-a"));
    let by_folder = Listening::start("listen", &inside, Some("no-such-session"));
    // Neither a session nor a worktree: listed, never contacted.
    let other = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    other.set_nonblocking(true).unwrap();
    let other_port = other.local_addr().unwrap().port();
    // Refused by number: a browser listener and an enabled tunnel's port.
    let grant = PageGrant {
        document_rel_path: "r.html".into(),
        document_path: d.tmp.path().join("r.html"),
        scope_root: None,
        artifact_id: None,
    };
    let scope = ScopeKey {
        scope_kind: ScopeKind::Worktree,
        scope_id: "w1".into(),
    };
    let report = d
        .registry
        .create_report_target(scope, grant, Some("localhost"))
        .await
        .unwrap();
    let tunnelled = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let tunnel_port = tunnelled.local_addr().unwrap().port();
    d.store
        .set_tunnel_state(TunnelStateRow {
            enabled: true,
            port: Some(tunnel_port.into()),
            ..TunnelStateRow::empty()
        })
        .await;

    let token = d.token(TokenScope::Tauri);
    let (status, body) = d.get(&token, "/browser/ports/running").await;
    assert_eq!(status, 200);
    let answer: Value = serde_json::from_str(&body).unwrap();
    let listed = |port: u16| {
        let ports = answer["ports"].as_array().unwrap();
        let mut found = ports.iter().filter(|p| p["port"] == port);
        let first = found.next().cloned();
        assert!(found.next().is_none(), "one entry per port");
        first
    };

    let entry = listed(by_parent.port).expect("found through its parent");
    assert_eq!(entry["sessionId"], "vs-1-a", "{entry}");
    assert_eq!(entry["worktreeId"], "w1");
    assert_eq!(entry["title"], "Tom & Jerry");
    assert!(entry["process"].is_string());

    let entry = listed(by_folder.port).expect("found through its folder");
    assert_eq!(entry["worktreeId"], "w1", "{entry}");
    assert!(entry.get("sessionId").is_none() && entry.get("title").is_none());

    let entry = listed(other_port).expect("another program's port");
    assert!(entry.get("sessionId").is_none() && entry.get("worktreeId").is_none());
    let contacted = other.accept().map(|_| ()).map_err(|e| e.kind());
    assert_eq!(contacted, Err(std::io::ErrorKind::WouldBlock));

    for port in [d.port, report.port, tunnel_port] {
        assert!(listed(port).is_none(), "{port} is refused");
    }
}
