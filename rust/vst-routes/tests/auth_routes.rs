//! Tests for auth, mobile-auth, and tailscale routes and primitives (07b dispatch #2).
//!
//! Behavior contract tests:
//! - HMAC token mint and verify.
//! - Constant-time comparison rejects tampered tokens, wrong keys, malformed formats.
//! - Scope validation, exp/epoch checks, token revocation, epoch bump.
//! - AuthState singleton / session tracking, active session pruning.
//! - AuthRoutes: check, logout, sessions, revoke, revoke_browser.
//! - MobileAuth: rate limiting, one-time code mint/redeem, QR URLs, background code janitor.
//! - Tailscale: status, enable, disable, up, qr.
//!
//! All assertions MUST be assert!()-wrapped. No bare matches!().

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use vst_routes::auth::{
    mint_token, verify_token, AuthRoutes, AuthState, BrowserSession, COOKIE_NAME,
};
use vst_routes::client_info::ClientHints;
use vst_routes::mobile_auth::{
    check_mobile_auth_rate_limit, cloudflared_error_to_route_error, MobileAuthRouteError,
    MobileAuthRoutes, OneTimeCodeStore,
};
use vst_routes::tailscale::TailscaleRoutes;
use vst_types::domain::{TokenPayload, TokenScope, VerifyErrorReason, VerifyResult};

fn ua_hints(user_agent: &str) -> ClientHints<'_> {
    ClientHints {
        user_agent: Some(user_agent),
        ..ClientHints::default()
    }
}

#[test]
fn test_token_mint_and_verify_cli_tauri() {
    let auth_state = AuthState::new("secret-daemon-key-12345", 1);

    // CLI token
    let cli_token = mint_token(TokenScope::Cli, &auth_state, None);
    assert!(cli_token.contains('.'));
    let res = verify_token(&cli_token, &auth_state);
    assert!(matches!(res, VerifyResult::Ok { .. }));
    if let VerifyResult::Ok { payload } = res {
        assert_eq!(payload.scope, TokenScope::Cli);
        assert!(payload.exp.is_none());
        assert!(payload.epoch.is_none());
    }

    // Tauri token
    let tauri_token = mint_token(TokenScope::Tauri, &auth_state, None);
    let res = verify_token(&tauri_token, &auth_state);
    assert!(matches!(res, VerifyResult::Ok { .. }));
    if let VerifyResult::Ok { payload } = res {
        assert_eq!(payload.scope, TokenScope::Tauri);
        assert!(payload.exp.is_none());
        assert!(payload.epoch.is_none());
    }
}

#[test]
fn test_token_mint_and_verify_browser() {
    let auth_state = AuthState::new("secret-daemon-key-12345", 5);

    let browser_token = mint_token(TokenScope::Browser, &auth_state, None);
    let res = verify_token(&browser_token, &auth_state);
    assert!(matches!(res, VerifyResult::Ok { .. }));
    if let VerifyResult::Ok { payload } = res {
        assert_eq!(payload.scope, TokenScope::Browser);
        assert!(payload.exp.is_some());
        assert_eq!(payload.epoch, Some(5));
    }
}

#[test]
fn test_token_constant_time_rejects_tampered_signature() {
    let auth_state = AuthState::new("secret-key", 1);
    let token = mint_token(TokenScope::Cli, &auth_state, None);

    let parts: Vec<&str> = token.split('.').collect();
    assert_eq!(parts.len(), 2);
    let payload_b64 = parts[0];
    let sig = parts[1];

    // Tamper with last character of hex signature
    let mut tampered_sig = sig.to_string();
    let last_char = tampered_sig.pop().unwrap();
    let replacement = if last_char == 'a' { 'b' } else { 'a' };
    tampered_sig.push(replacement);

    let tampered_token = format!("{payload_b64}.{tampered_sig}");
    let res = verify_token(&tampered_token, &auth_state);
    assert!(matches!(
        res,
        VerifyResult::Err {
            reason: VerifyErrorReason::InvalidSignature
        }
    ));

    // Tamper with signature length (shorter / odd length)
    let short_token = format!("{payload_b64}.{}", &sig[..sig.len() - 2]);
    let res_short = verify_token(&short_token, &auth_state);
    assert!(matches!(
        res_short,
        VerifyResult::Err {
            reason: VerifyErrorReason::InvalidSignature
        }
    ));

    // Non-hex signature
    let non_hex = format!("{payload_b64}.{}", "z".repeat(64));
    let res_non_hex = verify_token(&non_hex, &auth_state);
    assert!(matches!(
        res_non_hex,
        VerifyResult::Err {
            reason: VerifyErrorReason::InvalidSignature
        }
    ));

    // Wrong daemon key
    let wrong_state = AuthState::new("different-key", 1);
    let res_wrong_key = verify_token(&token, &wrong_state);
    assert!(matches!(
        res_wrong_key,
        VerifyResult::Err {
            reason: VerifyErrorReason::InvalidSignature
        }
    ));
}

