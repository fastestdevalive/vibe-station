//! Who may open and keep a port tunnel.

#[path = "common/forward.rs"]
mod forward;

use std::sync::Arc;

use forward::*;
use vst_types::domain::TokenScope;

#[tokio::test]
async fn only_a_bearer_token_opens_a_tunnel() {
    let d = daemon().await;
    let app = server(Health::NotFound).await;
    let token = d.sign_in(60_000);
    assert_eq!(d.allow(&token, app.port).await.0, 200);
    let probes = app.accepted();

    let port = format!("port={}", app.port);
    let cookie = format!("vst-session={token}");
    let bearer = format!("Bearer {token}");
    let in_address = format!("{port}&token={token}");
    let refused: [(&str, &[(&str, &str)]); 5] = [
        (&port, &[]),
        (&in_address, &[]),
        (&port, &[("cookie", &cookie)]),
        (&port, &[("cookie", &cookie), ("authorization", "Basic x")]),
        (&port, &[("authorization", "Bearer nonsense.00")]),
    ];
    for (query, headers) in refused {
        assert_eq!(d.upgrade(query, headers).await.err(), Some(401));
    }
    let hostile = [
        ("authorization", &*bearer),
        ("origin", "http://evil.example"),
    ];
    assert_eq!(d.upgrade(&port, &hostile).await.err(), Some(403));
    let off_network = [("authorization", &*bearer), LAN];
    d.network.set(false).await.unwrap();
    assert_eq!(d.upgrade(&port, &off_network).await.err(), Some(403));
    assert_eq!(app.accepted(), probes, "nothing reached the server");

    round_trip(&mut d.open(&token, app.port).await).await;
}

#[tokio::test]
async fn revoke_expiry_and_network_off_close_open_tunnels() {
    let d = daemon().await;
    let app = server(Health::NotFound).await;
    let desktop = d.token(TokenScope::Tauri);
    let (one, two) = (d.sign_in(60_000), d.sign_in(50_000));
    for token in [&one, &two, &desktop] {
        assert_eq!(d.allow(token, app.port).await.0, 200);
    }
    let mut first = d.open(&one, app.port).await;
    let mut second = d.open(&two, app.port).await;
    let path = format!("/auth/sessions/{}/revoke", token_id(&one));
    assert_eq!(d.post(&desktop, &path).await.0, 200);
    assert_eq!(close_code(&mut first).await, 4401);
    app.wait_open(1).await;
    round_trip(&mut second).await;

    // What the 30 s sweep does once the token has expired.
    d.state_hub.close_expired_auth(i64::MAX);
    assert_eq!(close_code(&mut second).await, 4401);
    app.wait_open(0).await;

    let mut third = d.open(&two, app.port).await;
    assert_eq!(d.post(&desktop, "/auth/revoke-browser").await.0, 200);
    assert_eq!(close_code(&mut third).await, 4401);
    app.wait_open(0).await;

    let mobile = d.token(TokenScope::Mobile);
    assert_eq!(d.allow(&mobile, app.port).await.0, 200);
    let bearer = format!("Bearer {mobile}");
    let port = format!("port={}", app.port);
    let mut remote = d
        .upgrade(&port, &[("authorization", &bearer), LAN])
        .await
        .unwrap();
    expect_open(&mut remote).await;
    let mut local = d.open(&desktop, app.port).await;
    d.network.set(false).await.unwrap();
    assert_eq!(close_code(&mut remote).await, 4403);
    app.wait_open(1).await;
    round_trip(&mut local).await;
}

#[tokio::test]
async fn a_revoke_all_between_the_check_and_the_registration_closes_the_tunnel() {
    // Too late for the handler's check, too early for the hub to know the socket.
    let d = daemon_with(|state, auth| {
        let auth = auth.clone();
        state.set_forward_upgrade_hook(Arc::new(move || {
            auth.set_browser_epoch(auth.browser_epoch() + 1);
        }));
    })
    .await;
    let app = server(Health::NotFound).await;
    let token = d.sign_in(60_000);
    d.auth.set_port_allowed(token_id(&token), app.port, true);

    assert_eq!(d.refusal(&token, app.port).await, 4401);
    assert_eq!(app.accepted(), 0);
}
