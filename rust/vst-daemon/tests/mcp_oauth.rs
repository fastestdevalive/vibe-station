//! OAuth, connected apps and their routes, over the real services with a fake
//! address service and fake tools. Starts no binary.

use std::collections::{BTreeSet, HashMap};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Method, Request, StatusCode};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tempfile::{tempdir, TempDir};
use tokio::sync::watch;
use tower::ServiceExt;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_git::paths::Paths;
use vst_routes::auth::{mint_token, AuthState};
use vst_store::StoreHandle;
use vst_types::domain::TokenScope;
use vst_types::mcp_internal::{
    AuthorizeRequest, OAuthError, PollState, RegisterRequest, Secret, TokenRequest, TokenResponse,
};
use vst_types::rest::mcp::McpAccess;
use vst_types::Broadcaster;

use vst_daemon::mcp::apps::AppsService;
use vst_daemon::mcp::contracts::{Apps, Auth, McpError};
use vst_daemon::mcp::fakes::{FakeService, FakeTools};
use vst_daemon::mcp::oauth::OAuthService;
use vst_daemon::mcp::{McpHandle, Notifier};
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, router_from_state, BuildServerOptions};

const ORIGIN: &str = "https://mcp.example.test";
const REDIRECT: &str = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER: &str = "a-verifier-that-is-at-least-forty-three-characters-long";
const DAY: i64 = 24 * 3600;

struct World {
    tmp: TempDir,
    store: StoreHandle,
    now: Arc<AtomicI64>,
    auth: Arc<OAuthService>,
    apps: Arc<AppsService>,
    service: Arc<FakeService>,
    handle: Arc<McpHandle>,
    broadcaster: Broadcaster,
    _origin: watch::Sender<Option<String>>,
}

fn world() -> World {
    let tmp = tempdir().unwrap();
    let store = StoreHandle::open(tmp.path().join("vibe-station.db")).unwrap();
    let now = Arc::new(AtomicI64::new(1_000_000));
    let (origin_tx, origin_rx) = watch::channel(Some(ORIGIN.to_string()));
    let (notify, changes) = Notifier::channel();
    let clock = now.clone();
    let auth = Arc::new(OAuthService::with_clock(
        store.clone(),
        origin_rx,
        notify.clone(),
        Arc::new(move || clock.load(Ordering::SeqCst)),
    ));
    let apps = Arc::new(AppsService::new(auth.clone(), store.clone(), notify));
    let service = Arc::new(FakeService::default());
    *service.secret.lock().unwrap() = Some("child-secret".into());
    let broadcaster = Broadcaster::new(16);
    let handle = McpHandle::from_parts(
        auth.clone(),
        apps.clone(),
        service.clone(),
        Arc::new(FakeTools::default()),
        broadcaster.clone(),
        changes,
    );
    World {
        tmp,
        store,
        now,
        auth,
        apps,
        service,
        handle,
        broadcaster,
        _origin: origin_tx,
    }
}

fn challenge() -> String {
    URL_SAFE_NO_PAD.encode(ring::digest::digest(
        &ring::digest::SHA256,
        VERIFIER.as_bytes(),
    ))
}

fn query(url: &str) -> HashMap<String, String> {
    url::Url::parse(url)
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect()
}

fn token_request(client_id: &str, grant_type: &str) -> TokenRequest {
    TokenRequest {
        grant_type: grant_type.into(),
        code: None,
        redirect_uri: None,
        code_verifier: None,
        refresh_token: None,
        client_id: client_id.into(),
        client_secret: None,
        resource: None,
    }
}

impl World {
    fn advance(&self, secs: i64) {
        self.now.fetch_add(secs, Ordering::SeqCst);
    }

    async fn register(&self) -> String {
        self.auth
            .register(RegisterRequest {
                client_name: "Claude".into(),
                redirect_uris: vec![REDIRECT.into()],
                auth_method: "none".into(),
            })
            .await
            .unwrap()
            .client_id
    }

