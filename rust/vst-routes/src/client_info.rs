//! Pure parsing of what a connecting client says about itself. Every input is
//! untrusted and is never used for auth. None is logged, except the
//! `User-Agent` in the debug line for a pairing request.
//!
//! Two encodings, one parser: structured
//! `kind=ios_app; name=…; model=…; os=…; version=…; clientId=…` (each value
//! percent-encoded) and bare `ios` / `android` (the shipped apps), with the
//! version sent next to it.

use vst_types::{clean_text, ClientInfo, ClientKind};

/// Longest `X-VST-Client` / `?client=` value read, in bytes.
const MAX_CLIENT_BYTES: usize = 512;

/// The raw values a request carried.
#[derive(Clone, Copy, Default)]
pub struct ClientHints<'a> {
    /// `X-VST-Client`
    pub header: Option<&'a str>,
    /// `X-VST-Client-Version`
    pub header_version: Option<&'a str>,
    /// `?client=`
    pub query: Option<&'a str>,
    /// `?clientVersion=`
    pub query_version: Option<&'a str>,
    pub user_agent: Option<&'a str>,
}

impl std::fmt::Debug for ClientHints<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClientHints").finish_non_exhaustive()
    }
}

/// The client named by the header or query only (never the User-Agent). A
/// non-empty header wins over the query.
pub fn explicit_client(h: &ClientHints<'_>) -> Option<ClientInfo> {
    let present = |v: &&str| !v.trim().is_empty();
    if let Some(header) = h.header.filter(present) {
        return parse_client(header, h.header_version);
    }
    parse_client(h.query.filter(present)?, h.query_version)
}

fn parse_client(raw: &str, version: Option<&str>) -> Option<ClientInfo> {
    let mut end = raw.len().min(MAX_CLIENT_BYTES);
    while !raw.is_char_boundary(end) {
        end -= 1;
    }
    let mut value = raw[..end].trim().to_string();
    // A query value that was not URL-decoded yet (`kind%3Ddesktop`).
    if !value.contains('=') && value.to_ascii_lowercase().contains("%3d") {
        value = percent_decode(&value);
    }

    let mut info = ClientInfo::default();
    if value.contains('=') {
        for pair in value.split(';') {
            let Some((key, val)) = pair.split_once('=') else {
                continue;
            };
            let val = clean(&percent_decode(val.trim()));
            match key.trim() {
                "kind" => info.kind = val.as_deref().map(parse_kind).unwrap_or_default(),
                "name" => info.name = val,
                "model" => info.model = val,
                "os" => info.os = val,
                "version" => info.app_version = val,
                "clientId" => info.client_id = val,
                _ => {}
            }
        }
    } else {
        info.kind = parse_kind(&value);
    }
    if info.kind == ClientKind::Unknown {
        return None;
    }
    info.app_version = info.app_version.or_else(|| version.and_then(clean));
    Some(info)
}

fn parse_kind(s: &str) -> ClientKind {
    match s {
        "ios" | "ios_app" => ClientKind::IosApp,
        "android" | "android_app" => ClientKind::AndroidApp,
        "web" => ClientKind::Web,
        "desktop" => ClientKind::Desktop,
        "cli" => ClientKind::Cli,
        _ => ClientKind::Unknown,
    }
}

fn clean(s: &str) -> Option<String> {
    Some(clean_text(s)).filter(|c| !c.is_empty())
}

