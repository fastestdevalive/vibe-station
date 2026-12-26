//! Saved logins (`auth-sessions.json`) across a cold restart: a new signing key
//! and an `AuthState` rebuilt from disk.

use std::path::Path;
use std::sync::Arc;

use vst_routes::auth::{verify_token, AuthRoutes, AuthState, PersistEpochFuture, COOKIE_NAME};
use vst_routes::client_info::ClientHints;
use vst_routes::mobile_auth::{MobileAuthRoutes, OneTimeCodeStore};
use vst_types::domain::VerifyResult;

/// A daemon boot: its own key, plus whatever was saved.
fn boot(home: &Path, key: &str, epoch: i64) -> AuthState {
    AuthState::new(key, epoch).load_saved_sessions(home)
}

/// Pairs a phone on the local QR path; `ts.net` makes it a saved login.
async fn pair(auth: &AuthState, peer: &str, host: &str) -> String {
    let codes = OneTimeCodeStore::new();
    let routes = MobileAuthRoutes::new(Some(auth.clone()), codes.clone(), 7421, false);
    let (code, _) = codes.mint_one_time_code("local");
    let hints = ClientHints {
        user_agent: Some("Mozilla/5.0 (Linux; Android 13; Pixel 7)"),
        ..ClientHints::default()
    };
    let cookie = routes
        .mobile_auth(Some(code), Some(peer), Some(host), false, hints)
        .await
        .set_cookie
        .expect("cookie");
    let value = cookie.strip_prefix(&format!("{COOKIE_NAME}=")).unwrap();
    value.split(';').next().unwrap().to_string()
}

fn accepted(token: &str, auth: &AuthState) -> bool {
    matches!(verify_token(token, auth), VerifyResult::Ok { .. })
}

fn routes(auth: &AuthState) -> AuthRoutes {
    let persist = Arc::new(|_| Box::pin(async { Ok(()) }) as PersistEpochFuture);
    AuthRoutes::new(auth.clone(), persist)
}

fn id(token: &str) -> &str {
    token.rsplit_once('.').unwrap().0
}

#[tokio::test]
async fn only_a_saved_login_survives_and_keeps_its_name() {
    let home = tempfile::tempdir().unwrap();
    let first = boot(home.path(), "key-1", 0);
    let memory = pair(&first, "192.168.1.5", "192.168.1.2:7421").await;
    assert!(!home.path().join("auth-sessions.json").exists());

    let saved = pair(&first, "127.0.0.1", "box.tail1.ts.net").await;
    first.set_label(id(&saved), Some("my phone".into()));
    let before = first.session_identity(id(&saved)).unwrap();

    first.set_port_allowed(id(&saved), 5173, true);
    // Both are written in the background; write now rather than wait for that.
    first.save().await.unwrap();

    let second = boot(home.path(), "key-2", 0);
    assert!(accepted(&saved, &second));
    assert!(!accepted(&memory, &second));
    assert_eq!(second.session_identity(id(&saved)), Some(before));
    assert_eq!(second.allowed_ports(id(&saved)), vec![5173]);
    // The recorded hash covers the whole token.
    assert!(!accepted(&format!("{saved}0"), &second));
}

#[tokio::test]
async fn revoked_logged_out_and_expired_logins_stay_out() {
    let home = tempfile::tempdir().unwrap();
    let first = boot(home.path(), "key-1", 0);
    let revoked = pair(&first, "127.0.0.1", "a.tail1.ts.net").await;
    let logged_out = pair(&first, "100.101.1.1", "100.101.1.2").await;
    let kept = pair(&first, "127.0.0.1", "b.tail1.ts.net").await;
    routes(&first)
        .revoke_session(id(&revoked), None)
        .await
        .unwrap();
    routes(&first).logout(Some(&logged_out)).await;

    let second = boot(home.path(), "key-2", 0);
    assert!(!accepted(&revoked, &second));
    assert!(!accepted(&logged_out, &second));
    assert!(accepted(&kept, &second));

    routes(&second).revoke_browser(None).await.unwrap();
    // Even if the epoch in config.json had not been written.
    assert!(!accepted(&kept, &boot(home.path(), "key-3", 0)));

    // An expired row is dropped on load.
    let third = boot(home.path(), "key-3", 0);
    let token = pair(&third, "127.0.0.1", "c.tail1.ts.net").await;
    let path = home.path().join("auth-sessions.json");
    let mut rows: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    rows[0]["expires_at"] = 1.into();
    std::fs::write(&path, rows.to_string()).unwrap();
    let fourth = boot(home.path(), "key-4", 0);
    assert!(fourth.get_active_browser_sessions().is_empty());
    assert!(!accepted(&token, &fourth));
}

#[tokio::test]
async fn a_handoff_overwrites_a_stale_file() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("auth-sessions.json");
    let first = boot(home.path(), "key-1", 0);
    let revoked = pair(&first, "127.0.0.1", "a.tail1.ts.net").await;
    let kept = pair(&first, "127.0.0.1", "b.tail1.ts.net").await;
    let stale = std::fs::read(&path).unwrap();
    routes(&first)
        .revoke_session(id(&revoked), None)
        .await
        .unwrap();
    let handoff = first.export_handoff();
    std::fs::write(&path, stale).unwrap();

    AuthState::from_handoff(handoff)
        .keep_saved_sessions(home.path())
        .await;

    let cold = boot(home.path(), "key-2", 0);
    assert!(!accepted(&revoked, &cold));
    assert!(accepted(&kept, &cold));
}
