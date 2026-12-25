//! Per-target cookie jar of the dev proxy, and the cookie names it never
//! forwards.

use std::sync::Mutex;
use std::time::SystemTime;

/// Prefix of the listener's own auth cookie, suffixed with its port because
/// cookies do not distinguish ports.
pub(crate) const AUTH_COOKIE_PREFIX: &str = "vst_browser_auth";

pub(crate) fn auth_cookie_name(port: u16) -> String {
    format!("{AUTH_COOKIE_PREFIX}_{port}")
}

/// Cookies that belong to vibe-station: an app may neither read nor set them.
pub(crate) fn is_banned_cookie(name: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    name == "vst-session" || name.starts_with(AUTH_COOKIE_PREFIX)
}

#[derive(Clone, Debug)]
struct StoredCookie {
    name: String,
    value: String,
    path: String,
    http_only: bool,
}

/// Per-target in-memory cookie jar.
#[derive(Debug, Default)]
pub(crate) struct CookieJar {
    cookies: Mutex<Vec<StoredCookie>>,
}

/// `Expires` in the past. Accepts the `01-Jan-1970` spelling too.
fn is_past(expires: &str) -> bool {
    let expires = expires.trim();
    httpdate::parse_http_date(expires)
        .or_else(|_| httpdate::parse_http_date(&expires.replace('-', " ")))
        .is_ok_and(|at| at <= SystemTime::now())
}

impl CookieJar {
    pub(crate) fn apply_set_cookie(&self, header: &str) {
        let mut parts = header.split(';');
        let Some((name, value)) = parts.next().and_then(|p| p.split_once('=')) else {
            return;
        };
        let name = name.trim().to_string();
        let value = value.trim().to_string();
        if name.is_empty() || is_banned_cookie(&name) {
            return;
        }
        let mut path = "/".to_string();
        let mut http_only = false;
        let mut expired = false;
        let mut max_age = None;
        for attr in parts {
            let (k, v) = attr.split_once('=').unwrap_or((attr, ""));
            match k.trim().to_ascii_lowercase().as_str() {
                "path" if v.trim().starts_with('/') => path = v.trim().to_string(),
                "max-age" => max_age = v.trim().parse::<i64>().ok(),
                "expires" => expired = is_past(v),
                "httponly" => http_only = true,
                _ => {}
            }
        }
        // `Max-Age` wins over `Expires`.
        let delete = value.is_empty() || max_age.map_or(expired, |n| n <= 0);
        let mut jar = self.cookies.lock().unwrap_or_else(|e| e.into_inner());
        jar.retain(|c| !(c.name == name && c.path == path));
        if !delete {
            jar.push(StoredCookie {
                name,
                value,
                path,
                http_only,
            });
        }
    }

    /// Add the jar's cookies to the browser's. A browser value wins (page
    /// script may have set a newer one) unless the jar entry is `HttpOnly`.
    pub(crate) fn merge_into(&self, request_path: &str, cookies: &mut Vec<(String, String)>) {
        let jar = self.cookies.lock().unwrap_or_else(|e| e.into_inner());
        for c in jar.iter().filter(|c| path_matches(request_path, &c.path)) {
            if c.http_only {
                cookies.retain(|(n, _)| n != &c.name);
            } else if cookies.iter().any(|(n, _)| n == &c.name) {
                continue;
            }
            cookies.push((c.name.clone(), c.value.clone()));
        }
    }
}

fn path_matches(request_path: &str, cookie_path: &str) -> bool {
    cookie_path == "/"
        || request_path == cookie_path
        || request_path
            .strip_prefix(cookie_path)
            .is_some_and(|rest| rest.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cookies(jar: &CookieJar, browser: &[(&str, &str)]) -> Vec<(String, String)> {
        let mut out = browser
            .iter()
            .map(|(n, v)| (n.to_string(), v.to_string()))
            .collect();
        jar.merge_into("/", &mut out);
        out
    }

    #[test]
    fn expiry_deletes_and_the_browser_value_wins_unless_http_only() {
        let jar = CookieJar::default();
        jar.apply_set_cookie("theme=old");
        jar.apply_set_cookie("sid=jar; HttpOnly");
        jar.apply_set_cookie("vst-session=x");
        jar.apply_set_cookie("vst_browser_auth_5000=x");
        assert_eq!(
            cookies(&jar, &[("theme", "new"), ("sid", "browser")]),
            vec![
                ("theme".to_string(), "new".to_string()),
                ("sid".to_string(), "jar".to_string())
            ]
        );
        jar.apply_set_cookie("sid=jar; Expires=Thu, 01-Jan-1970 00:00:00 GMT");
        jar.apply_set_cookie("theme=old; Max-Age=0");
        assert_eq!(cookies(&jar, &[]), Vec::new());
    }
}
