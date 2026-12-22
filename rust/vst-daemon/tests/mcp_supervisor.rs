//! MCP supervisor and address options, with shell scripts standing in for the
//! child programs and an injected reachability probe. Starts no daemon and
//! never runs `cloudflared`, `tailscale` or the network.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use tempfile::{tempdir, TempDir};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_git::paths::Paths;
use vst_store::StoreHandle;
use vst_types::rest::mcp::{
    McpAddressKind, McpEnableBody, McpProblemCode, McpRetryBody, McpState, McpStatus,
};
use vst_types::rest::mobile_auth::CloudflaredBinary;
use vst_types::Broadcaster;

use vst_daemon::mcp::address::probe::Probe;
use vst_daemon::mcp::contracts::Service;
use vst_daemon::mcp::service::{Hooks, McpService};
use vst_daemon::mcp::supervisor::{Markers, Timings};
use vst_daemon::mcp::{McpDeps, Notifier};
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, BuildServerOptions};

const PORT: u16 = 7621;

#[derive(Default)]
struct FakeProbe {
    ok: AtomicBool,
}

#[async_trait]
impl Probe for FakeProbe {
    async fn probe(&self, _origin: &str, _instance_id: &str) -> bool {
        self.ok.load(Ordering::SeqCst)
    }
}

struct Rig {
    tmp: TempDir,
    store: StoreHandle,
    service: McpService,
    probe: Arc<FakeProbe>,
    changes: mpsc::UnboundedReceiver<()>,
    _origin: watch::Receiver<Option<String>>,
}

/// An executable script that appends its PID and arguments to `<name>.pids` /
/// `<name>.args` in `dir`, then runs `body`.
fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    let out = dir.display();
    std::fs::write(
        &path,
        format!("#!/bin/sh\necho $$ >> '{out}/{name}.pids'\necho \"$*\" >> '{out}/{name}.args'\n{body}\n"),
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// Runs until stdin closes or it is signalled.
const WAIT: &str = "while read -r line; do :; done";

fn rig(cloudflared_body: &str) -> Rig {
    let tmp = tempdir().unwrap();
    let dir = tmp.path();
    let store = StoreHandle::open(dir.join("vibe-station.db")).unwrap();
    let state = build_state(BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: None,
        no_auth: false,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store: store.clone(),
        broadcaster: Broadcaster::new(16),
        json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths: Paths::with_home(dir.to_path_buf()),
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".to_string()),
        update: vst_daemon::update::UpdateService::for_tests(dir),
    });
    let server = script(
        dir,
        "server",
        &format!(
            "read -r cfg\necho \"$cfg\" > '{}/server.stdin'\necho 'not json'\necho '{{\"type\":\"listening\"}}'\n{WAIT}",
            dir.display()
        ),
    );
    let tsnet = script(
        dir,
        "tsnet",
        &format!(
            "read -r start\necho \"$start\" > '{}/tsnet.stdin'\necho 'noise'\necho '{{\"type\":\"state\",\"state\":\"starting\"}}'\necho '{{\"type\":\"running\",\"dnsName\":\"box-mcp.tail1.ts.net\"}}'\n{WAIT}",
            dir.display()
        ),
    );
    let cloudflared = script(dir, "cloudflared", cloudflared_body);
    let probe = Arc::new(FakeProbe::default());
    let ms = Duration::from_millis;
    let hooks = Hooks {
        server_program: Some(server),
        tsnet_program: Some(tsnet),
        cloudflared: Some(CloudflaredBinary::Installed {
            path: cloudflared.display().to_string(),
            version: "2026.1.0".to_string(),
        }),
        probe: probe.clone(),
        timings: Timings {
            backoff: vec![ms(20)],
            probe_start_interval: ms(20),
            probe_on_interval: ms(20),
            stop_grace: ms(2000),
            ..Timings::default()
        },
    };
    let (notify, changes) = Notifier::channel();
    let (origin_tx, origin) = watch::channel(None);
    let deps = McpDeps::from_state(&state, "/nonexistent/vst".into());
    Rig {
        service: McpService::with_hooks(&deps, origin_tx, notify, hooks),
        store,
        probe,
        changes,
        _origin: origin,
        tmp,
    }
}

