//! The public surface against a fake daemon.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest::{Client, Method, RequestBuilder};
use serde_json::{json, Value};
use vst_mcp::ServeConfig;
use vst_types::mcp_internal::Secret;

const SECRET: &str = "child-secret";
const GOOD: &str = "good-token";
/// Passes introspection but is revoked by the time of the call.
const REVOKED: &str = "revoked-token";
const ORIGIN: &str = "https://mcp.example.test";

type Calls = Arc<Mutex<Vec<(String, Value)>>>;

fn record(calls: &Calls, headers: &HeaderMap, route: &str, body: Value) {
    assert_eq!(headers["authorization"], format!("Bearer {SECRET}"));
    calls.lock().unwrap().push((route.to_string(), body));
}

fn fake_daemon(calls: Calls) -> Router {
    let routes = Router::new()
        .route(
            "/meta",
            get(|| async { Json(json!({"publicOrigin": ORIGIN, "instanceId": "inst-1"})) }),
        )
        .route(
            "/register",
            post(
                |State(c): State<Calls>, h: HeaderMap, Json(b): Json<Value>| async move {
                    record(&c, &h, "register", b);
                    Json(json!({"clientId": "c1", "clientSecret": "s1"}))
                },
            ),
        )
        .route(
            "/authorize",
            post(
                |State(c): State<Calls>, h: HeaderMap, Json(b): Json<Value>| async move {
                    let client = b["clientId"].as_str().unwrap().to_string();
                    record(&c, &h, "authorize", b);
                    let refused = |redirect_to: Value| {
                        let body = json!({"error": "invalid_request",
                        "errorDescription": "Unknown <client>", "redirectTo": redirect_to});
                        (StatusCode::BAD_REQUEST, Json(body)).into_response()
                    };
                    match client.as_str() {
                        "unknown" => refused(Value::Null),
                        "bad-pkce" => {
                            refused(json!("https://app.example/cb?error=invalid_request"))
                        }
                        _ => Json(json!({"requestId": "req_1",
                        "clientName": "<script>alert(1)</script>", "redirectHost": "app.example",
                        "hostKind": "unknown", "expiresAt": 0}))
                        .into_response(),
                    }
                },
            ),
        )
        .route(
            "/authorize/code",
            post(
                |State(c): State<Calls>, h: HeaderMap, Json(b): Json<Value>| async move {
                    let right = b["code"] == "ABCD-2345";
                    record(&c, &h, "submit", b);
                    Json(if right {
                        json!({"status": "approved", "redirectTo": "https://app.example/cb?code=x"})
                    } else {
                        json!({"status": "wrong_code"})
                    })
                },
            ),
        )
        .route(
            "/token",
            post(
                |State(c): State<Calls>, h: HeaderMap, Json(b): Json<Value>| async move {
                    let secret = b["clientSecret"].clone();
                    record(&c, &h, "token", b);
                    if secret == "wrong" {
                        let body = json!({"error": "invalid_client", "errorDescription": "No."});
                        return (StatusCode::UNAUTHORIZED, Json(body)).into_response();
                    }
                    Json(
                        json!({"accessToken": GOOD, "tokenType": "Bearer", "expiresIn": 3600,
                    "refreshToken": "r1", "scope": "vibestation"}),
                    )
                    .into_response()
                },
            ),
        )
        .route(
            "/introspect",
            post(|Json(b): Json<Value>| async move {
                let token = b["accessToken"].as_str().unwrap();
                Json(json!({"active": token == GOOD || token == REVOKED}))
            }),
        )
        .route(
            "/call",
            post(
                |State(c): State<Calls>, h: HeaderMap, Json(b): Json<Value>| async move {
                    let token = b["accessToken"].clone();
                    let tool = b["tool"].clone();
                    record(&c, &h, "call", b);
                    if token == REVOKED {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    let body = if tool == "stop_agent" {
                        json!({"ok": false, "message": "No agent with that id."})
                    } else {
                        json!({"ok": true, "result": [{"id": "p1"}]})
                    };
                    Json(body).into_response()
                },
            ),
        )
        .with_state(calls);
    Router::new().nest("/api/internal/mcp", routes)
}

async fn listen(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let service = router.into_make_service_with_connect_info::<SocketAddr>();
        axum::serve(listener, service).await.unwrap();
    });
    format!("http://{address}")
}

