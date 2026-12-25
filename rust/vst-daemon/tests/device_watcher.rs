//! The daemon built the way `run.rs` builds it must itself let go of devices
//! when sessions end. One test only: it sets `VST_FAKE_DEVICES` for its
//! process.

use std::sync::Arc;
use std::time::{Duration, Instant};

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_git::paths::Paths;
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};

use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, BuildServerOptions};

#[test]
fn build_state_releases_a_deleted_sessions_device() {
    // Before the runtime, so no other thread reads the environment meanwhile.
    std::env::set_var("VST_FAKE_DEVICES", "1");
    tokio::runtime::Runtime::new()
        .expect("runtime")
        .block_on(released());
}

async fn released() {
    let tmp = tempfile::tempdir().unwrap();
    let broadcaster = Broadcaster::new(16);
    // No `with_devices`: the devices and their watcher are `build_state`'s own.
    let state = build_state(BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: None,
        no_auth: false,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store: StoreHandle::open(tmp.path().join("test.db")).unwrap(),
        broadcaster: broadcaster.clone(),
        json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths: Paths::with_home(tmp.path().to_path_buf()),
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".to_string()),
        update: vst_daemon::update::UpdateService::for_tests(tmp.path()),
    });
    let devices = state.devices.clone();
    let mut changes = devices.subscribe();
    devices
        .take("sim:FAKE-IPHONE", Some("a"))
        .await
        .expect("claim");

    broadcaster.send(ServerEvent::SessionDeleted {
        session_id: "a".into(),
    });

    tokio::time::timeout(Duration::from_secs(5), async {
        while devices
            .device("sim:FAKE-IPHONE")
            .is_some_and(|d| d.holder.is_some())
        {
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("released");
}