#[test]
fn test_token_malformed_and_revocation() {
    let auth_state = AuthState::new("test-key", 1);

    // No dot
    let res = verify_token("nodothere", &auth_state);
    assert!(matches!(
        res,
        VerifyResult::Err {
            reason: VerifyErrorReason::Malformed
        }
    ));

    // Invalid base64 payload
    let res2 = verify_token(
        "!not-base64!.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        &auth_state,
    );
    assert!(matches!(
        res2,
        VerifyResult::Err {
            reason: VerifyErrorReason::InvalidSignature
        }
    ));

    // Valid token then revoke it
    let token = mint_token(TokenScope::Browser, &auth_state, None);
    let payload_b64 = token.split('.').next().unwrap();

    auth_state.revoke_token_id(payload_b64);
    let res_revoked = verify_token(&token, &auth_state);
    assert!(matches!(
        res_revoked,
        VerifyResult::Err {
            reason: VerifyErrorReason::Revoked
        }
    ));
}

#[test]
fn test_token_epoch_mismatch_and_expiry() {
    let auth_state = AuthState::new("test-key", 1);

    // Custom past expiry
    let past_exp = 1000;
    let expired_token = mint_token(TokenScope::Browser, &auth_state, Some(past_exp));
    let res_exp = verify_token(&expired_token, &auth_state);
    assert!(matches!(
        res_exp,
        VerifyResult::Err {
            reason: VerifyErrorReason::Expired
        }
    ));

    // Epoch mismatch after bump
    let valid_token = mint_token(TokenScope::Browser, &auth_state, None);
    auth_state.set_browser_epoch(2);
    let res_epoch = verify_token(&valid_token, &auth_state);
    assert!(matches!(
        res_epoch,
        VerifyResult::Err {
            reason: VerifyErrorReason::EpochMismatch
        }
    ));
}

#[test]
fn test_auth_state_active_browser_sessions() {
    let auth_state = AuthState::new("test-key", 1);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    let s1 = BrowserSession {
        token_id: "tok-1".to_string(),
        scope: "browser".to_string(),
        issued_at: now,
        expires_at: Some(now + 60_000),
        epoch: 1,
        device_name: Some("iPhone".to_string()),
        client: None,
        label: None,
        client_explicit: false,
        allowed_ports: Default::default(),
        token_hash: None,
    };
    let s_expired = BrowserSession {
        token_id: "tok-expired".to_string(),
        scope: "browser".to_string(),
        issued_at: now - 100_000,
        expires_at: Some(now - 1000),
        epoch: 1,
        device_name: Some("Mac".to_string()),
        client: None,
        label: None,
        client_explicit: false,
        allowed_ports: Default::default(),
        token_hash: None,
    };
    let s_wrong_epoch = BrowserSession {
        token_id: "tok-wrong-epoch".to_string(),
        scope: "browser".to_string(),
        issued_at: now,
        expires_at: Some(now + 60_000),
        epoch: 0,
        device_name: None,
        client: None,
        label: None,
        client_explicit: false,
        allowed_ports: Default::default(),
        token_hash: None,
    };

    auth_state.record_browser_session(s1);
    auth_state.record_browser_session(s_expired);
    auth_state.record_browser_session(s_wrong_epoch);

    let active = auth_state.get_active_browser_sessions();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].token_id, "tok-1");
    assert_eq!(active[0].device_name.as_deref(), Some("iPhone"));
}