impl Rig {
    /// Wait for a status that satisfies `ready`, woken by the change signal.
    async fn until(&mut self, what: &str, ready: impl Fn(&McpStatus) -> bool) -> McpStatus {
        let wait = async {
            loop {
                let status = self.service.address().await;
                if ready(&status) {
                    return status;
                }
                self.changes.recv().await.unwrap();
            }
        };
        match tokio::time::timeout(Duration::from_secs(15), wait).await {
            Ok(status) => status,
            Err(tokio::time::error::Elapsed { .. }) => {
                panic!("never {what}: {:?}", self.service.address().await)
            }
        }
    }

    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.tmp.path().join(name)).unwrap_or_default()
    }

    fn pids(&self, name: &str) -> Vec<u32> {
        self.read(&format!("{name}.pids"))
            .lines()
            .map(|l| l.parse().unwrap())
            .collect()
    }
}

async fn alive(pid: u32) -> bool {
    Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stderr(Stdio::null())
        .status()
        .await
        .unwrap()
        .success()
}

fn body(kind: McpAddressKind) -> McpEnableBody {
    McpEnableBody {
        kind,
        hostname: None,
        tunnel_token: None,
        custom_url: None,
        port: None,
    }
}

fn code(status: &McpStatus) -> Option<McpProblemCode> {
    status.problem.as_ref().map(|p| p.code)
}

#[tokio::test]
async fn enable_probe_restart_and_disable() {
    let mut rig = rig(WAIT);
    rig.service
        .enable(body(McpAddressKind::Tailscale))
        .await
        .unwrap();
    assert_eq!(rig.service.address().await.state, McpState::Starting);
    rig.until("got an address", |s| s.public_url.is_some())
        .await;

    rig.probe.ok.store(true, Ordering::SeqCst);
    let on = rig.until("on", |s| s.state == McpState::On).await;
    assert_eq!(
        on.public_url.as_deref(),
        Some("https://box-mcp.tail1.ts.net/mcp")
    );
    assert_eq!(
        rig.service.meta().await.public_origin.as_deref(),
        Some("https://box-mcp.tail1.ts.net")
    );
    let stdin: serde_json::Value = serde_json::from_str(&rig.read("server.stdin")).unwrap();
    let secret = stdin["secret"].as_str().unwrap().to_string();
    assert_eq!(stdin["clientIpHeader"], "x-vst-client-ip");
    assert!(rig.service.secret_matches(&secret));
    assert!(!rig.service.secret_matches("guess"));

    rig.probe.ok.store(false, Ordering::SeqCst);
    let down = rig.until("down", |s| s.state == McpState::Down).await;
    assert_eq!(code(&down), Some(McpProblemCode::Disconnected));
    rig.probe.ok.store(true, Ordering::SeqCst);
    rig.until("on again", |s| s.state == McpState::On).await;

    let first = rig.pids("server")[0];
    Command::new("kill")
        .args(["-KILL", &first.to_string()])
        .status()
        .await
        .unwrap();
    let pids = rig.tmp.path().join("server.pids");
    rig.until("restarted", |s| {
        let spawns = std::fs::read_to_string(&pids).unwrap().lines().count();
        spawns == 2 && s.state == McpState::On
    })
    .await;
    assert!(
        !rig.service.secret_matches(&secret),
        "a new secret per spawn"
    );

    // The device name is saved at first use and sent from then on, whatever
    // the host is called by then: the address is permanent.
    let mut row = rig.store.mcp_config().await.unwrap();
    assert!(row.device_name.is_some());
    row.device_name = Some("kept-mcp".to_string());
    rig.store.set_mcp_config(row).await.unwrap();
    rig.service.retry(McpRetryBody::default()).await.unwrap();
    rig.until("on after retry", |s| s.state == McpState::On)
        .await;
    assert!(rig.read("tsnet.stdin").contains("kept-mcp"));

    rig.service.note_authenticated().await;
    assert!(rig.service.address().await.last_reached_at.is_some());
    rig.service.disable().await.unwrap();
    assert_eq!(rig.service.address().await.state, McpState::Off);
    assert_eq!(rig.service.address().await.last_reached_at, None);
    let pids = [rig.pids("server"), rig.pids("tsnet")].concat();
    for pid in pids {
        assert!(!alive(pid).await, "{pid} survived disable");
    }
    let row = rig.store.mcp_config().await.unwrap();
    assert!(!row.enabled);
    assert_eq!((row.server_pid, row.helper_pid), (None, None));
}

