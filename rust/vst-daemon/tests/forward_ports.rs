//! Which ports a tunnel may reach.

#[path = "common/forward.rs"]
mod forward;

use std::time::Duration;

use forward::*;
use futures::SinkExt;
use tokio_tungstenite::tungstenite::Message;
use vst_browser::PageGrant;
use vst_store::tunnel::TunnelStateRow;
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::domain::TokenScope;

fn scope() -> ScopeKey {
    ScopeKey {
        scope_kind: ScopeKind::Worktree,
        scope_id: "w1".into(),
    }
}

#[tokio::test]
async fn vibe_stations_own_ports_and_other_daemons_are_refused() {
    let d = daemon().await;
    let token = d.token(TokenScope::Tauri);

    // By number: the daemon and a browser listener.
    let app = server(Health::NotFound).await;
    let url = format!("http://127.0.0.1:{}/", app.port);
    let listener = d.registry.create_dev_target(scope(), &url, None).await;
    let listener = listener.unwrap().port;
    for port in [d.port, listener] {
        let (status, body) = d.allow(&token, port).await;
        assert_eq!(status, 409, "{body}");
        assert!(body.contains(r#""code":"port_refused""#), "{body}");
        assert_eq!(d.refusal(&token, port).await, 4461);
    }

    // By answer: a real second daemon when allowed, and one that appears later.
    let other = daemon().await;
    assert_eq!(d.allow(&token, other.port).await.0, 409);
    let late = {
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        free.local_addr().unwrap().port()
    };
    assert_eq!(d.allow(&token, late).await.0, 200);
    let _daemon = server_on(&format!("127.0.0.1:{late}"), Health::Daemon)
        .await
        .unwrap();
    assert_eq!(d.refusal(&token, late).await, 4461);

    // A daemon on `::1` does not spoil the server on `127.0.0.1` beside it.
    let pair = async {
        for _ in 0..20 {
            let v4 = server(Health::NotFound).await;
            let v6 = format!("[::1]:{}", v4.port);
            if let Ok(v6) = server_on(&v6, Health::Daemon).await {
                return (v4, v6);
            }
        }
        panic!("no port free on both addresses");
    };
    let (v4, v6) = pair.await;
    assert_eq!(d.allow(&token, v4.port).await.0, 200);
    round_trip(&mut d.open(&token, v4.port).await).await;
    assert_eq!(v6.accepted(), 0);
}

#[tokio::test]
async fn the_cloudflare_port_is_refused_only_while_its_tunnel_is_on() {
    // A daemon whose next port is free for an ordinary server.
    let (d, app) = async {
        for _ in 0..20 {
            let d = daemon().await;
            let next = format!("127.0.0.1:{}", d.port.wrapping_add(1));
            if let Ok(app) = server_on(&next, Health::NotFound).await {
                return (d, app);
            }
        }
        panic!("no daemon with a free port after it");
    }
    .await;
    let token = d.token(TokenScope::Tauri);
    // Written straight into this test's store: no tunnel is ever started.
    let tunnel = |enabled| TunnelStateRow {
        enabled,
        port: Some(app.port.into()),
        ..TunnelStateRow::empty()
    };

    assert_eq!(d.allow(&token, app.port).await.0, 200);
    round_trip(&mut d.open(&token, app.port).await).await;
    d.store.set_tunnel_state(tunnel(true)).await;
    assert_eq!(d.allow(&token, app.port).await.0, 409);
    assert_eq!(d.refusal(&token, app.port).await, 4461);
    d.store.set_tunnel_state(tunnel(false)).await;
    assert_eq!(d.allow(&token, app.port).await.0, 200);
    round_trip(&mut d.open(&token, app.port).await).await;
}

#[tokio::test]
async fn each_sign_in_reaches_only_what_it_allowed() {
    let d = daemon().await;
    let app = server(Health::NotFound).await;
    let (mine, theirs) = (d.sign_in(60_000), d.sign_in(50_000));
    let (_, body) = d.get(&mine, "/browser/ports").await;
    assert_eq!(body, r#"{"version":1,"allowed":[],"maxTunnels":64}"#);
    assert_eq!(d.refusal(&mine, app.port).await, 4460);

    let (status, body) = d.allow(&mine, app.port).await;
    assert_eq!(status, 200);
    assert_eq!(body, format!(r#"{{"allowed":[{}]}}"#, app.port));
    let mut socket = d.open(&mine, app.port).await;
    round_trip(&mut socket).await;
    assert_eq!(d.refusal(&theirs, app.port).await, 4460);

    // The list travels with an update and stays out of the sessions list.
    let handover = d.auth.export_handoff();
    let kept = vst_routes::auth::AuthState::from_handoff(handover);
    assert_eq!(kept.allowed_ports(token_id(&mine)), vec![app.port]);
    let desktop = d.token(TokenScope::Tauri);
    let (_, sessions) = d.get(&desktop, "/auth/sessions").await;
    assert!(sessions.contains(token_id(&mine)));
    assert!(!sessions.to_lowercase().contains("allowed"), "{sessions}");

    let (status, body) = d.take_back(&mine, app.port).await;
    assert_eq!((status, body.as_str()), (200, r#"{"allowed":[]}"#));
    assert_eq!(close_code(&mut socket).await, 4460);
    app.wait_open(0).await;
    assert_eq!(d.refusal(&mine, app.port).await, 4460);

    let free = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    };
    assert_eq!(d.allow(&mine, free).await.0, 200);
    assert_eq!(d.refusal(&mine, free).await, 4462);
}

#[tokio::test]
async fn health_is_asked_once_and_a_silent_server_still_opens() {
    let d = daemon().await;
    let token = d.token(TokenScope::Tauri);
    let app = server(Health::NotFound).await;
    assert_eq!(d.allow(&token, app.port).await.0, 200);
    let sockets = futures::future::join_all((0..20).map(|_| d.open(&token, app.port))).await;
    assert_eq!(sockets.len(), 20);
    assert_eq!(app.health_hits.load(std::sync::atomic::Ordering::SeqCst), 1);

    let silent = server(Health::Silent).await;
    assert_eq!(d.allow(&token, silent.port).await.0, 200);
    round_trip(&mut d.open(&token, silent.port).await).await;
}

#[tokio::test]
async fn a_sign_in_has_at_most_64_tunnels() {
    let d = daemon().await;
    let (mine, theirs) = (d.sign_in(60_000), d.sign_in(50_000));
    let app = server(Health::NotFound).await;
    assert_eq!(d.allow(&mine, app.port).await.0, 200);
    assert_eq!(d.allow(&theirs, app.port).await.0, 200);
    let mut sockets = Vec::new();
    for _ in 0..64 {
        sockets.push(d.open(&mine, app.port).await);
    }
    assert_eq!(d.refusal(&mine, app.port).await, 4429);
    d.open(&theirs, app.port).await;

    // A closed tunnel frees its place.
    drop(sockets.pop());
    let reopen = async {
        while let Message::Close(_) = next(&mut d.forward(&mine, app.port).await).await {}
    };
    tokio::time::timeout(Duration::from_secs(5), reopen)
        .await
        .expect("a place is free again");
}

#[tokio::test]
async fn a_live_report_needs_no_permission() {
    let d = daemon().await;
    let token = d.sign_in(60_000);
    let grant = PageGrant {
        document_rel_path: "report.html".into(),
        document_path: d.tmp.path().join("report.html"),
        scope_root: None,
        artifact_id: None,
    };
    let target = d
        .registry
        .create_report_target(scope(), grant, Some("localhost"))
        .await
        .unwrap();

    let mut socket = d.open(&token, target.port).await;
    let request = b"GET /wrong-token/report.html HTTP/1.1\r\nhost: localhost\r\n\r\n";
    socket
        .send(Message::Binary(request.to_vec()))
        .await
        .unwrap();
    match next(&mut socket).await {
        Message::Binary(data) => {
            assert!(data.starts_with(b"HTTP/1.1 4"), "the listener answered")
        }
        other => panic!("unexpected {other:?}"),
    }
    // Removing the report closes its listener, which ends the tunnel normally.
    assert!(d.registry.remove_target(&target.target_id).await);
    assert_eq!(close_code(&mut socket).await, 1000);
    assert_eq!(d.refusal(&token, target.port).await, 4460);
}