#[tokio::test]
async fn test_auth_routes_endpoints() {
    let auth_state = AuthState::new("test-daemon-key", 1);
    let epoch_tracker = Arc::new(AtomicI64::new(1));
    let epoch_clone = epoch_tracker.clone();

    let persist_epoch = Arc::new(move |new_epoch: i64| {
        let ep = epoch_clone.clone();
        Box::pin(async move {
            ep.store(new_epoch, Ordering::SeqCst);
            Ok(())
        }) as vst_routes::auth::PersistEpochFuture
    });

    let routes = AuthRoutes::new(auth_state.clone(), persist_epoch);

    // Logout
    let (status, cookie, body) = routes.logout(None).await;
    assert_eq!(status, 200);
    assert!(cookie.contains("Max-Age=0"));
    assert!(body.ok);

    // Check
    let res_check = routes.check(None).await;
    assert!(res_check.ok);

    // Sessions (desktop view)
    let sessions_res = routes.sessions(None, None).await;
    assert!(sessions_res.is_desktop);
    assert_eq!(sessions_res.current_scope, "tauri");
    assert!(sessions_res.current_token_id.is_none());

    // Revoke by token id (desktop caller)
    let revoke_res = routes.revoke_session("tok-missing", None).await;
    assert!(revoke_res.is_err()); // Not found

    // Revoking a paired device with no live socket succeeds.
    auth_state.record_browser_session(vst_routes::auth::BrowserSession {
        token_id: "tok-offline".into(),
        scope: "browser".into(),
        issued_at: 1,
        expires_at: None,
        epoch: 1,
        device_name: None,
        client: None,
        label: None,
        client_explicit: false,
        allowed_ports: Default::default(),
        token_hash: None,
    });
    assert!(routes.revoke_session("tok-offline", None).await.is_ok());

    // Revoke by non-desktop caller should be forbidden (403)
    let non_desktop_payload = TokenPayload {
        iat: 0,
        scope: TokenScope::Browser,
        exp: None,
        epoch: None,
    };
    let revoke_forbidden = routes
        .revoke_session("tok-1", Some(&non_desktop_payload))
        .await;
    assert!(matches!(
        revoke_forbidden,
        Err(vst_routes::auth::AuthRouteError::DesktopOnly)
    ));

    // Revoke browser (desktop caller)
    let res_bump = routes.revoke_browser(None).await.unwrap();
    assert_eq!(res_bump.browser_epoch, 2);
    assert_eq!(epoch_tracker.load(Ordering::SeqCst), 2);
    assert_eq!(auth_state.browser_epoch(), 2);

    // Sessions with live WS hub containing Tauri and Browser connections
    let hub = Arc::new(vst_ws::broadcaster::WsHub::new());
    let tauri_conn =
        vst_ws::connection::WsConnection::new(vst_ws::connection::WsSinkHandle::mock(0));
    tauri_conn.set_token_id(Some("tauri-token-123".into()));
    tauri_conn.set_scope(Some(TokenScope::Tauri));
    hub.register_connection(&tauri_conn);

    let browser_conn =
        vst_ws::connection::WsConnection::new(vst_ws::connection::WsSinkHandle::mock(0));
    browser_conn.set_token_id(Some("browser-token-456".into()));
    browser_conn.set_scope(Some(TokenScope::Browser));
    hub.register_connection(&browser_conn);

    let routes_with_hub = routes.with_ws_hub(hub);
    let sessions_hub_res = routes_with_hub
        .sessions(None, Some("tauri-token-123".into()))
        .await;
    assert!(sessions_hub_res.is_desktop);
    assert_eq!(sessions_hub_res.current_token_id, None);
    // Only the browser connection is in the remote sessions list, NOT the tauri connection
    assert_eq!(sessions_hub_res.sessions.len(), 1);
    assert_eq!(sessions_hub_res.sessions[0].token_id, "browser-token-456");
    assert_eq!(sessions_hub_res.sessions[0].scope, "browser");
}

#[tokio::test]
async fn test_mobile_auth_rate_limiting_and_codes() {
    let store = OneTimeCodeStore::new();

    // Mint one time code
    let (code, expires_at) = store.mint_one_time_code("tunnel");
    assert_eq!(code.len(), 64);
    assert!(expires_at > 0);

    // Rate limiter
    let ip = "192.0.2.1";
    for _ in 0..20 {
        assert!(check_mobile_auth_rate_limit(ip));
    }
    // 21st attempt in the same window fails
    assert!(!check_mobile_auth_rate_limit(ip));
}