    /// Start a request; returns `(poll id, request id shown to the UI)`.
    async fn authorize(&self, client_id: &str) -> (String, String) {
        let response = self
            .auth
            .authorize(AuthorizeRequest {
                client_id: client_id.into(),
                redirect_uri: REDIRECT.into(),
                state: Some("xyz".into()),
                code_challenge: challenge(),
                code_challenge_method: "S256".into(),
                response_type: "code".into(),
                resource: Some(format!("{ORIGIN}/mcp")),
                client_ip: "203.0.113.7".into(),
            })
            .await
            .unwrap();
        let (_, pending) = self.apps.list().await;
        let shown = pending.iter().find(|p| p.code == response.code).unwrap();
        assert_ne!(shown.id, response.poll_id);
        (response.poll_id, shown.id.clone())
    }

    async fn redirect(&self, poll_id: &str) -> String {
        let status = self.auth.authorize_status(poll_id).await;
        assert_eq!(status.status, PollState::Approved);
        status.redirect_to.unwrap().expose().to_string()
    }

    async fn exchange(
        &self,
        client_id: &str,
        code: &str,
        verifier: &str,
    ) -> Result<TokenResponse, OAuthError> {
        self.auth
            .token(TokenRequest {
                code: Some(Secret::new(code.into())),
                redirect_uri: Some(REDIRECT.into()),
                code_verifier: Some(Secret::new(verifier.into())),
                ..token_request(client_id, "authorization_code")
            })
            .await
    }

    async fn refresh(&self, client_id: &str, token: &str) -> Result<TokenResponse, OAuthError> {
        self.auth
            .token(TokenRequest {
                refresh_token: Some(Secret::new(token.into())),
                ..token_request(client_id, "refresh_token")
            })
            .await
    }

    /// Register, approve and exchange the code.
    async fn connect(&self) -> (String, TokenResponse) {
        let client_id = self.register().await;
        let (poll, request) = self.authorize(&client_id).await;
        self.apps
            .approve(&request, McpAccess::ControlAsk)
            .await
            .unwrap();
        let code = query(&self.redirect(&poll).await)["code"].clone();
        let tokens = self.exchange(&client_id, &code, VERIFIER).await.unwrap();
        (client_id, tokens)
    }

    async fn works(&self, tokens: &TokenResponse) -> bool {
        self.auth
            .verify(tokens.access_token.expose())
            .await
            .is_some()
    }
}

#[tokio::test]
async fn register_approve_and_exchange() {
    let w = world();
    let client_id = w.register().await;
    let (poll, request) = w.authorize(&client_id).await;
    assert_eq!(
        w.auth.authorize_status(&poll).await.status,
        PollState::Pending
    );
    w.apps.approve(&request, McpAccess::Read).await.unwrap();
    assert!(matches!(
        w.apps.approve(&request, McpAccess::Full).await,
        Err(McpError::Conflict(_))
    ));

    let first = w.redirect(&poll).await;
    w.advance(30);
    assert_eq!(w.redirect(&poll).await, first, "a lost reply can be polled");
    let params = query(&first);
    assert_eq!(params["state"], "xyz");
    assert_eq!(params["iss"], ORIGIN);
    let code = params["code"].clone();

    let wrong = VERIFIER.replace('a', "b");
    let err = w.exchange(&client_id, &code, &wrong).await.unwrap_err();
    assert_eq!(err.error, "invalid_grant");
    let tokens = w.exchange(&client_id, &code, VERIFIER).await.unwrap();
    let grant = w.auth.verify(tokens.access_token.expose()).await.unwrap();
    assert_eq!(
        (grant.client_id.as_str(), grant.access),
        (client_id.as_str(), McpAccess::Read)
    );

    // Reusing the code, even long after its 60 s, revokes everything.
    w.advance(3 * 60);
    w.apps.sweep().await.unwrap();
    let err = w.exchange(&client_id, &code, VERIFIER).await.unwrap_err();
    assert_eq!(err.error, "invalid_grant");
    assert!(!w.works(&tokens).await);
    assert!(w.store.mcp_grant(&client_id).await.unwrap().is_none());
}