struct Public {
    base: String,
    http: Client,
    calls: Calls,
}

impl Public {
    async fn start() -> Self {
        let calls = Calls::default();
        let daemon = listen(fake_daemon(calls.clone())).await;
        Self::with_daemon(daemon, calls).await
    }

    async fn with_daemon(daemon_url: String, calls: Calls) -> Self {
        let router = vst_mcp::router(ServeConfig {
            daemon_url,
            secret: Secret::new(SECRET.to_string()),
            client_ip_header: Some("cf-connecting-ip".to_string()),
        });
        Self {
            base: listen(router).await,
            http: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
            calls,
        }
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.http.request(method, format!("{}{path}", self.base))
    }

    fn mcp(&self, token: &str, body: Value) -> RequestBuilder {
        self.request(Method::POST, "/mcp")
            .bearer_auth(token)
            .header("accept", "application/json, text/event-stream")
            .json(&body)
    }
}

fn rpc(method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
}

fn initialize() -> Value {
    rpc(
        "initialize",
        json!({"protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "t", "version": "1"}}),
    )
}

#[tokio::test]
async fn only_listed_routes_exist_and_oauth_works_end_to_end() {
    let public = Public::start().await;

    for path in [
        "/api/sessions",
        "/health",
        "/ws",
        "/",
        "/api/internal/mcp/meta",
        "/revoke",
        "/mcp/",
        "/authorize/anything",
        "/authorize.html",
        "//register",
    ] {
        for method in [Method::GET, Method::POST] {
            let response = public.request(method, path).send().await.unwrap();
            assert_eq!(response.status(), 404, "{path}");
            assert_eq!(response.headers()["x-vst-mcp-instance"], "inst-1");
        }
    }
    for (method, path) in [
        (Method::HEAD, "/authorize?client_id=c1&redirect_uri=x"),
        (Method::GET, "/authorize/code"),
        (Method::GET, "/register"),
        (Method::GET, "/token"),
        (Method::OPTIONS, "/token"),
    ] {
        let response = public.request(method, path).send().await.unwrap();
        assert_eq!(response.status(), 404, "{path}");
    }
    assert!(public.calls.lock().unwrap().is_empty());

    for path in [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
    ] {
        let body: Value = public
            .request(Method::GET, path)
            .header("host", "evil.example")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(body["resource"], format!("{ORIGIN}/mcp"));
        assert_eq!(body["authorization_servers"], json!([ORIGIN]));
    }
    let body: Value = public
        .request(Method::GET, "/.well-known/oauth-authorization-server")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(body["issuer"], ORIGIN);
    assert_eq!(body["code_challenge_methods_supported"], json!(["S256"]));

    let response = public
        .request(Method::POST, "/register")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 415);
    let response = public
        .request(Method::POST, "/register")
        .json(&json!({"redirect_uris": ["https://app.example/cb"], "client_name": "App"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 201);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["client_id"], "c1");
    assert_eq!(body["client_secret"], "s1");

    let response = public
        .request(
            Method::GET,
            "/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fapp.example%2Fcb&state=a+b",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let headers = response.headers().clone();
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(headers["referrer-policy"], "no-referrer");
    assert_eq!(
        headers["content-security-policy"],
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; \
         frame-ancestors 'none'"
    );
    let page = response.text().await.unwrap();
    assert!(page.contains("data-request-id=\"req_1\""));
    assert!(page.contains("“&lt;script&gt;alert(1)") && !page.contains("<script>alert"));
    assert!(page.contains("Access goes to <b>app.example</b>"));
    assert_eq!(
        public.calls.lock().unwrap().last().unwrap().1["state"],
        "a b"
    );

    let response = public
        .request(Method::GET, "/authorize?client_id=unknown&redirect_uri=x")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    assert!(response.headers().get("location").is_none());
    assert!(response
        .text()
        .await
        .unwrap()
        .contains("Unknown &lt;client&gt;"));
    let response = public
        .request(Method::GET, "/authorize?client_id=bad-pkce&redirect_uri=x")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 302);

    let submit = |code: &str| {
        public
            .request(Method::POST, "/authorize/code")
            .form(&[("request_id", "req_1"), ("code", code)])
    };
    let response = submit("NOPE")
        .header("origin", ORIGIN)
        .send()
        .await
        .unwrap();
    assert_eq!(response.headers()["cache-control"], "no-store");
    let body: Value = response.json().await.unwrap();
    assert_eq!(body, json!({"status": "wrong_code"}));
    let response = submit("ABCD-2345")
        .header("origin", ORIGIN)
        .send()
        .await
        .unwrap();
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["redirectTo"], "https://app.example/cb?code=x");
    // Another site's page, or a body that isn't the form, never reaches the
    // daemon. Origins allowed on `/mcp` may not post the form either.
    let sent = public.calls.lock().unwrap().len();
    for origin in [
        "https://evil.example",
        "https://claude.ai",
        "http://localhost:3000",
    ] {
        let response = submit("ABCD-2345")
            .header("origin", origin)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403, "{origin}");
    }
    let response = public
        .request(Method::POST, "/authorize/code")
        .json(&json!({"request_id": "req_1", "code": "ABCD-2345"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 415);
    assert_eq!(public.calls.lock().unwrap().len(), sent);

    // Guessing is limited per address.
    let mut last = 0;
    for _ in 0..11 {
        last = submit("NOPE").send().await.unwrap().status().as_u16();
    }
    assert_eq!(last, 429);

    for (path, kind) in [
        ("/authorize.js", "text/javascript"),
        ("/authorize.css", "text/css"),
    ] {
        let response = public.request(Method::GET, path).send().await.unwrap();
        assert!(response.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with(kind));
    }

    let response = public
        .request(Method::POST, "/token")
        .basic_auth("c1", Some("s1"))
        .form(&[("grant_type", "refresh_token"), ("refresh_token", "r0")])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["cache-control"], "no-store");
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["access_token"], GOOD);
    assert_eq!(body["refresh_token"], "r1");
    let sent = public.calls.lock().unwrap().last().unwrap().1.clone();
    assert_eq!(sent["clientId"], "c1");
    assert_eq!(sent["clientSecret"], "s1");
    let response = public
        .request(Method::POST, "/token")
        .form(&[
            ("grant_type", "x"),
            ("client_id", "c1"),
            ("client_secret", "wrong"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "invalid_client");

    let big = "a".repeat(65 * 1024);
    let response = public
        .request(Method::POST, "/token")
        .form(&[("grant_type", big.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 413);
}

#[tokio::test]
async fn mcp_needs_a_token_and_answers_in_json() {
    let public = Public::start().await;
    let challenge =
        format!("Bearer resource_metadata=\"{ORIGIN}/.well-known/oauth-protected-resource/mcp\"");

    for request in [
        public.request(Method::GET, "/mcp"),
        public.request(Method::POST, "/mcp").json(&initialize()),
        public.mcp("wrong-token", initialize()),
        // The child secret is not an access token.
        public.mcp(SECRET, initialize()),
    ] {
        let response = request.send().await.unwrap();
        assert_eq!(response.status(), 401);
        assert_eq!(response.headers()["www-authenticate"], challenge);
    }
    let response = public
        .request(Method::GET, "/mcp")
        .bearer_auth(GOOD)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 405);

    for origin in ["https://evil.example", "null"] {
        let response = public
            .mcp(GOOD, initialize())
            .header("origin", origin)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403, "{origin}");
    }

    let call = |name: &str| rpc("tools/call", json!({"name": name, "arguments": {"a": 1}}));
    let mut bodies = Vec::new();
    for body in [
        initialize(),
        rpc("tools/list", json!({})),
        call("list_projects"),
        call("stop_agent"),
        call("delete_everything"),
    ] {
        let response = public
            .mcp(GOOD, body)
            .header("origin", ORIGIN)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "application/json");
        bodies.push(response.json::<Value>().await.unwrap());
    }
    assert_eq!(bodies[0]["result"]["serverInfo"]["name"], "vibe-station");
    let listed = bodies[1]["result"]["tools"].as_array().unwrap();
    assert_eq!(listed.len(), 11);
    assert_eq!(listed[0]["annotations"]["readOnlyHint"], true);
    assert_eq!(
        bodies[2]["result"]["content"][0]["text"],
        r#"[{"id":"p1"}]"#
    );
    assert_eq!(bodies[3]["result"]["isError"], true);
    assert!(bodies[4]["error"].is_object());
    let tools: Vec<Value> = public
        .calls
        .lock()
        .unwrap()
        .iter()
        .map(|(_, body)| body["tool"].clone())
        .collect();
    assert_eq!(tools, ["list_projects", "stop_agent"]);

    // Revoked between the token check and the call: a 401, not a tool result.
    let response = public
        .mcp(REVOKED, call("list_projects"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);

    let huge = rpc("tools/list", json!({"cursor": "a".repeat(257 * 1024)}));
    assert_eq!(public.mcp(GOOD, huge).send().await.unwrap().status(), 413);
}

#[tokio::test]
async fn daemon_down_means_503_never_allow() {
    // Bound, then dropped: nothing listens there.
    let dead = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://{}", listener.local_addr().unwrap())
    };
    let public = Public::with_daemon(dead, Calls::default()).await;
    for request in [
        public.mcp(GOOD, initialize()),
        public.request(Method::GET, "/mcp"),
        public.request(Method::GET, "/.well-known/oauth-authorization-server"),
        public.request(Method::GET, "/authorize?client_id=c&redirect_uri=r"),
        public
            .request(Method::POST, "/authorize/code")
            .form(&[("request_id", "r"), ("code", "c")]),
        public
            .request(Method::POST, "/token")
            .form(&[("grant_type", "x"), ("client_id", "c")]),
    ] {
        assert_eq!(request.send().await.unwrap().status(), 503);
    }
}

#[tokio::test]
async fn one_noisy_address_is_limited_and_others_are_not() {
    let public = Public::start().await;
    let from = |request: RequestBuilder, ip: &str| request.header("cf-connecting-ip", ip);
    let bad = || public.request(Method::POST, "/mcp");

    for _ in 0..20 {
        let response = from(bad(), "203.0.113.9").send().await.unwrap();
        assert_eq!(response.status(), 401);
    }
    let response = from(bad(), "203.0.113.9").send().await.unwrap();
    assert_eq!(response.status(), 429);
    assert!(response.headers().contains_key("retry-after"));

    let other = from(bad(), "203.0.113.10").send().await.unwrap();
    assert_eq!(other.status(), 401);
    let valid = from(public.mcp(GOOD, initialize()), "203.0.113.9")
        .send()
        .await
        .unwrap();
    assert_eq!(valid.status(), 200);

    let register = || {
        public
            .request(Method::POST, "/register")
            .json(&json!({"redirect_uris": []}))
    };
    for _ in 0..5 {
        let response = from(register(), "203.0.113.9").send().await.unwrap();
        assert_eq!(response.status(), 201);
    }
    let response = from(register(), "203.0.113.9").send().await.unwrap();
    assert_eq!(response.status(), 429);
}