#[tokio::test]
async fn test_mobile_auth_routes_redeem_flow() {
    let auth_state = AuthState::new("test-key", 1);
    let code_store = OneTimeCodeStore::new();
    let routes = MobileAuthRoutes::new(Some(auth_state.clone()), code_store.clone(), 7421, false);

    // Mint a code for tunnel
    let (code, _) = code_store.mint_one_time_code("tunnel");

    // Redeem with wrong origin (local path on tunnel code) -> 410 HTML
    let res_wrong_origin = routes
        .mobile_auth(
            Some(code.clone()),
            Some("198.51.100.1"),
            None,
            false,
            ClientHints::default(),
        )
        .await;
    assert_eq!(res_wrong_origin.status, 410);
    assert!(res_wrong_origin.html.contains("QR code expired"));

    // Redeem with correct origin via tunnel
    let res_ok = routes
        .mobile_auth(
            Some(code.clone()),
            Some("198.51.100.2"),
            None,
            true,
            ua_hints("Mozilla/5.0 (iPhone)"),
        )
        .await;
    assert_eq!(res_ok.status, 200);
    assert!(res_ok.html.contains("Device connected"));
    assert!(res_ok.set_cookie.is_some());
    let cookie = res_ok.set_cookie.unwrap();
    assert!(cookie.contains(COOKIE_NAME));
    assert!(cookie.contains("Secure"));

    // Replay same code -> 410 expired
    let res_replay = routes
        .mobile_auth(
            Some(code),
            Some("198.51.100.2"),
            None,
            true,
            ua_hints("Mozilla/5.0 (iPhone)"),
        )
        .await;
    assert_eq!(res_replay.status, 410);
}

#[tokio::test]
async fn test_continue_redeem_local_cli_origin_does_not_cross_redeem_with_local_or_tunnel() {
    let auth_state = AuthState::new("test-key", 1);
    let code_store = OneTimeCodeStore::new();
    let routes = MobileAuthRoutes::new(Some(auth_state), code_store.clone(), 7421, false);

    // A "local" (QR) code must NOT redeem through the continue flow.
    let (local_code, _) = code_store.mint_one_time_code("local");
    let res = routes
        .continue_redeem(
            Some(local_code),
            Some("203.0.113.10"),
            ClientHints::default(),
        )
        .await;
    assert_eq!(
        res.status, 410,
        "a 'local' origin code must not redeem via /continue"
    );

    // A "tunnel" code must NOT redeem through the continue flow either.
    let (tunnel_code, _) = code_store.mint_one_time_code("tunnel");
    let res = routes
        .continue_redeem(
            Some(tunnel_code),
            Some("203.0.113.11"),
            ClientHints::default(),
        )
        .await;
    assert_eq!(
        res.status, 410,
        "a 'tunnel' origin code must not redeem via /continue"
    );
}

#[tokio::test]
async fn test_continue_redeem_success_is_redirect_with_non_secure_cookie() {
    let auth_state = AuthState::new("test-key", 1);
    let code_store = OneTimeCodeStore::new();
    let routes = MobileAuthRoutes::new(Some(auth_state), code_store.clone(), 7421, false);

    let (code, _) = routes
        .mint_continue_code(false)
        .expect("mint should succeed for a local caller");
    let res = routes
        .continue_redeem(Some(code), Some("203.0.113.20"), ua_hints("curl/8.0"))
        .await;

    assert_eq!(res.status, 302);
    assert_eq!(res.redirect_to.as_deref(), Some("/"));
    let cookie = res.set_cookie.expect("expected a Set-Cookie header");
    assert!(cookie.contains(COOKIE_NAME));
    assert!(cookie.contains("HttpOnly"));
    assert!(cookie.contains("SameSite=Strict"));
    assert!(
        !cookie.contains("Secure"),
        "continue-flow cookie must never be Secure — it's never reached over a tunnel: {cookie}"
    );
}