#[tokio::test]
async fn simultaneous_refreshes_keep_the_grant() {
    let w = world();
    let (client_id, tokens) = w.connect().await;
    let r0 = tokens.refresh_token.expose();
    let (a, b) = tokio::join!(w.refresh(&client_id, r0), w.refresh(&client_id, r0));
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a, b);
    assert!(w.works(&a).await);
    // Still the same pair once the successor has been used.
    assert_eq!(w.refresh(&client_id, r0).await.unwrap(), a);
    assert!(w.works(&a).await);
}

#[tokio::test]
async fn a_lost_refresh_reply_is_retried_until_the_new_pair_is_used() {
    let w = world();
    let (client_id, tokens) = w.connect().await;
    let r0 = tokens.refresh_token.expose();
    let lost = w.refresh(&client_id, r0).await.unwrap();
    w.advance(31);
    let next = w.refresh(&client_id, r0).await.unwrap();
    assert_ne!(next, lost);
    assert!(!w.works(&lost).await, "the unused pair is voided");
    // Just voided: refused without revoking.
    let err = w
        .refresh(&client_id, lost.refresh_token.expose())
        .await
        .unwrap_err();
    assert_eq!(err.error, "invalid_grant");
    assert!(w.works(&next).await);

    w.advance(31);
    let err = w.refresh(&client_id, r0).await.unwrap_err();
    assert_eq!(err.error, "invalid_grant");
    assert!(!w.works(&next).await, "reuse after use revokes");
}

#[tokio::test]
async fn reuse_still_revokes_after_the_used_access_token_is_swept() {
    let w = world();
    let (client_id, tokens) = w.connect().await;
    let r0 = tokens.refresh_token.expose();
    let next = w.refresh(&client_id, r0).await.unwrap();
    assert!(w.works(&next).await);
    w.advance(2 * 3600);
    w.apps.sweep().await.unwrap();

    assert!(w.refresh(&client_id, r0).await.is_err());
    assert!(w
        .refresh(&client_id, next.refresh_token.expose())
        .await
        .is_err());
    assert!(w.store.mcp_grant(&client_id).await.unwrap().is_none());
}

#[tokio::test]
async fn a_voided_token_presented_late_revokes() {
    let w = world();
    let (client_id, tokens) = w.connect().await;
    let r0 = tokens.refresh_token.expose();
    let lost = w.refresh(&client_id, r0).await.unwrap();
    w.advance(31);
    let next = w.refresh(&client_id, r0).await.unwrap();
    w.advance(30);
    assert!(w
        .refresh(&client_id, lost.refresh_token.expose())
        .await
        .is_err());
    assert!(!w.works(&next).await);
}

#[tokio::test]
async fn removed_and_unused_apps_lose_access_and_can_reconnect() {
    let w = world();
    let (client_id, tokens) = w.connect().await;
    let call = |token: &str| {
        internal(
            Method::POST,
            "/api/internal/mcp/call",
            Some("child-secret"),
            Some(json!({"accessToken": token, "tool": "list_projects", "arguments": {}})),
        )
    };
    let router = vst_daemon::mcp::internal_routes::router(w.handle.clone());
    let status = |r: Request<Body>| {
        let router = router.clone();
        async move { router.oneshot(r).await.unwrap().status() }
    };
    let access = tokens.access_token.expose();
    assert_eq!(status(call(access)).await, StatusCode::OK);

    w.apps.remove(&client_id).await.unwrap();
    assert_eq!(status(call(access)).await, StatusCode::UNAUTHORIZED);
    assert!(w
        .refresh(&client_id, tokens.refresh_token.expose())
        .await
        .is_err());

    // Same client id, new approval.
    let (poll, request) = w.authorize(&client_id).await;
    w.apps.approve(&request, McpAccess::Full).await.unwrap();
    let code = query(&w.redirect(&poll).await)["code"].clone();
    let tokens = w.exchange(&client_id, &code, VERIFIER).await.unwrap();
    assert!(w.works(&tokens).await);

    w.advance(31 * DAY);
    let (apps, _) = w.apps.list().await;
    assert!(apps.is_empty());
    assert!(w.store.mcp_grant(&client_id).await.unwrap().is_none());
    assert!(!w.works(&tokens).await);
    assert!(w.store.mcp_client(&client_id).await.unwrap().is_some());
    // The UI still offers a level for it, but never Full again by default.
    w.authorize(&client_id).await;
    let (_, pending) = w.apps.list().await;
    assert_eq!(pending[0].preselect, McpAccess::ControlAsk);
}