/// Decodes `%XX`; a malformed escape is kept as written. `+` is literal.
fn percent_decode(s: &str) -> String {
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A guess from the User-Agent.
pub fn client_from_user_agent(ua: &str) -> ClientInfo {
    let has = |needle: &str| ua.contains(needle);
    let app = |kind, os: &str| ClientInfo {
        kind,
        os: Some(os.to_string()),
        ..ClientInfo::default()
    };
    if has("CFNetwork") || has("Darwin/") {
        return app(ClientKind::IosApp, "iOS");
    }
    if has("okhttp") {
        return app(ClientKind::AndroidApp, "Android");
    }

    // Order matters: Edge and Chrome also claim to be Safari.
    let browser = if has("Edg/") || has("EdgA/") || has("EdgiOS/") || has("Edge/") {
        Some("Edge")
    } else if has("Chrome/") || has("CriOS/") {
        Some("Chrome")
    } else if has("Firefox/") || has("FxiOS/") {
        Some("Firefox")
    } else if has("Safari/") {
        Some("Safari")
    } else {
        None
    };
    // Order matters: iOS says "like Mac OS X", Android says "Linux".
    let device = if has("iPhone") {
        Some(("iPhone", "iOS"))
    } else if has("iPad") {
        Some(("iPad", "iPadOS"))
    } else if has("Android") {
        Some(("Android", "Android"))
    } else if has("Macintosh") {
        Some(("Mac", "macOS"))
    } else if has("Windows") {
        Some(("Windows", "Windows"))
    } else if has("Linux") {
        Some(("Linux", "Linux"))
    } else {
        None
    };
    let name = match (browser, device) {
        (Some(b), Some((d, _))) => Some(format!("{b} on {d}")),
        (Some(b), None) => Some(b.to_string()),
        (None, Some((d, _))) => Some(d.to_string()),
        (None, None) => None,
    };
    ClientInfo {
        kind: ClientKind::Web,
        name,
        model: android_model(ua),
        os: device.map(|(_, os)| os.to_string()),
        ..ClientInfo::default()
    }
}

/// `Pixel 7` from `(Linux; Android 13; Pixel 7 Build/…)`. Reduced User-Agents
/// send a one-letter placeholder, which is dropped.
fn android_model(ua: &str) -> Option<String> {
    let rest = &ua[ua.find("Android")?..];
    let rest = &rest[..rest.find(')')?];
    let part = rest.split(';').nth(1)?;
    let part = part.split(" Build/").next().unwrap_or(part).trim();
    // Firefox puts `rv:…` where the model would be.
    clean(part).filter(|m| m.len() > 2 && !m.starts_with("rv:"))
}

/// Display name for a client with no user label.
pub fn default_name(info: &ClientInfo) -> String {
    if let Some(name) = info.name.as_deref().filter(|n| !n.is_empty()) {
        return name.to_string();
    }
    if let Some(model) = info.model.as_deref().filter(|m| !m.is_empty()) {
        // Apple identifiers (`iPhone16,1`) read as the product family.
        let family = model.split(|c: char| c.is_ascii_digit()).next();
        return match family {
            Some(f @ ("iPhone" | "iPad")) if model.contains(',') => f.to_string(),
            _ => model.to_string(),
        };
    }
    match info.kind {
        ClientKind::IosApp => "iOS app",
        ClientKind::AndroidApp => "Android app",
        ClientKind::Desktop => "Desktop app",
        ClientKind::Cli => "vst CLI",
        ClientKind::Web | ClientKind::Unknown => "Browser",
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_header_query_and_user_agent() {
        use ClientKind::{AndroidApp, Desktop, IosApp, Web};
        let none = ClientHints::default();
        let header = |header, header_version| ClientHints {
            header: Some(header),
            header_version,
            ..none
        };
        let query = |query, query_version| ClientHints {
            query: Some(query),
            query_version,
            ..none
        };
        let ua = |user_agent| ClientHints {
            user_agent: Some(user_agent),
            ..none
        };

        // (input, kind, display name, os, app version, explicit)
        let cases = [
            (header("android", Some("0.0.13")), AndroidApp, "Android app", None, Some("0.0.13"), true),
            (header("ios", Some("0.0.13")), IosApp, "iOS app", None, Some("0.0.13"), true),
            (query("ios", Some("0.0.13")), IosApp, "iOS app", None, Some("0.0.13"), true),
            (
                header("kind=ios_app; name=Zo%C3%AB%E2%80%99s%20phone; model=iPhone16%2C1; os=iOS; version=1.2; extra=1", None),
                IosApp,
                "Zoë’s phone",
                Some("iOS"),
                Some("1.2"),
                true,
            ),
            (header("kind=ios_app; model=iPhone16%2C1", None), IosApp, "iPhone", None, None, true),
            (query("kind%3Ddesktop", None), Desktop, "Desktop app", None, None, true),
            (query("kind=desktop", None), Desktop, "Desktop app", None, None, true),
            (ua("ktor-client"), Web, "Browser", None, None, false),
            (
                ua("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"),
                Web,
                "Safari on iPhone",
                Some("iOS"),
                None,
                false,
            ),
            (
                ua("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"),
                Web,
                "Chrome on Mac",
                Some("macOS"),
                None,
                false,
            ),
            (ua("vibe/13 CFNetwork/1490.0.4 Darwin/23.2.0"), IosApp, "iOS app", Some("iOS"), None, false),
            (ua("okhttp/4.12.0"), AndroidApp, "Android app", Some("Android"), None, false),
        ];

        for (i, (hints, kind, name, os, version, explicit)) in cases.into_iter().enumerate() {
            let parsed = explicit_client(&hints);
            assert_eq!(parsed.is_some(), explicit, "case {i}");
            let info = parsed
                .unwrap_or_else(|| client_from_user_agent(hints.user_agent.unwrap_or_default()));
            assert_eq!(info.kind, kind, "case {i}");
            assert_eq!(default_name(&info), name, "case {i}");
            assert_eq!(info.os.as_deref(), os, "case {i}");
            assert_eq!(info.app_version.as_deref(), version, "case {i}");
        }
    }
}