#[tokio::test]
async fn test_continue_redeem_replay_is_rejected() {
    let auth_state = AuthState::new("test-key", 1);
    let code_store = OneTimeCodeStore::new();
    let routes = MobileAuthRoutes::new(Some(auth_state), code_store.clone(), 7421, false);

    let (code, _) = routes
        .mint_continue_code(false)
        .expect("mint should succeed for a local caller");
    let first = routes
        .continue_redeem(
            Some(code.clone()),
            Some("203.0.113.30"),
            ClientHints::default(),
        )
        .await;
    assert_eq!(first.status, 302);

    let second = routes
        .continue_redeem(Some(code), Some("203.0.113.30"), ClientHints::default())
        .await;
    assert_eq!(second.status, 410);
}

/// Found in review: `redeem_common` used to call `get_code` (read lock) then
/// separately `mark_consumed` (its own write lock) — two concurrent redeems
/// of the SAME code could both observe `consumed == false` before either
/// write landed, minting two Browser sessions off one one-time code. Fire two
/// real concurrent redeems and assert exactly one wins.
#[tokio::test]
async fn test_continue_redeem_concurrent_requests_only_one_wins() {
    let auth_state = AuthState::new("test-key", 1);
    let code_store = OneTimeCodeStore::new();
    let routes = MobileAuthRoutes::new(Some(auth_state), code_store.clone(), 7421, false);

    let (code, _) = routes
        .mint_continue_code(false)
        .expect("mint should succeed for a local caller");

    let (r1, r2) = tokio::join!(
        routes.continue_redeem(
            Some(code.clone()),
            Some("203.0.113.60"),
            ClientHints::default()
        ),
        routes.continue_redeem(Some(code), Some("203.0.113.61"), ClientHints::default()),
    );

    let statuses = [r1.status, r2.status];
    let successes = statuses.iter().filter(|&&s| s == 302).count();
    let rejections = statuses.iter().filter(|&&s| s == 410).count();
    assert_eq!(
        successes, 1,
        "exactly one concurrent redeem of the same code must succeed, got statuses {statuses:?}"
    );
    assert_eq!(
        rejections, 1,
        "the losing concurrent redeem must be rejected as already-consumed, got statuses {statuses:?}"
    );
}

#[tokio::test]
async fn test_continue_redeem_no_auth_mode_redirects_without_cookie() {
    let code_store = OneTimeCodeStore::new();
    // No AuthState at all -- simulates VST_NO_AUTH=1.
    let routes = MobileAuthRoutes::new(None, code_store.clone(), 7421, false);

    let (code, _) = routes
        .mint_continue_code(false)
        .expect("mint should succeed for a local caller");
    let res = routes
        .continue_redeem(Some(code), Some("203.0.113.40"), ClientHints::default())
        .await;

    assert_eq!(res.status, 302, "no-auth mode must still redirect, not 503");
    assert_eq!(res.redirect_to.as_deref(), Some("/"));
    assert!(res.set_cookie.is_none());
}

#[tokio::test]
async fn test_mint_continue_code_blocked_over_tunnel() {
    let auth_state = AuthState::new("test-key", 1);
    let code_store = OneTimeCodeStore::new();
    let routes = MobileAuthRoutes::new(Some(auth_state), code_store, 7421, false);

    let err = routes
        .mint_continue_code(true)
        .expect_err("minting over a tunnel must be blocked");
    assert_eq!(
        err,
        vst_routes::mobile_auth::MobileAuthRouteError::TunnelOnlyBlocked
    );
}

#[tokio::test]
async fn test_continue_redeem_missing_code_is_400() {
    let auth_state = AuthState::new("test-key", 1);
    let code_store = OneTimeCodeStore::new();
    let routes = MobileAuthRoutes::new(Some(auth_state), code_store, 7421, false);

    let res = routes
        .continue_redeem(None, Some("203.0.113.50"), ClientHints::default())
        .await;
    assert_eq!(res.status, 400);
}