#[tokio::test]
async fn a_noisy_caller_on_a_shared_address_cannot_block_the_owner() {
    let w = world();
    let mut polls = Vec::new();
    // Six apps, all seen as this computer.
    for _ in 0..6 {
        let client_id = w.register().await;
        let response = w
            .auth
            .authorize(AuthorizeRequest {
                client_id,
                redirect_uri: REDIRECT.into(),
                state: None,
                code_challenge: challenge(),
                code_challenge_method: "S256".into(),
                response_type: "code".into(),
                resource: None,
                client_ip: "127.0.0.1".into(),
            })
            .await
            .unwrap();
        polls.push(response.poll_id);
        w.advance(1);
    }
    assert_eq!(w.apps.list().await.1.len(), 5);
    let oldest = w.auth.authorize_status(&polls[0]).await.status;
    let newest = w.auth.authorize_status(&polls[5]).await.status;
    assert_eq!((oldest, newest), (PollState::Expired, PollState::Pending));
}

fn request(method: Method, uri: &str, body: Option<Value>) -> axum::http::request::Builder {
    let mut builder = Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header("content-type", "application/json");
    }
    let peer: SocketAddr = "127.0.0.1:50000".parse().unwrap();
    builder.extension(ConnectInfo(peer))
}

fn internal(method: Method, uri: &str, bearer: Option<&str>, body: Option<Value>) -> Request<Body> {
    let mut builder = request(method, uri, body.clone());
    if let Some(token) = bearer {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    builder
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap()
}

/// The whole daemon router, with authentication on.
fn daemon(w: &World) -> (axum::Router, AuthState) {
    let auth_state = AuthState::new("daemon-secret", 0);
    let mut state = build_state(BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: Some(auth_state.clone()),
        no_auth: false,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store: w.store.clone(),
        broadcaster: w.broadcaster.clone(),
        json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths: Paths::with_home(w.tmp.path().to_path_buf()),
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".to_string()),
        update: vst_daemon::update::UpdateService::for_tests(w.tmp.path()),
    });
    state.mcp = Some(w.handle.clone());
    (router_from_state(state), auth_state)
}

