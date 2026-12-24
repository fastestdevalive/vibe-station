//! A shipped phone app pairs, is listed correctly, names itself on connect,
//! gets a user label, and falls back to its own name when the label is cleared.

#[path = "common/identity.rs"]
mod identity;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use identity::{next_event, Daemon};
use serde_json::{json, Value};

async fn only_device(daemon: &Daemon) -> Value {
    let (status, body) = daemon.api("GET", "/api/auth/sessions", None).await;
    assert_eq!(status, StatusCode::OK);
    let sessions = body["sessions"].as_array().unwrap();
    let devices: Vec<&Value> = sessions.iter().filter(|s| !s["client"].is_null()).collect();
    assert_eq!(devices.len(), 1, "{body}");
    devices[0].clone()
}

#[tokio::test]
async fn paired_phone_is_named_renamed_and_restored() {
    let daemon = Daemon::start().await;
    let mut observer = daemon
        .connect(&format!("token={}", daemon.desktop_token))
        .await;

    // Pair with exactly the headers the shipped iOS app sends.
    let pair = Request::builder()
        .uri(format!("/mobile-auth?code={}", daemon.pairing_code()))
        .header("x-vst-client", "ios")
        .header("x-vst-client-version", "0.0.13")
        .header("user-agent", "ktor-client")
        .body(Body::empty())
        .unwrap();
    let (status, headers, _) = daemon.send(pair).await;
    assert_eq!(status, StatusCode::OK);
    let cookie = headers[header::SET_COOKIE].to_str().unwrap();
    let cookie = cookie.split(';').next().unwrap().to_string();
    let token = cookie.split_once('=').unwrap().1.to_string();

    let device = only_device(&daemon).await;
    assert_eq!(device["client"]["kind"], "ios_app");
    assert_eq!(device["client"]["appVersion"], "0.0.13");
    assert_eq!(device["deviceName"], "iOS app");
    let id = device["tokenId"].as_str().unwrap().to_string();

    // `kind=ios_app; name=Den%20phone`, percent-encoded again as a query value.
    let _phone = daemon
        .connect(&format!(
            "token={token}&client=kind%3Dios_app%3B%20name%3DDen%2520phone&clientVersion=0.0.14"
        ))
        .await;
    let event = next_event(&mut observer, "auth:session_updated").await;
    assert_eq!(event["tokenId"], id.as_str());
    assert_eq!(event["deviceName"], "Den phone");
    assert_eq!(event["client"]["appVersion"], "0.0.14");

    // A device may only rename itself.
    let other = Request::builder()
        .method("PATCH")
        .uri("/api/auth/sessions/someone-else")
        .header("cookie", &cookie)
        .header("x-vst-csrf", "1")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"label":"Mine now"}"#))
        .unwrap();
    let (status, _, _) = daemon.send(other).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let uri = format!("/api/auth/sessions/{id}");
    let label = json!({ "label": "Kitchen phone" });
    let (status, _) = daemon.api("PATCH", &uri, Some(label)).await;
    assert_eq!(status, StatusCode::OK);
    let event = next_event(&mut observer, "auth:session_updated").await;
    assert_eq!(event["label"], "Kitchen phone");
    assert_eq!(event["deviceName"], "Kitchen phone");
    assert_eq!(only_device(&daemon).await["deviceName"], "Kitchen phone");

    let clear = json!({ "label": null });
    let (status, _) = daemon.api("PATCH", &uri, Some(clear)).await;
    assert_eq!(status, StatusCode::OK);
    let event = next_event(&mut observer, "auth:session_updated").await;
    assert!(event.get("label").is_none());
    assert_eq!(event["deviceName"], "Den phone");
}