#[tokio::test]
async fn test_tailscale_routes() {
    let code_store = OneTimeCodeStore::new();
    let routes = TailscaleRoutes::new(code_store, 7421);

    // GET /tailscale/status
    let status = routes.status().await;
    // On dev/test sandbox, tailscale status returns a valid enum
    assert!(matches!(
        status,
        vst_types::rest::tailscale::TailscaleStatus::NotInstalled { .. }
            | vst_types::rest::tailscale::TailscaleStatus::NotConnected { .. }
            | vst_types::rest::tailscale::TailscaleStatus::Starting
            | vst_types::rest::tailscale::TailscaleStatus::NeedsOperator { .. }
            | vst_types::rest::tailscale::TailscaleStatus::CertsNotEnabled { .. }
            | vst_types::rest::tailscale::TailscaleStatus::ConnectedNoServe { .. }
            | vst_types::rest::tailscale::TailscaleStatus::ServeActive { .. }
            | vst_types::rest::tailscale::TailscaleStatus::PortMismatch { .. }
            | vst_types::rest::tailscale::TailscaleStatus::Error { .. }
    ));

    // Non-desktop up -> 403
    let non_desktop = TokenPayload {
        iat: 0,
        scope: TokenScope::Browser,
        exp: None,
        epoch: None,
    };
    let up_err = routes.up(Some(&non_desktop)).await;
    assert!(matches!(
        up_err,
        Err(vst_routes::tailscale::TailscaleRouteError::DesktopOnly)
    ));
}

#[tokio::test]
async fn local_qr_refused_while_network_access_is_off() {
    let auth_state = AuthState::new("super-secret-token", 0);
    let code_store = OneTimeCodeStore::new();
    let routes =
        MobileAuthRoutes::new(Some(auth_state), code_store, 7421, false).with_network_access(false);

    let err = routes.local_qr(false).await.unwrap_err();
    assert_eq!(
        err,
        vst_routes::mobile_auth::MobileAuthRouteError::NetworkAccessDisabled
    );
}

// ── remote:connected on QR redemption (lets the Settings QR popup close) ──

fn sent_remote_connected(
    sent: &Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
) -> Vec<serde_json::Value> {
    sent.lock()
        .unwrap()
        .iter()
        .filter(|m| m["type"] == "remote:connected")
        .cloned()
        .collect()
}

#[tokio::test]
async fn mobile_auth_redeem_broadcasts_remote_connected_once_per_new_device() {
    use std::sync::atomic::AtomicUsize;
    use vst_ws::broadcaster::WsHub;
    use vst_ws::connection::{WsConnection, WsSinkHandle};

    let sent = Arc::new(std::sync::Mutex::new(Vec::new()));
    let hub = Arc::new(WsHub::new());
    hub.register_connection(&WsConnection::new(WsSinkHandle::from_parts(
        sent.clone(),
        Arc::new(AtomicUsize::new(0)),
        Arc::new(std::sync::Mutex::new(None)),
    )));

    let code_store = OneTimeCodeStore::new();
    let routes = MobileAuthRoutes::new(
        Some(AuthState::new("secret-daemon-key-12345", 0)),
        code_store.clone(),
        7421,
        false,
    )
    .with_ws_hub(hub);

    let ua = ua_hints("Mozilla/5.0 (Linux; Android 13; Pixel 7)");

    // A rejected code announces nothing.
    let bad = routes
        .mobile_auth(Some("nope".into()), Some("10.0.0.1"), None, false, ua)
        .await;
    assert_eq!(bad.status, 410);
    assert!(sent_remote_connected(&sent).is_empty());

    // A valid QR redemption announces the new device exactly once.
    let (code, _) = code_store.mint_one_time_code("local");
    let ok = routes
        .mobile_auth(Some(code.clone()), Some("10.0.0.1"), None, false, ua)
        .await;
    assert_eq!(ok.status, 200);
    let events = sent_remote_connected(&sent);
    assert_eq!(
        events.len(),
        1,
        "one remote:connected for the redeemed code"
    );
    assert_eq!(events[0]["session"]["scope"], "browser");
    assert_eq!(events[0]["session"]["deviceName"], "Android");
    assert_eq!(events[0]["session"]["client"]["model"], "Pixel 7");
    assert_eq!(events[0]["session"]["connections"], 0);
    assert!(events[0]["session"]["tokenId"]
        .as_str()
        .is_some_and(|t| !t.is_empty()));

    // Replaying the burned code is a 410 and announces nothing more.
    let replay = routes
        .mobile_auth(Some(code), Some("10.0.0.1"), None, false, ua)
        .await;
    assert_eq!(replay.status, 410);
    assert_eq!(sent_remote_connected(&sent).len(), 1);

    // `/continue` (CLI-opened browser) is not a QR scan: no event.
    let (cli_code, _) = routes.mint_continue_code(false).unwrap();
    let cont = routes
        .continue_redeem(Some(cli_code), Some("127.0.0.1"), ua)
        .await;
    assert_eq!(cont.status, 302);
    assert_eq!(sent_remote_connected(&sent).len(), 1);
}