async fn send(router: &axum::Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn agents_cannot_approve_change_or_remove_apps() {
    let w = world();
    let (router, auth_state) = daemon(&w);
    let cli = mint_token(TokenScope::Cli, &auth_state, None);
    let desktop = mint_token(TokenScope::Tauri, &auth_state, None);
    let phone = mint_token(TokenScope::Mobile, &auth_state, None);

    let client_id = w.register().await;
    let (_, request_id) = w.authorize(&client_id).await;
    let approve = format!("/api/mcp/requests/{request_id}/approve");
    let deny = format!("/api/mcp/requests/{request_id}/deny");
    let app = format!("/api/mcp/apps/{client_id}");
    let level = json!({"access": "full"});
    let decisions = [
        (Method::POST, approve.as_str(), Some(level.clone())),
        (Method::POST, deny.as_str(), None),
        (Method::PATCH, app.as_str(), Some(level.clone())),
        (Method::DELETE, app.as_str(), None),
    ];
    let management = [
        (
            Method::POST,
            "/api/mcp/enable",
            Some(json!({"kind": "local"})),
        ),
        (Method::POST, "/api/mcp/disable", None),
        (Method::POST, "/api/mcp/retry", Some(json!({}))),
        (Method::POST, "/api/mcp/sign-in", None),
    ];

    for (method, uri, body) in decisions.iter().chain(&management) {
        for (token, agent) in [(&cli, false), (&cli, true), (&desktop, true)] {
            let mut r = internal(method.clone(), uri, Some(token), body.clone());
            if agent {
                r.headers_mut()
                    .insert("x-vst-session", "s1".parse().unwrap());
            }
            let (status, _) = send(&router, r).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri} {agent}");
        }
    }
    assert!(w.service.calls.lock().unwrap().is_empty());
    assert!(w.store.mcp_grant(&client_id).await.unwrap().is_none());

    // A phone may answer, but not turn the server on or off.
    let remote = |method: &Method, uri: &str, body: &Option<Value>| {
        let mut r = internal(method.clone(), uri, Some(&phone), body.clone());
        r.headers_mut()
            .insert("cf-connecting-ip", "203.0.113.9".parse().unwrap());
        r
    };
    for (method, uri, body) in &management {
        let (status, _) = send(&router, remote(method, uri, body)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}");
    }
    let (status, body) = send(&router, remote(&Method::GET, "/api/mcp", &None)).await;
    assert_eq!(
        (status, &body["canManage"]),
        (StatusCode::OK, &json!(false))
    );
    let (status, _) = send(&router, remote(&Method::POST, &approve, &Some(level))).await;
    assert_eq!(status, StatusCode::OK);

    let local = internal(Method::GET, "/api/mcp", Some(&desktop), None);
    let (_, body) = send(&router, local).await;
    assert_eq!(body["canManage"], json!(true));
    let remove = internal(Method::DELETE, &app, Some(&desktop), None);
    let (status, _) = send(&router, remove).await;
    assert_eq!(status, StatusCode::OK);
    assert!(w.store.mcp_grant(&client_id).await.unwrap().is_none());
}

/// Every `.route("path", handlers…)` under `src/`, as `(method, path)`.
fn routes(dir: &Path, out: &mut BTreeSet<(String, String)>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            routes(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            collect(&std::fs::read_to_string(&path).unwrap(), out);
        }
    }
}

fn collect(src: &str, out: &mut BTreeSet<(String, String)>) {
    let mut rest = src;
    while let Some(i) = rest.find(".route(") {
        rest = &rest[i + ".route(".len()..];
        let Some(after_quote) = rest.trim_start().strip_prefix('"') else {
            continue;
        };
        let Some(end) = after_quote.find('"') else {
            continue;
        };
        let route = &after_quote[..end];
        let mut depth = 1;
        let mut handlers = "";
        for (j, c) in rest.char_indices() {
            match c {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        handlers = &rest[..j];
                        break;
                    }
                }
                _ => {}
            }
        }
        for method in ["get", "post", "put", "patch", "delete"] {
            if handlers.contains(&format!("{method}(")) {
                out.insert((method.to_uppercase(), route.to_string()));
            }
        }
    }
}

/// Open to anyone by design, each with its own check.
const OPEN: &[(&str, &str)] = &[
    ("GET", "/health"),
    ("GET", "/api/health"),
    // Authenticates in its own handler (`ws_auth_gate.rs`).
    ("GET", "/ws"),
    // Redeem a one-time code.
    // The ticket in the path is the credential (`media_routes.rs`).
    ("GET", "/api/media/x"),
    ("GET", "/mobile-auth"),
    ("GET", "/continue"),
    // Only clears the caller's cookie.
    ("POST", "/api/auth/logout"),
];

