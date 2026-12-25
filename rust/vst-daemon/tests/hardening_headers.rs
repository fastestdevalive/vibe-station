//! Tests for the security headers applied to raw-file and SPA responses.
//!
//! Raw files served to the browser (`handle_*_get_file`, LSP external files)
//! must carry `x-content-type-options: nosniff` and a sandboxed
//! `content-security-policy` so attacker-influenced repo content (SVG, HTML,
//! markdown) can't execute script with the daemon origin. The SPA fallback
//! carries a broader CSP that still allows the built UI (wasm, Google Fonts,
//! blob images). Uses `tower::ServiceExt::oneshot` — no real TCP port is ever
//! bound, and all state lives under a `tempfile::tempdir()`.

use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use axum::http::{Request, StatusCode};
use axum::response::IntoResponse;
use tempfile::tempdir;
use tower::ServiceExt;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_git::paths::Paths;
use vst_routes::auth::AuthState;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;

use vst_daemon::network::NetworkControl;
use vst_daemon::server::{
    build_app, harden_raw_file_response, spa_csp_for_host, BuildServerOptions, RAW_FILE_CSP,
    SPA_CSP,
};

fn make_opts(tmp: &Path, dist_path: std::path::PathBuf) -> BuildServerOptions {
    let db_path = tmp.join("test.db");
    let store = StoreHandle::open(&db_path).unwrap();
    let broadcaster = Broadcaster::new(16);
    let json_registry = Arc::new(JsonAgentRegistry::<JsonAgentSession>::new());
    let paths = Paths::with_home(tmp.to_path_buf());
    BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: Some(AuthState::new("super-secret-token", 0)),
        no_auth: false,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: Some(dist_path),
        persist_epoch: None,
        store,
        broadcaster,
        json_registry,
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths,
        limits: vst_harness_limits::LimitsHandle::inert(
            vst_types::events::Broadcaster::new(16),
            "test".to_string(),
        ),
        update: vst_daemon::update::UpdateService::for_tests(tmp),
    }
}

/// A non-loopback (tunnel) request — otherwise the middleware skips auth as a
/// loopback unit-test default.
fn remote_get(uri: &str) -> Request<axum::body::Body> {
    Request::builder()
        .uri(uri)
        .method("GET")
        .header("cf-connecting-ip", "1.2.3.4")
        .body(axum::body::Body::empty())
        .unwrap()
}

/// Build a temp dir acting as the SPA `dist` root.
fn dist_fixture() -> (tempfile::TempDir, std::path::PathBuf) {
    let tmp = tempdir().unwrap();
    let dist = tmp.path().join("dist");
    std::fs::create_dir_all(dist.join("assets")).unwrap();
    std::fs::write(dist.join("assets").join("app.js"), "console.log(1)").unwrap();
    std::fs::write(dist.join("index.html"), "<html>index</html>").unwrap();
    (tmp, dist)
}

#[test]
fn harden_raw_file_response_keeps_content_type_and_sets_headers() {
    let resp = harden_raw_file_response(
        (
            [(axum::http::header::CONTENT_TYPE, "image/svg+xml")],
            "svg".to_string(),
        )
            .into_response(),
    );

    assert_eq!(
        resp.headers()
            .get(axum::http::header::CONTENT_TYPE)
            .unwrap(),
        "image/svg+xml"
    );
    assert_eq!(
        resp.headers()
            .get(axum::http::header::X_CONTENT_TYPE_OPTIONS)
            .unwrap(),
        "nosniff"
    );
    let csp = resp
        .headers()
        .get(axum::http::header::CONTENT_SECURITY_POLICY)
        .unwrap()
        .to_str()
        .unwrap();
    assert_eq!(csp, RAW_FILE_CSP);
    assert!(csp.starts_with("sandbox"));
}

#[tokio::test]
async fn spa_fallback_sets_csp_on_index_and_assets() {
    let (tmp, dist) = dist_fixture();
    let router = build_app(make_opts(tmp.path(), dist));

    for uri in ["/", "/assets/app.js"] {
        let resp = router.clone().oneshot(remote_get(uri)).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{} should be served", uri);
        let csp = resp
            .headers()
            .get(axum::http::header::CONTENT_SECURITY_POLICY)
            .unwrap()
            .to_str()
            .unwrap();
        assert_eq!(csp, SPA_CSP, "{} should carry the SPA CSP", uri);
    }
}

#[test]
fn spa_csp_allows_wasm_and_forbids_inline_script() {
    assert!(SPA_CSP.contains("script-src 'self' 'wasm-unsafe-eval'"));
    // Find the script-src directive and assert it has no 'unsafe-inline'.
    let script_src = SPA_CSP
        .split(';')
        .map(str::trim)
        .find(|d| d.starts_with("script-src"))
        .expect("SPA_CSP should have a script-src directive");
    assert!(!script_src.contains("'unsafe-inline'"));
}

fn frame_src(csp: &str) -> Option<&str> {
    csp.split(';')
        .map(str::trim)
        .find(|d| d.starts_with("frame-src"))
}

#[test]
fn spa_csp_for_loopback_hosts_permits_loopback_listener_origins() {
    for host in ["localhost", "127.0.0.1"] {
        let csp = spa_csp_for_host(Some(host));
        let frame = frame_src(&csp).expect("loopback host should emit frame-src");
        assert!(frame.contains("http://127.0.0.1:*"), "{host}: {csp}");
        assert!(frame.contains("https://127.0.0.1:*"), "{host}: {csp}");
        assert!(frame.contains("http://localhost:*"), "{host}: {csp}");
        assert!(frame.contains("https://localhost:*"), "{host}: {csp}");
        assert!(!frame.contains("'self'"), "{host}: {csp}");
        assert!(csp.starts_with(SPA_CSP));
    }

    let csp = spa_csp_for_host(Some("[::1]"));
    let frame = frame_src(&csp).expect("[::1] should emit frame-src");
    for origin in [
        "http://[::1]:*",
        "https://[::1]:*",
        "http://127.0.0.1:*",
        "https://127.0.0.1:*",
        "http://localhost:*",
        "https://localhost:*",
    ] {
        assert!(frame.contains(origin), "missing {origin}: {csp}");
    }
    assert!(!frame.contains("'self'"), "{csp}");
}

#[test]
fn spa_csp_for_non_loopback_host_allows_only_that_host() {
    let csp = spa_csp_for_host(Some("box.tail1.ts.net"));
    let frame = frame_src(&csp).expect("non-loopback host should emit frame-src");
    assert_eq!(
        frame,
        "frame-src http://box.tail1.ts.net:* https://box.tail1.ts.net:* blob: data: mailto: tel:"
    );
    assert!(!frame.contains("127.0.0.1"), "{csp}");
    assert!(!frame.contains("localhost"), "{csp}");
    assert!(!frame.contains("'self'"), "{csp}");
}

#[test]
fn spa_csp_without_host_omits_frame_src_and_self() {
    let csp = spa_csp_for_host(None);
    assert_eq!(csp, SPA_CSP);
    assert!(frame_src(&csp).is_none(), "{csp}");
    assert!(!csp.contains("frame-src"));
}

#[test]
fn spa_csp_frame_src_allows_inline_document_schemes() {
    let csp = spa_csp_for_host(Some("localhost"));
    let frame = frame_src(&csp).expect("frame-src");
    for scheme in ["blob:", "data:", "mailto:", "tel:"] {
        assert!(frame.split_whitespace().any(|s| s == scheme), "{csp}");
    }
    assert!(csp.starts_with(SPA_CSP), "other directives are unchanged");
}
