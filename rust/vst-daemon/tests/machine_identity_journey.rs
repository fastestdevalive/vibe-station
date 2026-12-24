//! A client reads the machine's identity, renames it, hears the change over
//! the WebSocket, and clears the override to get the detected values back.

#[path = "common/identity.rs"]
mod identity;

use axum::http::StatusCode;
use identity::{next_event, Daemon};
use serde_json::json;
use vst_machine::Detected;
use vst_types::MachineKind;

#[tokio::test]
async fn machine_rename_reaches_clients_and_clears_back_to_detected() {
    let daemon = Daemon::start().await;
    daemon.machine.apply_detected(Detected {
        name: Some("Detected Box".to_string()),
        kind: MachineKind::Mini,
        model: Some("Mac mini".to_string()),
        os_version: "15.0".to_string(),
    });
    let mut ws = daemon
        .connect(&format!("token={}", daemon.desktop_token))
        .await;

    let (status, check) = daemon.api("GET", "/api/auth/check", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(check["ok"], true);
    assert_eq!(check["machine"]["name"], "Detected Box");
    assert_eq!(check["machine"]["nameSource"], "detected");
    assert_eq!(check["machine"]["kind"], "mini");
    let id = check["machine"]["id"].as_str().unwrap().to_string();

    let body = json!({ "name": "Den server", "kind": "server" });
    let (status, patched) = daemon.api("PATCH", "/api/machine", Some(body)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(patched["nameSource"], "user");
    let event = next_event(&mut ws, "machine:updated").await;
    assert_eq!(event["machine"]["name"], "Den server");
    assert_eq!(event["machine"]["kind"], "server");

    let bad = json!({ "kind": "toaster" });
    let (status, _) = daemon.api("PATCH", "/api/machine", Some(bad)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let clear = json!({ "name": null, "kind": "" });
    let (status, _) = daemon.api("PATCH", "/api/machine", Some(clear)).await;
    assert_eq!(status, StatusCode::OK);
    let event = next_event(&mut ws, "machine:updated").await;
    assert_eq!(event["machine"]["name"], "Detected Box");
    assert_eq!(event["machine"]["kind"], "mini");

    // `/health` is public: the id, never the name.
    let (status, health) = daemon.api("GET", "/health", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(health["machineId"], id.as_str());
    assert!(health.get("name").is_none() && health.get("machine").is_none());
    assert!(!health.to_string().contains("Detected Box"));
}
