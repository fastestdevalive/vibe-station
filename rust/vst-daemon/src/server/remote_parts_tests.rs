//! `is_remote_parts` must apply exactly the rules of `is_remote_request`, so
//! the update open/reveal gate agrees with the tunnel/QR/continue routes.

use std::net::{IpAddr, SocketAddr};

use axum::body::Body;
use axum::extract::{ConnectInfo, Request};
use axum::http::header;

use vst_types::domain::{TokenPayload, TokenScope};

use axum::http::{HeaderMap, HeaderValue};

use super::{is_off_host, is_remote_parts, is_remote_request};

struct Case {
    name: &'static str,
    header: Option<(&'static str, &'static str)>,
    peer: Option<IpAddr>,
    scope: Option<TokenScope>,
    expect_remote: bool,
}

fn request_for(case: &Case) -> Request {
    let mut builder = Request::builder().uri("/api/update/check");
    if let Some((k, v)) = case.header {
        builder = builder.header(k, v);
    }
    let mut req = builder.body(Body::empty()).expect("valid test request");
    if let Some(ip) = case.peer {
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::new(ip, 50_000)));
    }
    if let Some(scope) = case.scope {
        req.extensions_mut().insert(TokenPayload {
            iat: 0,
            scope,
            exp: None,
            epoch: None,
        });
    }
    req
}

#[test]
fn is_remote_parts_matches_is_remote_request() {
    let loopback: IpAddr = "127.0.0.1".parse().expect("ip");
    let cases = [
        Case {
            name: "loopback, no origin",
            header: None,
            peer: Some(loopback),
            scope: Some(TokenScope::Browser),
            expect_remote: false,
        },
        Case {
            name: "no peer (tests) counts as loopback",
            header: None,
            peer: None,
            scope: None,
            expect_remote: false,
        },
        Case {
            name: "cf-connecting-ip",
            header: Some(("cf-connecting-ip", "1.2.3.4")),
            peer: Some(loopback),
            scope: Some(TokenScope::Browser),
            expect_remote: true,
        },
        Case {
            name: "tailscale peer",
            header: None,
            peer: Some("100.64.0.2".parse().expect("ip")),
            scope: Some(TokenScope::Browser),
            expect_remote: true,
        },
        Case {
            name: "mobile scope",
            header: None,
            peer: Some(loopback),
            scope: Some(TokenScope::Mobile),
            expect_remote: true,
        },
        Case {
            name: "tauri origin",
            header: Some((header::ORIGIN.as_str(), "tauri://localhost")),
            peer: Some(loopback),
            scope: Some(TokenScope::Tauri),
            expect_remote: false,
        },
        Case {
            name: "non-local origin",
            header: Some((header::ORIGIN.as_str(), "https://example.com")),
            peer: Some(loopback),
            scope: Some(TokenScope::Browser),
            expect_remote: true,
        },
    ];
    for case in &cases {
        let req = request_for(case);
        let via_parts = is_remote_parts(req.headers(), case.peer, case.scope);
        assert_eq!(
            via_parts, case.expect_remote,
            "is_remote_parts: {}",
            case.name
        );
        assert_eq!(
            is_remote_request(&req),
            via_parts,
            "is_remote_request disagrees: {}",
            case.name
        );
    }
}

fn xff_headers(values: &[&str]) -> HeaderMap {
    let mut h = HeaderMap::new();
    for v in values {
        h.append(
            "x-forwarded-for",
            HeaderValue::from_str(v).expect("invariant: test header is ASCII"),
        );
    }
    h
}

/// `is_off_host` adds the `X-Forwarded-For` rule on top of `is_remote_parts`.
#[test]
fn forwarded_for_table() {
    let cases: &[(&[&str], bool)] = &[
        (&[], false),
        (&["127.0.0.1"], false),
        (&["::1"], false),
        (&["::ffff:127.0.0.1"], false),
        (&["192.168.1.5"], true),
        (&["127.0.0.1, 100.64.0.2"], true),
        (&["unknown"], true),
        (&["127.0.0.1", "10.0.0.2"], true),
    ];
    for (values, want) in cases {
        assert_eq!(
            is_off_host(&xff_headers(values), None, None),
            *want,
            "x-forwarded-for {values:?}"
        );
    }
}
