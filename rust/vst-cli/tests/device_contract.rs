//! Contract test for `vst device`: parsing, the `/api` paths and bodies, and
//! errors that carry the daemon's message (it names the holder).

use std::sync::{Arc, Mutex};

use axum::extract::{Json, Path};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};

use vst_cli::commands::device::{parse_device_command, run_device, DeviceCommand};

fn args(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| (*x).to_string()).collect()
}

fn command(v: &[&str]) -> DeviceCommand {
    parse_device_command(&args(v)).unwrap()
}

#[test]
fn bad_arguments_are_refused_before_any_request() {
    for bad in [
        &["tap", "d", "0.5"][..],
        &["tap", "d", "540", "200"],
        &["press", "d", "menu"],
        &["tap", "d"],
        &["ui", "d", "--element", "x"],
        &["nope", "d"],
    ] {
        assert!(parse_device_command(&args(bad)).is_err(), "{bad:?}");
    }
    assert_eq!(command(&[]), DeviceCommand::Help);
}

#[tokio::test]
async fn commands_use_prefixed_routes_with_the_callers_session() {
    let seen: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
    let device = json!({
        "id": "avd:Pixel", "name": "Pixel", "kind": "emulator",
        "platform": "android", "status": "live"
    });
    let list = json!({ "machine": "mac", "devices": [device], "notices": [] });
    let router = Router::new()
        .route(
            "/health",
            get(|| async {
                Json(json!({ "ok": true, "version": "0.1.0", "port": 1, "uptime": 1 }))
            }),
        )
        .route("/api/devices", get(move || async move { Json(list) }))
        .route(
            "/api/devices/:id/input",
            post({
                let seen = seen.clone();
                move |Path(id): Path<String>, headers: HeaderMap, Json(body): Json<Value>| async move {
                    let from = headers["x-vst-session"].to_str().unwrap().to_string();
                    seen.lock().unwrap().push((format!("{id} {from}"), body));
                    Json(json!({}))
                }
            }),
        )
        .route(
            "/api/devices/:id/take",
            post(|| async {
                (
                    StatusCode::CONFLICT,
                    Json(json!({ "error": "held", "message": "The agent \"fix\" is using this device" })),
                )
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    // The only test here that reads the environment.
    std::env::set_var("VST_DAEMON_URL", url);
    std::env::set_var("VST_SESSION", "sess-1");

    // By name, resolved to the id.
    run_device(command(&["tap", "pixel", "0.5", "0.25"]))
        .await
        .unwrap();
    run_device(command(&["tap", "pixel", "--element", "app:id/go"]))
        .await
        .unwrap();
    let refused = run_device(command(&["take", "avd:Pixel"])).await;
    assert_eq!(
        refused,
        Err(("The agent \"fix\" is using this device".to_string(), 1))
    );
    assert_eq!(
        *seen.lock().unwrap(),
        [
            (
                "avd:Pixel sess-1".to_string(),
                json!({ "action": { "type": "tap", "x": 0.5, "y": 0.25 } })
            ),
            (
                "avd:Pixel sess-1".to_string(),
                json!({ "action": { "type": "tapElement", "element": "app:id/go" } })
            )
        ]
    );
}