/// A process whose command line ends with `args` and lives while stdin is open.
fn bystander(args: &[&str]) -> tokio::process::Child {
    Command::new("/bin/sh")
        .args(["-c", "echo up; read -r line; exit 0", "sh"])
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}

/// Wait for the shell to be running (past `exec`).
async fn started(child: &mut tokio::process::Child) {
    use tokio::io::AsyncReadExt;
    let mut up = [0u8; 2];
    child
        .stdout
        .as_mut()
        .unwrap()
        .read_exact(&mut up)
        .await
        .unwrap();
}

#[tokio::test]
async fn only_recorded_children_with_the_marker_are_killed() {
    let rig = rig(WAIT);
    let markers = Markers::new(rig.tmp.path());
    let dir = markers.dir.display().to_string();
    let state_dir = markers.tsnet_state_dir().display().to_string();
    let other = format!("{dir}-other");

    let mut ours = bystander(&["mcp-serve", "--marker", &dir]);
    let mut helper = bystander(&["--state-dir", &state_dir]);
    // Recorded, but shaped like the phone tunnel.
    let mut phone = bystander(&["cloudflared", "tunnel", "--url", "http://127.0.0.1:7422"]);
    for child in [&mut ours, &mut helper, &mut phone] {
        started(child).await;
    }
    let mut row = rig.store.mcp_config().await.unwrap();
    row.server_pid = ours.id().map(i64::from);
    row.helper_pid = helper.id().map(i64::from);
    row.tunnel_pid = phone.id().map(i64::from);
    rig.store.set_mcp_config(row.clone()).await.unwrap();

    rig.service.start_on_boot().await;
    for child in [&mut ours, &mut helper] {
        tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .expect("the marked orphan is killed")
            .unwrap();
    }
    assert!(
        phone.try_wait().unwrap().is_none(),
        "unmarked PID was killed"
    );
    let row = rig.store.mcp_config().await.unwrap();
    assert_eq!(
        (row.server_pid, row.helper_pid, row.tunnel_pid),
        (None, None, None)
    );

    // Another install's marker is not ours either.
    let mut foreign = bystander(&["mcp-serve", "--marker", &other]);
    started(&mut foreign).await;
    let mut row = row;
    row.server_pid = foreign.id().map(i64::from);
    rig.store.set_mcp_config(row).await.unwrap();
    rig.service.start_on_boot().await;
    assert!(foreign.try_wait().unwrap().is_none());
}

#[tokio::test]
async fn quick_tunnel_is_invisible_to_the_phone_sweep() {
    let mut rig = rig(&format!(
        "echo 'INF | https://abc-def.trycloudflare.com |' >&2\n{WAIT}"
    ));
    rig.probe.ok.store(true, Ordering::SeqCst);
    rig.service
        .enable(body(McpAddressKind::CloudflareQuick))
        .await
        .unwrap();
    let on = rig.until("on", |s| s.state == McpState::On).await;
    assert_eq!(
        on.public_url.as_deref(),
        Some("https://abc-def.trycloudflare.com/mcp")
    );
    let args = format!("cloudflared {}", rig.read("cloudflared.args").trim());
    assert!(
        args.contains(&format!("--url=http://127.0.0.1:{PORT}")),
        "{args}"
    );
    assert!(args.contains("--config"), "{args}");
    assert!(!vst_lifecycle::cloudflared::is_vst_quick_tunnel_args(
        &args,
        &[PORT]
    ));
    rig.service.shutdown().await;
    assert!(!alive(rig.pids("cloudflared")[0]).await);
    let row = rig.store.mcp_config().await.unwrap();
    assert!(row.enabled, "shutdown keeps the server enabled");
}