#[test]
fn tailscale_qr_expires_at_serializes_as_a_number() {
    let qr = vst_types::rest::tailscale::TailscaleQr {
        qr_url: "https://m.ts.net/mobile-auth?code=x".into(),
        expires_at: 1_791_000_000_000,
    };
    let v = serde_json::to_value(&qr).unwrap();
    assert!(
        v["expiresAt"].is_number(),
        "client types.ts declares number: {v}"
    );
}

// ── cloudflared binary discovery on the tunnel status/enable path (phase 1) ──

/// `VST_CLOUDFLARED_BIN` is process-global; `locate::resolve` reads it.
/// Async-aware: the route tests await the locator while holding it.
static CF_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(unix)]
fn fake_cloudflared(dir: &std::path::Path, body: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join("cloudflared");
    std::fs::write(&p, body).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    p
}

#[tokio::test]
async fn tunnel_status_without_binary_flag_omits_the_new_fields() {
    let dir = tempfile::tempdir().unwrap();
    let store = vst_store::StoreHandle::open(&dir.path().join("t.db")).unwrap();
    let routes = MobileAuthRoutes::new(None, OneTimeCodeStore::new(), 7421, true).with_store(store);

    let status = routes.tunnel_status(false).await.unwrap();
    assert!(status.binary.is_none());
    assert!(status.host_os.is_none());
    assert!(status.install_hint.is_none());
    // Byte-compatible with the Node fixture (parity_harness.rs).
    assert_eq!(
        serde_json::to_value(&status).unwrap(),
        serde_json::json!({ "enabled": false, "tunnelUrl": null, "startedAt": null })
    );
}

#[cfg(unix)]
#[tokio::test]
async fn tunnel_status_with_binary_flag_reports_installed_and_host_os() {
    let _guard = CF_ENV_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let bin = fake_cloudflared(
        dir.path(),
        "#!/bin/sh\necho 'cloudflared version 2025.1.0 (built x)'\n",
    );
    std::env::set_var("VST_CLOUDFLARED_BIN", &bin);

    let store = vst_store::StoreHandle::open(&dir.path().join("t.db")).unwrap();
    let routes = MobileAuthRoutes::new(None, OneTimeCodeStore::new(), 7421, true).with_store(store);
    let status = routes.tunnel_status(true).await.unwrap();
    std::env::remove_var("VST_CLOUDFLARED_BIN");

    assert_eq!(
        status.binary,
        Some(vst_types::rest::mobile_auth::CloudflaredBinary::Installed {
            path: bin.to_string_lossy().into_owned(),
            version: "2025.1.0".to_string(),
        })
    );
    assert_eq!(status.host_os.as_deref(), Some(std::env::consts::OS));
    assert!(
        status.install_hint.is_none(),
        "an installed binary needs no install hint"
    );
}

/// A missing/unusable binary (deterministic via an override pointing at a path
/// that does not exist) fills the hint even on the `store: None` early return.
#[tokio::test]
async fn tunnel_status_reports_unusable_with_an_install_hint() {
    let _guard = CF_ENV_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("no-cloudflared-here");
    std::env::set_var("VST_CLOUDFLARED_BIN", &missing);

    let routes = MobileAuthRoutes::new(None, OneTimeCodeStore::new(), 7421, true);
    let status = routes.tunnel_status(true).await.unwrap();
    std::env::remove_var("VST_CLOUDFLARED_BIN");

    assert!(
        matches!(
            status.binary,
            Some(vst_types::rest::mobile_auth::CloudflaredBinary::Unusable { .. })
        ),
        "expected Unusable, got {:?}",
        status.binary
    );
    let hint = status
        .install_hint
        .expect("install hint for a missing binary");
    assert!(
        !hint.commands.is_empty(),
        "the hint must carry per-OS install commands"
    );
}