#[tokio::test]
async fn only_internal_routes_take_the_child_secret_and_only_it() {
    let w = world();
    let (router, auth_state) = daemon(&w);
    let cli = mint_token(TokenScope::Cli, &auth_state, None);
    let desktop = mint_token(TokenScope::Tauri, &auth_state, None);

    let mut found = BTreeSet::new();
    routes(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut found,
    );
    assert!(found.len() > 100, "route scan found {}", found.len());

    let (mut internal_count, mut other_count) = (0, 0);
    for (method, path) in &found {
        let concrete: Vec<&str> = path
            .split('/')
            .map(|s| if s.starts_with([':', '*']) { "x" } else { s })
            .collect();
        let concrete = concrete.join("/");
        let method = Method::from_bytes(method.as_bytes()).unwrap();
        let body = (method != Method::GET).then(|| json!({}));
        if concrete.starts_with("/api/internal/") {
            internal_count += 1;
            let attempt =
                |token: Option<&str>| internal(method.clone(), &concrete, token, body.clone());
            for token in [None, Some(cli.as_str()), Some(desktop.as_str())] {
                let (status, _) = send(&router, attempt(token)).await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{method} {concrete}");
            }
            for header in [
                "cf-connecting-ip",
                "x-forwarded-for",
                "x-forwarded-host",
                "origin",
            ] {
                let mut r = attempt(Some("child-secret"));
                r.headers_mut()
                    .insert(header, "203.0.113.9".parse().unwrap());
                let (status, _) = send(&router, r).await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{header} {concrete}");
            }
            let mut r = attempt(Some("child-secret"));
            let peer: SocketAddr = "192.168.1.20:5000".parse().unwrap();
            r.extensions_mut().insert(ConnectInfo(peer));
            let (status, _) = send(&router, r).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "remote peer {concrete}");
            // The same request from the child gets past the check.
            let (status, _) = send(&router, attempt(Some("child-secret"))).await;
            assert_ne!(status, StatusCode::FORBIDDEN, "{method} {concrete}");
            continue;
        }
        // Routes registered at the root are listed in OPEN; the rest are
        // nested under /api.
        let full = if OPEN.contains(&(method.as_str(), concrete.as_str())) {
            continue;
        } else if concrete.starts_with("/api/") {
            concrete
        } else {
            format!("/api{concrete}")
        };
        if OPEN.contains(&(method.as_str(), full.as_str())) {
            continue;
        }
        other_count += 1;
        for token in [None, Some("child-secret")] {
            let (status, _) = send(
                &router,
                internal(method.clone(), &full, token, body.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {full}");
        }
    }
    assert_eq!(internal_count, 7);
    assert!(other_count > 100);
}

#[tokio::test]
async fn each_app_knows_whether_it_has_the_old_address() {
    let w = world();
    let publish = |url: &'static str| {
        let store = w.store.clone();
        async move {
            let mut row = store.mcp_config().await.unwrap();
            row.public_url = Some(url.to_string());
            store.set_mcp_config(row).await.unwrap();
        }
    };
    let old = || async {
        let (apps, _) = w.apps.list().await;
        let old = apps.into_iter().filter(|a| a.has_old_address);
        old.map(|a| a.client_id).collect::<BTreeSet<_>>()
    };
    publish("https://a.example/mcp").await;
    let (first, tokens) = w.connect().await;
    let (second, _) = w.connect().await;
    assert!(old().await.is_empty());

    publish("https://b.example/mcp").await;
    assert_eq!(old().await, BTreeSet::from([first.clone(), second.clone()]));
    // One app coming back says nothing about the others.
    w.auth.verify(tokens.access_token.expose()).await.unwrap();
    assert_eq!(old().await, BTreeSet::from([second.clone()]));
    // Back on the first address, only the app that moved is behind.
    publish("https://a.example/mcp").await;
    assert_eq!(old().await, BTreeSet::from([first]));
}
