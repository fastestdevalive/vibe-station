//! OAuth metadata, `/register` and `/token`. All decisions are the daemon's; this
//! file only checks the shape of the request and re-words the answer.

use std::collections::HashMap;
use std::net::SocketAddr;

use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{json, Value};
use vst_types::mcp_internal::{OAuthError, RegisterRequest, Secret, TokenRequest, SCOPE};

use crate::config::{has_content_type, read_body, single_header, App, BODY_LIMIT};
use crate::daemon_client::DaemonError;

const AUTH_METHODS: [&str; 3] = ["none", "client_secret_post", "client_secret_basic"];

pub(crate) async fn protected_resource(app: &App) -> Response {
    let Some(origin) = app.public_origin().await else {
        return unavailable();
    };
    Json(json!({
        "resource": format!("{origin}/mcp"),
        "authorization_servers": [origin],
        "bearer_methods_supported": ["header"],
        "scopes_supported": [SCOPE],
    }))
    .into_response()
}

pub(crate) async fn authorization_server(app: &App) -> Response {
    let Some(origin) = app.public_origin().await else {
        return unavailable();
    };
    Json(json!({
        "issuer": origin,
        "authorization_endpoint": format!("{origin}/authorize"),
        "token_endpoint": format!("{origin}/token"),
        "registration_endpoint": format!("{origin}/register"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": AUTH_METHODS,
        "authorization_response_iss_parameter_supported": true,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct ClientMetadata {
    client_name: Option<String>,
    redirect_uris: Vec<String>,
    token_endpoint_auth_method: Option<String>,
}

pub(crate) async fn register(app: &App, peer: Option<SocketAddr>, request: Request) -> Response {
    let client = app.client_ip(request.headers(), peer);
    if let Err(retry_after) = app.limits.register.check(&client) {
        return too_many(retry_after);
    }
    if !has_content_type(request.headers(), "application/json") {
        return error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid_client_metadata",
            "Content-Type must be application/json.",
        );
    }
    let body = match read_body(request.into_body(), BODY_LIMIT).await {
        Ok(body) => body,
        Err(status) => return status.into_response(),
    };
    let Ok(metadata) = serde_json::from_slice::<ClientMetadata>(&body) else {
        return error(
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
            "Expected client metadata with redirect_uris.",
        );
    };
    // RFC 7591 section 2: the default method is client_secret_basic.
    let auth_method = metadata
        .token_endpoint_auth_method
        .unwrap_or_else(|| "client_secret_basic".to_string());
    if !AUTH_METHODS.contains(&auth_method.as_str()) {
        return error(
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
            "Unsupported token_endpoint_auth_method.",
        );
    }
    let register = RegisterRequest {
        client_name: metadata
            .client_name
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| "Unnamed app".to_string()),
        redirect_uris: metadata.redirect_uris,
        auth_method,
    };
    match app.daemon.register(&register).await {
        Ok(registered) => {
            let mut body = json!({
                "client_id": registered.client_id,
                "client_name": register.client_name,
                "redirect_uris": register.redirect_uris,
                "token_endpoint_auth_method": register.auth_method,
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
            });
            if let Some(secret) = registered.client_secret {
                body["client_secret"] = Value::from(secret.expose());
                body["client_secret_expires_at"] = Value::from(0);
            }
            (StatusCode::CREATED, Json(body)).into_response()
        }
        Err(failure) => daemon_failure(&failure),
    }
}

pub(crate) async fn token(app: &App, peer: Option<SocketAddr>, request: Request) -> Response {
    let client = app.client_ip(request.headers(), peer);
    if let Err(retry_after) = app.limits.token.check(&client) {
        return too_many(retry_after);
    }
    if !has_content_type(request.headers(), "application/x-www-form-urlencoded") {
        return invalid_request("Content-Type must be application/x-www-form-urlencoded.");
    }
    let basic = match basic_credentials(request.headers()) {
        Ok(basic) => basic,
        Err(()) => return bad_basic(),
    };
    let body = match read_body(request.into_body(), BODY_LIMIT).await {
        Ok(body) => body,
        Err(status) => return status.into_response(),
    };
    let Some(mut form) = std::str::from_utf8(&body).ok().and_then(parse_form) else {
        return invalid_request("Malformed or repeated parameter.");
    };

    let (client_id, client_secret) = match basic {
        Some((id, secret)) => {
            // One way of authenticating per request (RFC 6749 section 2.3).
            if form.contains_key("client_secret")
                || form.get("client_id").is_some_and(|other| *other != id)
            {
                return invalid_request("Conflicting client credentials.");
            }
            (id, Some(secret))
        }
        None => match form.remove("client_id") {
            Some(id) => (id, form.remove("client_secret")),
            None => return invalid_request("client_id is required."),
        },
    };
    let Some(grant_type) = form.remove("grant_type") else {
        return invalid_request("grant_type is required.");
    };
    let token = TokenRequest {
        grant_type,
        code: form.remove("code").map(Secret::new),
        redirect_uri: form.remove("redirect_uri"),
        code_verifier: form.remove("code_verifier").map(Secret::new),
        refresh_token: form.remove("refresh_token").map(Secret::new),
        client_id,
        client_secret: client_secret.map(Secret::new),
        resource: form.remove("resource"),
    };
    match app.daemon.token(&token).await {
        Ok(issued) => {
            let mut response = Json(json!({
                "access_token": issued.access_token.expose(),
                "token_type": issued.token_type,
                "expires_in": issued.expires_in,
                "refresh_token": issued.refresh_token.expose(),
                "scope": issued.scope,
            }))
            .into_response();
            response
                .headers_mut()
                .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
            response
        }
        Err(failure) => daemon_failure(&failure),
    }
}

/// `application/x-www-form-urlencoded`, also used for query strings. `None` when
/// a name repeats or the text does not decode: such a request is refused rather
/// than read one way here and another way elsewhere.
pub(crate) fn parse_form(input: &str) -> Option<HashMap<String, String>> {
    let mut form = HashMap::new();
    for pair in input.split('&').filter(|pair| !pair.is_empty()) {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        if form
            .insert(form_decode(name)?, form_decode(value)?)
            .is_some()
        {
            return None;
        }
    }
    Some(form)
}

fn form_decode(input: &str) -> Option<String> {
    let spaced = input.replace('+', " ");
    percent_decode_str(&spaced)
        .decode_utf8()
        .ok()
        .map(std::borrow::Cow::into_owned)
}

/// `Authorization: Basic` as `(client_id, client_secret)`; `Ok(None)` without the
/// header, `Err` when it is there but unusable.
fn basic_credentials(headers: &axum::http::HeaderMap) -> Result<Option<(String, String)>, ()> {
    if !headers.contains_key(header::AUTHORIZATION) {
        return Ok(None);
    }
    let value = single_header(headers, header::AUTHORIZATION).ok_or(())?;
    let (scheme, encoded) = value.split_once(' ').ok_or(())?;
    if !scheme.eq_ignore_ascii_case("basic") {
        return Err(());
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|_| ())?;
    let decoded = String::from_utf8(decoded).map_err(|_| ())?;
    let (id, secret) = decoded.split_once(':').ok_or(())?;
    Ok(Some((
        form_decode(id).ok_or(())?,
        form_decode(secret).ok_or(())?,
    )))
}

fn bad_basic() -> Response {
    let mut response = error(
        StatusCode::UNAUTHORIZED,
        "invalid_client",
        "Malformed client credentials.",
    );
    response
        .headers_mut()
        .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Basic"));
    response
}

pub(crate) fn error(status: StatusCode, code: &str, description: &str) -> Response {
    (
        status,
        Json(json!({ "error": code, "error_description": description })),
    )
        .into_response()
}

fn invalid_request(description: &str) -> Response {
    error(StatusCode::BAD_REQUEST, "invalid_request", description)
}

pub(crate) fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "server_error",
        "vibe-station is not available. Try again shortly.",
    )
}

pub(crate) fn too_many(retry_after: u64) -> Response {
    let mut response = error(
        StatusCode::TOO_MANY_REQUESTS,
        "temporarily_unavailable",
        "Too many requests. Try again shortly.",
    );
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(retry_after));
    response
}

/// The same table as `oauth_failure` in the daemon's `mcp/internal_routes.rs`.
pub(crate) fn oauth_status(error: &OAuthError) -> StatusCode {
    match error.error.as_str() {
        "invalid_client" => StatusCode::UNAUTHORIZED,
        "temporarily_unavailable" => StatusCode::TOO_MANY_REQUESTS,
        "server_error" => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::BAD_REQUEST,
    }
}

fn daemon_failure(failure: &DaemonError) -> Response {
    match failure {
        DaemonError::OAuth(e) => error(oauth_status(e), &e.error, &e.error_description),
        DaemonError::Unavailable | DaemonError::Inactive => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_form;

    #[test]
    fn form_decodes_and_refuses_repeats() {
        let form = parse_form("a=x+y%26z&b=&c").unwrap();
        assert_eq!(form["a"], "x y&z");
        assert_eq!(form["b"], "");
        assert_eq!(form["c"], "");
        assert!(parse_form("client_id=a&client_id=b").is_none());
        assert!(parse_form("a=%ff").is_none());
    }
}
