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
    AuthorizeRequest, CodeRequest, CodeResponse, CodeState, OAuthError, RegisterRequest, Secret,
    TokenRequest, TokenResponse,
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

    /// Open a sign-in page; returns its request id.
    async fn authorize(&self, client_id: &str) -> String {
        self.auth
            .authorize(AuthorizeRequest {
                client_id: client_id.into(),
                redirect_uri: REDIRECT.into(),
                state: Some("xyz".into()),
                code_challenge: challenge(),
                code_challenge_method: "S256".into(),
                response_type: "code".into(),
                resource: Some(format!("{ORIGIN}/mcp")),
            })
            .await
            .unwrap()
            .request_id
    }

    /// Codes can only be made while MCP is on.
    async fn turn_on(&self) {
        let mut config = self.store.mcp_config().await.unwrap();
        config.enabled = true;
        self.store.set_mcp_config(config).await.unwrap();
    }

    async fn connect_code(&self, access: McpAccess) -> String {
        self.turn_on().await;
        self.apps.create_code(access).await.unwrap().code
    }

    async fn submit(&self, request_id: &str, code: &str) -> CodeResponse {
        self.auth
            .submit_code(CodeRequest {
                request_id: request_id.into(),
                code: Secret::new(code.into()),
            })
            .await
            .unwrap()
    }

    /// Create a code, paste it, and return the redirect.
    async fn allow(&self, request_id: &str, access: McpAccess) -> String {
        let code = self.connect_code(access).await;
        let response = self.submit(request_id, &code).await;
        assert_eq!(response.status, CodeState::Approved);
        response.redirect_to.unwrap().expose().to_string()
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

    /// Register, sign in with a code and exchange.
    async fn connect(&self) -> (String, TokenResponse) {
        let client_id = self.register().await;
        let request = self.authorize(&client_id).await;
        let redirect = self.allow(&request, McpAccess::ControlAsk).await;
        let code = query(&redirect)["code"].clone();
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
async fn register_sign_in_and_exchange() {
    let w = world();
    let client_id = w.register().await;
    let request = w.authorize(&client_id).await;
    let redirect = w.allow(&request, McpAccess::Read).await;
    let params = query(&redirect);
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

    // Same client id, signing in again.
    let request = w.authorize(&client_id).await;
    let code = query(&w.allow(&request, McpAccess::Full).await)["code"].clone();
    let tokens = w.exchange(&client_id, &code, VERIFIER).await.unwrap();
    assert!(w.works(&tokens).await);

    w.advance(31 * DAY);
    assert!(w.apps.list().await.is_empty());
    assert!(w.store.mcp_grant(&client_id).await.unwrap().is_none());
    assert!(!w.works(&tokens).await);
    assert!(w.store.mcp_client(&client_id).await.unwrap().is_some());
}

#[tokio::test]
async fn a_wrong_code_can_be_retried_and_a_code_works_once() {
    let w = world();
    let client_id = w.register().await;
    let request = w.authorize(&client_id).await;
    // Before any code exists, and with a wrong one.
    let none = w.submit(&request, "ABCD-2345").await;
    assert_eq!(none.status, CodeState::WrongCode);
    let replaced = w.connect_code(McpAccess::Full).await;
    let code = w.connect_code(McpAccess::Read).await;
    for wrong in [replaced.as_str(), "", "ABCD"] {
        let response = w.submit(&request, wrong).await;
        assert_eq!(response.status, CodeState::WrongCode, "{wrong}");
        assert!(response.redirect_to.is_none());
    }
    assert!(w.store.mcp_grant(&client_id).await.unwrap().is_none());

    // Pasted loosely.
    let typed = format!(" {} ", code.to_lowercase().replace('-', " "));
    assert_eq!(w.submit(&request, &typed).await.status, CodeState::Approved);
    let grant = w.store.mcp_grant(&client_id).await.unwrap().unwrap();
    assert_eq!(grant.access, McpAccess::Read);

    // Used up, for this page and for any other.
    assert_eq!(w.submit(&request, &code).await.status, CodeState::Expired);
    let other = w.register().await;
    let second = w.authorize(&other).await;
    assert_eq!(w.submit(&second, &code).await.status, CodeState::WrongCode);
    assert!(w.store.mcp_grant(&other).await.unwrap().is_none());
}

#[tokio::test]
async fn codes_expire_and_are_cleared_by_cancel_and_disable() {
    let w = world();
    let client_id = w.register().await;
    let request = w.authorize(&client_id).await;
    let code = w.connect_code(McpAccess::Read).await;
    w.advance(10 * 60);
    // The page is as old as the code here; a fresh one still refuses it.
    assert_eq!(w.submit(&request, &code).await.status, CodeState::Expired);
    let request = w.authorize(&client_id).await;
    assert_eq!(w.submit(&request, &code).await.status, CodeState::WrongCode);

    let code = w.connect_code(McpAccess::Read).await;
    w.apps.cancel_code().await;
    assert_eq!(w.submit(&request, &code).await.status, CodeState::WrongCode);

    let code = w.connect_code(McpAccess::Read).await;
    w.handle.disable().await.unwrap();
    assert_eq!(w.submit(&request, &code).await.status, CodeState::Expired);
    let request = w.authorize(&client_id).await;
    assert_eq!(w.submit(&request, &code).await.status, CodeState::WrongCode);
    assert!(w.store.mcp_grant(&client_id).await.unwrap().is_none());

    let mut config = w.store.mcp_config().await.unwrap();
    config.enabled = false;
    w.store.set_mcp_config(config).await.unwrap();
    let refused = w.apps.create_code(McpAccess::Read).await;
    assert!(matches!(refused, Err(McpError::Conflict(_))));
}

#[tokio::test]
async fn strangers_opening_sign_ins_never_shut_out_a_new_one() {
    let w = world();
    let stranger = w.register().await;
    let first = w.authorize(&stranger).await;
    w.advance(1);
    for _ in 0..100 {
        w.authorize(&stranger).await;
    }
    // The oldest made way; the newest still works.
    let client_id = w.register().await;
    let newest = w.authorize(&client_id).await;
    let code = w.connect_code(McpAccess::Read).await;
    assert_eq!(w.submit(&first, &code).await.status, CodeState::Expired);
    assert_eq!(w.submit(&newest, &code).await.status, CodeState::Approved);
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
async fn agents_and_remote_callers_cannot_let_an_app_in() {
    let w = world();
    let (router, auth_state) = daemon(&w);
    let cli = mint_token(TokenScope::Cli, &auth_state, None);
    let desktop = mint_token(TokenScope::Tauri, &auth_state, None);
    let phone = mint_token(TokenScope::Mobile, &auth_state, None);

    let (client_id, _) = w.connect().await;
    let app = format!("/api/mcp/apps/{client_id}");
    let level = json!({"access": "full"});
    let decisions = [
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
        (Method::POST, "/api/mcp/connect-code", Some(level.clone())),
        (Method::DELETE, "/api/mcp/connect-code", None),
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
    assert!(w.store.mcp_grant(&client_id).await.unwrap().is_some());

    // A phone may change an app's level, but not create a code or turn the
    // server on or off.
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
    let (status, _) = send(&router, remote(&Method::PATCH, &app, &Some(level.clone()))).await;
    assert_eq!(status, StatusCode::OK);

    // This computer creates the code; it is in that answer and nowhere else.
    let create = internal(
        Method::POST,
        "/api/mcp/connect-code",
        Some(&desktop),
        Some(level),
    );
    let (status, body) = send(&router, create).await;
    assert_eq!(status, StatusCode::OK);
    let code = body["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 9);
    let local = internal(Method::GET, "/api/mcp", Some(&desktop), None);
    let (_, body) = send(&router, local).await;
    assert_eq!(body["canManage"], json!(true));
    assert!(!body.to_string().contains(&code));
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
        let apps = w.apps.list().await;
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