#[test]
fn cloudflared_errors_map_to_typed_route_errors() {
    use vst_lifecycle::cloudflared::CloudflaredError;

    assert_eq!(
        cloudflared_error_to_route_error(CloudflaredError::NotInstalled),
        MobileAuthRouteError::CloudflaredNotInstalled
    );
    assert_eq!(
        cloudflared_error_to_route_error(CloudflaredError::Unusable {
            path: "/opt/homebrew/bin/cloudflared".to_string(),
            error: "Exec format error".to_string(),
        }),
        MobileAuthRouteError::CloudflaredUnusable {
            path: "/opt/homebrew/bin/cloudflared".to_string(),
            error: "Exec format error".to_string(),
        }
    );
    assert!(
        matches!(
            cloudflared_error_to_route_error(CloudflaredError::Timeout),
            MobileAuthRouteError::Internal(_)
        ),
        "unrelated tunnel errors stay internal"
    );
    assert_eq!(
        MobileAuthRouteError::CloudflaredNotInstalled.error_code(),
        "conflict"
    );
    assert_eq!(
        MobileAuthRouteError::CloudflaredUnusable {
            path: "/x".to_string(),
            error: "boom".to_string(),
        }
        .error_code(),
        "conflict"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn enable_tunnel_maps_an_unusable_binary_and_leaves_the_store_untouched() {
    let _guard = CF_ENV_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("no-cloudflared-here");
    std::env::set_var("VST_CLOUDFLARED_BIN", &missing);

    let store = vst_store::StoreHandle::open(&dir.path().join("t.db")).unwrap();
    let routes = MobileAuthRoutes::new(
        Some(AuthState::new("secret-daemon-key-12345", 0)),
        OneTimeCodeStore::new(),
        7421,
        false,
    )
    .with_store(store.clone());
    let err = routes.enable_tunnel(false).await.unwrap_err();
    std::env::remove_var("VST_CLOUDFLARED_BIN");

    assert!(
        matches!(err, MobileAuthRouteError::CloudflaredUnusable { .. }),
        "expected CloudflaredUnusable, got {err:?}"
    );
    assert_eq!(
        store.get_tunnel_state().await,
        vst_store::TunnelStateRow::empty(),
        "a rejected enable must not persist anything"
    );
}

// ── attacker-controlled `code` must never panic the log path ───────────────

#[test]
fn code_prefix_is_char_safe_and_masks_non_alphanumerics() {
    use vst_routes::mobile_auth::code_prefix;
    // Byte 8 of "aééééé" falls inside a multibyte char: byte-slicing would panic.
    assert_eq!(code_prefix("a\u{e9}\u{e9}\u{e9}\u{e9}\u{e9}"), "a?????");
    assert_eq!(code_prefix("abc"), "abc");
    assert_eq!(code_prefix("0123456789abcdef"), "01234567");
    // Newlines / control chars can't forge log lines.
    assert_eq!(code_prefix("ab\ncd\r\x1b[0m"), "ab?cd???");
    assert_eq!(code_prefix(""), "");
}

#[tokio::test]
async fn hostile_codes_get_410_without_panicking_on_both_redeem_routes() {
    // tracing only evaluates log arguments when a subscriber is enabled for the
    // level; install one (output discarded) so the log path is actually exercised.
    let _ = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_writer(std::io::sink)
        .try_init();
    let routes = MobileAuthRoutes::new(
        Some(AuthState::new("secret-daemon-key-12345", 0)),
        OneTimeCodeStore::new(),
        7421,
        false,
    );
    let ua = ua_hints("Mozilla/5.0 (Linux; Android 13; Pixel 7)");
    for hostile in [
        "a\u{e9}\u{e9}\u{e9}\u{e9}\u{e9}",
        "ab\ncd",
        "\u{1f600}\u{1f600}\u{1f600}",
    ] {
        let res = routes
            .mobile_auth(Some(hostile.to_string()), Some("10.9.9.9"), None, false, ua)
            .await;
        assert_eq!(res.status, 410, "mobile-auth with {hostile:?}");
        let res = routes
            .continue_redeem(Some(hostile.to_string()), Some("10.9.9.9"), ua)
            .await;
        assert_eq!(res.status, 410, "continue with {hostile:?}");
    }
}