#[tokio::test]
async fn a_quick_tunnel_that_stopped_comes_back_by_itself() {
    // Three starts exit at once, as when offline. The fourth waits for the
    // test to have seen "down", then gets an address.
    let mut rig = rig(&format!(
        "d=$(dirname \"$0\")\n[ \"$(wc -l < \"$d/cloudflared.pids\")\" -le 3 ] && exit 1\nwhile [ ! -e \"$d/online\" ]; do sleep 0.02; done\necho 'INF | https://abc-def.trycloudflare.com |' >&2\n{WAIT}"
    ));
    rig.probe.ok.store(true, Ordering::SeqCst);
    rig.service
        .enable(body(McpAddressKind::CloudflareQuick))
        .await
        .unwrap();
    let down = rig.until("down", |s| s.state == McpState::Down).await;
    assert_eq!(code(&down), Some(McpProblemCode::TunnelStopped));

    std::fs::write(rig.tmp.path().join("online"), "").unwrap();
    let on = rig.until("on", |s| s.state == McpState::On).await;
    assert_eq!(
        on.public_url.as_deref(),
        Some("https://abc-def.trycloudflare.com/mcp")
    );
    assert_eq!(rig.pids("cloudflared").len(), 4);
    rig.service.disable().await.unwrap();
}

#[tokio::test]
async fn tunnel_token_stays_in_its_file() {
    const TOKEN: &str = "eyJhIjoiMSIsInQiOiIyIiwicyI6IjMifQ";
    let tmp_env = "echo \"$TUNNEL_TOKEN_FILE $TUNNEL_TOKEN\" > \"$(dirname \"$0\")/env\"";
    // Rejected only once the test creates `reject`.
    let mut rig = rig(&format!(
        "{tmp_env}\nif [ -e \"$(dirname \"$0\")/reject\" ]; then echo 'ERR Register tunnel error from server side error=\"Unauthorized: Invalid tunnel secret\"' >&2; fi\n{WAIT}"
    ));
    rig.probe.ok.store(true, Ordering::SeqCst);
    let mut enable = body(McpAddressKind::CloudflareNamed);
    enable.hostname = Some("mcp.example.com".to_string());
    enable.tunnel_token = Some(TOKEN.to_string());
    rig.service.enable(enable).await.unwrap();
    let on = rig.until("on", |s| s.state == McpState::On).await;
    assert_eq!(
        on.public_url.as_deref(),
        Some("https://mcp.example.com/mcp")
    );
    assert!(on.token_saved);
    assert!(!serde_json::to_string(&on).unwrap().contains(TOKEN));

    let file = Markers::new(rig.tmp.path()).dir.join("cloudflare-token");
    let mode = std::fs::metadata(&file).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    // The fake writes these before it waits; a restart below re-reads them.
    std::fs::write(rig.tmp.path().join("reject"), "").unwrap();
    rig.service.retry(McpRetryBody::default()).await.unwrap();
    let rejected = rig.until("rejected", |s| s.state == McpState::Error).await;
    assert_eq!(code(&rejected), Some(McpProblemCode::TokenRejected));
    assert!(!serde_json::to_string(&rejected).unwrap().contains(TOKEN));

    let args = rig.read("cloudflared.args");
    assert!(!args.contains(TOKEN), "{args}");
    assert!(args.contains(" run"), "{args}");
    assert_eq!(rig.read("env").trim(), file.display().to_string());
    rig.service.disable().await.unwrap();
}
