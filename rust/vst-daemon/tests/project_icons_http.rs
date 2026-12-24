//! In-process HTTP + WS journey for project icons: placeholder (incl. legacy key),
//! `file:` icon inside/outside root, clear, and GET SVG hardening headers.

mod common;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::json;
use tower::ServiceExt;
use vst_types::events::ServerEvent;

use common::journey::{make_project, JourneyEnv};

#[tokio::test]
async fn project_icons_journey() {
    let mut env = JourneyEnv::new();
    let proj_dir = env.home.join("proj");
    std::fs::create_dir_all(proj_dir.join("assets")).unwrap();
    std::fs::write(proj_dir.join("assets/logo.svg"), b"<svg/>").unwrap();
    std::fs::write(env.home.join("outside.png"), b"png").unwrap();

    env.store
        .add_project(make_project("p1", &proj_dir, false))
        .await
        .unwrap();

    // 1. PATCH placeholder -> stored + ProjectUpdated.
    let (status, res) = env
        .patch_json("/api/projects/p1", json!({ "iconPlaceholder": "rocket" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(res["project"]["iconPlaceholder"], "rocket");
    env.wait_event(|e| matches!(e, ServerEvent::ProjectUpdated { project } if project.get("id").and_then(|v| v.as_str()) == Some("p1")))
        .await;

    // 2. Legacy placeholder key ("term") accepted (back-compat).
    let (status, res) = env
        .patch_json("/api/projects/p1", json!({ "iconPlaceholder": "term" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(res["project"]["iconPlaceholder"], "term");

    // 3. PATCH file: icon outside root -> 400 icon_not_in_project_root.
    let (status, err) = env
        .patch_json("/api/projects/p1", json!({ "icon": "file:../outside.png" }))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"], "icon_not_in_project_root");

    // 4. PATCH file: icon inside root -> stored; GET /api/projects/p1/icon serves bytes + SVG hardening headers.
    let (status, res) = env
        .patch_json(
            "/api/projects/p1",
            json!({ "icon": "file:assets/logo.svg" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(res["project"]["icon"], "file:assets/logo.svg");

    let resp = env
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/projects/p1/icon")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let csp = resp
        .headers()
        .get("content-security-policy")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(csp.contains("sandbox"));
    assert_eq!(
        resp.headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(bytes.as_ref(), b"<svg/>");

    // 5. Clear both via null.
    let (status, cleared) = env
        .patch_json(
            "/api/projects/p1",
            json!({ "icon": null, "iconPlaceholder": null }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(cleared["project"]["icon"].is_null());
    assert!(cleared["project"]["iconPlaceholder"].is_null());
}
