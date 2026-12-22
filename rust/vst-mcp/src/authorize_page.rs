//! The browser side of `/authorize`: the page with the match code, its status
//! poll and its two static files. Everything from outside is HTML-escaped, and
//! the page loads nothing from anywhere else.

use std::net::SocketAddr;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use vst_types::mcp_internal::{AuthorizeRequest, PollState};

use crate::config::App;
use crate::daemon_client::DaemonError;
use crate::oauth_http::{oauth_status, parse_form, unavailable};

pub(crate) const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
                              connect-src 'self'; frame-ancestors 'none'";

const PAGE: &str = include_str!("../assets/authorize.html");
const ERROR_PAGE: &str = include_str!("../assets/authorize_error.html");
const SCRIPT: &str = include_str!("../assets/authorize.js");
const STYLES: &str = include_str!("../assets/authorize.css");

const RETRY_HINT: &str = "To try again, press Connect in your app.";

pub(crate) fn script() -> Response {
    asset("text/javascript; charset=utf-8", SCRIPT)
}

pub(crate) fn stylesheet() -> Response {
    asset("text/css; charset=utf-8", STYLES)
}

fn asset(content_type: &'static str, body: &'static str) -> Response {
    ([(header::CONTENT_TYPE, content_type)], body).into_response()
}

pub(crate) async fn authorize(app: &App, peer: Option<SocketAddr>, request: Request) -> Response {
    let client_ip = app.client_ip(request.headers(), peer);
    if let Err(retry_after) = app.limits.authorize.check(&client_ip) {
        let mut response = error_page(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a minute.",
        );
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from(retry_after));
        return response;
    }
    let Some(mut query) = parse_form(request.uri().query().unwrap_or_default()) else {
        return error_page(StatusCode::BAD_REQUEST, "The request is malformed.");
    };
    let (Some(client_id), Some(redirect_uri)) =
        (query.remove("client_id"), query.remove("redirect_uri"))
    else {
        return error_page(StatusCode::BAD_REQUEST, "The request is incomplete.");
    };
    // The daemon judges the rest, so that it can answer by redirect when the
    // client and redirect address are good.
    let authorize = AuthorizeRequest {
        client_id,
        redirect_uri,
        state: query.remove("state"),
        code_challenge: query.remove("code_challenge").unwrap_or_default(),
        code_challenge_method: query.remove("code_challenge_method").unwrap_or_default(),
        response_type: query.remove("response_type").unwrap_or_default(),
        resource: query.remove("resource"),
        client_ip,
    };
    match app.daemon.authorize(&authorize).await {
        Ok(pending) => {
            // A duration, so the browser's clock doesn't have to agree with ours.
            let expires_in = seconds_until(pending.expires_at).to_string();
            html(
                StatusCode::OK,
                render(
                    PAGE,
                    &[
                        ("app", &pending.client_name),
                        ("code", &pending.code),
                        ("poll_id", &pending.poll_id),
                        ("expires_in", &expires_in),
                    ],
                ),
            )
        }
        Err(DaemonError::OAuth(error)) => match error.redirect_to.as_deref().and_then(web_url) {
            Some(location) => (StatusCode::FOUND, [(header::LOCATION, location)]).into_response(),
            None => error_page(oauth_status(&error), &error.error_description),
        },
        Err(DaemonError::Unavailable | DaemonError::Inactive) => error_page(
            StatusCode::SERVICE_UNAVAILABLE,
            "vibe-station isn't reachable right now.",
        ),
    }
}

fn seconds_until(unix_secs: i64) -> i64 {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX));
    unix_secs.saturating_sub(now).max(0)
}

/// A redirect target from the daemon: `http(s)` only.
fn web_url(url: &str) -> Option<HeaderValue> {
    if url.starts_with("https://") || url.starts_with("http://") {
        HeaderValue::from_str(url).ok()
    } else {
        None
    }
}

pub(crate) async fn status(app: &App, query: Option<&str>) -> Response {
    let id = parse_form(query.unwrap_or_default()).and_then(|mut q| q.remove("id"));
    // The id becomes part of a daemon path: nothing but a plain token gets there.
    let Some(id) = id.filter(|id| is_poll_id(id)) else {
        return Json(json!({ "status": PollState::Expired })).into_response();
    };
    match app.daemon.authorize_status(&id).await {
        Ok(status) => {
            let mut body = json!({ "status": status.status });
            if let Some(redirect_to) = &status.redirect_to {
                body["redirectTo"] = redirect_to.expose().into();
            }
            Json(body).into_response()
        }
        Err(_) => unavailable(),
    }
}

fn is_poll_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn html(status: StatusCode, body: String) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        body,
    )
        .into_response()
}

fn error_page(status: StatusCode, message: &str) -> Response {
    html(
        status,
        render(ERROR_PAGE, &[("message", message), ("hint", RETRY_HINT)]),
    )
}

/// Replace `{{name}}` with the escaped value, in one pass over the template, so a
/// value that looks like a placeholder stays text.
fn render(template: &str, values: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some((before, after)) = rest.split_once("{{") {
        out.push_str(before);
        let Some((name, tail)) = after.split_once("}}") else {
            out.push_str("{{");
            rest = after;
            continue;
        };
        if let Some((_, value)) = values.iter().find(|(key, _)| *key == name) {
            escape_into(&mut out, value);
        }
        rest = tail;
    }
    out.push_str(rest);
    out
}

fn escape_into(out: &mut String, value: &str) {
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::render;

    #[test]
    fn values_are_escaped_and_never_expanded() {
        let page = render(
            "<b title=\"{{a}}\">{{a}}</b>{{b}}",
            &[("a", "\"><script>{{b}}"), ("b", "ok")],
        );
        let escaped = "&quot;&gt;&lt;script&gt;{{b}}";
        assert_eq!(page, format!("<b title=\"{escaped}\">{escaped}</b>ok"));
    }
}
