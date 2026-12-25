//! Bridge injection shared by the report and dev listeners: where the scripts
//! go, the globals they read, and the report charset.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::sync::Mutex;

const BRIDGE_JS: &str = include_str!("../assets/bridge.js");

/// Origins of the desktop webviews, always allowed to frame a target.
const DESKTOP_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];
/// Bound on the parent origins one target remembers.
const MAX_PARENT_ORIGINS: usize = 64;

/// The vibe-station UI origins that may control and read one target's pages.
#[derive(Debug, Default)]
pub(crate) struct ParentOrigins(Mutex<BTreeSet<String>>);

impl ParentOrigins {
    pub(crate) fn new(daemon_port: Option<u16>, client_host: &str) -> Self {
        let origins = Self::default();
        for origin in DESKTOP_ORIGINS {
            origins.add(origin);
        }
        origins.add_daemon_origins(daemon_port, client_host);
        origins
    }

    pub(crate) fn add_daemon_origins(&self, daemon_port: Option<u16>, client_host: &str) {
        let Some(port) = daemon_port else { return };
        let client_host = if client_host.contains(':') && !client_host.starts_with('[') {
            format!("[{client_host}]")
        } else {
            client_host.to_string()
        };
        for host in ["localhost", "127.0.0.1", "[::1]", client_host.as_str()] {
            self.add(&format!("http://{host}:{port}"));
        }
    }

    pub(crate) fn add(&self, origin: &str) {
        let origin = origin.trim().trim_end_matches('/').to_ascii_lowercase();
        let mut set = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !origin.is_empty() && origin != "null" && set.len() < MAX_PARENT_ORIGINS {
            set.insert(origin);
        }
    }

    pub(crate) fn list(&self) -> Vec<String> {
        let set = self.0.lock().unwrap_or_else(|e| e.into_inner());
        set.iter().cloned().collect()
    }
}

/// JSON for an inline script: `<` is escaped so no value can close the tag.
fn script_json(value: serde_json::Value) -> String {
    value.to_string().replace('<', "\\u003c")
}

/// Whether a request loads a document, the only thing that gets the bridge: a
/// `fetch`/XHR fragment (HTMX, Turbo) passes through unchanged. Browsers that
/// send no `Sec-Fetch-Dest` count as a document.
pub(crate) fn wants_bridge(headers: &hyper::HeaderMap) -> bool {
    headers.get("sec-fetch-dest").map_or(true, |dest| {
        matches!(dest.as_bytes(), b"document" | b"iframe" | b"frame")
    })
}

/// Insert the globals, the doc id and the bridge as the first things the page
/// runs. The page's own bytes are unchanged.
pub(crate) fn inject_bridge(
    html: &[u8],
    doc_id: &str,
    parent_origins: &[String],
    target_origin: Option<&str>,
    nonce: Option<&str>,
) -> Vec<u8> {
    let nonce = nonce.map_or_else(String::new, |n| format!(" nonce=\"{n}\""));
    // docId is a UUID (hex + dashes), so it is safe in an attribute.
    let snippet = format!(
        "<script{nonce}>window.__VST_DOC_ID__={};window.__VST_PARENT_ORIGINS__={};window.__VST_TARGET_ORIGIN__={};</script>\n\
         <meta name=\"vst-doc-id\" content=\"{doc_id}\">\n\
         <script{nonce} data-vst-bridge>\n{BRIDGE_JS}\n</script>\n",
        script_json(doc_id.into()),
        script_json(parent_origins.into()),
        script_json(target_origin.into()),
    );
    let pos = insertion_offset(html);
    let mut out = Vec::with_capacity(html.len() + snippet.len());
    out.extend_from_slice(&html[..pos]);
    out.extend_from_slice(snippet.as_bytes());
    out.extend_from_slice(&html[pos..]);
    out
}

fn starts_with_ci(haystack: &[u8], needle: &str) -> bool {
    haystack
        .get(..needle.len())
        .is_some_and(|h| h.eq_ignore_ascii_case(needle.as_bytes()))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Length of the tag at the start of `html` (through its `>`), skipping `>`
/// inside quoted attribute values.
fn tag_len(html: &[u8]) -> Option<usize> {
    let mut quote = None;
    let mut after_equals = false;
    for (i, &b) in html.iter().enumerate() {
        match quote {
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None if b == b'>' => return Some(i + 1),
            None if after_equals && (b == b'"' || b == b'\'') => quote = Some(b),
            None => {}
        }
        if !b.is_ascii_whitespace() {
            after_equals = b == b'=';
        }
    }
    None
}

fn is_tag(html: &[u8], open: &str) -> bool {
    starts_with_ci(html, open)
        && html
            .get(open.len())
            .is_some_and(|&b| b.is_ascii_whitespace() || b == b'>' || b == b'/')
}

/// After `<head …>`, else after `<html …>` or the doctype, else at the start
/// (after a BOM). Never before a doctype.
fn insertion_offset(html: &[u8]) -> usize {
    let mut pos = if html.starts_with(&[0xEF, 0xBB, 0xBF]) {
        3
    } else {
        0
    };
    let mut insert = pos;
    loop {
        let rest = &html[pos..];
        let spaces = rest.iter().take_while(|b| b.is_ascii_whitespace()).count();
        if spaces > 0 {
            pos += spaces;
        } else if rest.starts_with(b"<!--") {
            // `<!-->` is a complete comment, so the search starts at the dashes.
            let Some(end) = find(&rest[2..], b"-->") else {
                break;
            };
            pos += 2 + end + 3;
        } else if rest.starts_with(b"<?") || starts_with_ci(rest, "<!doctype") {
            let Some(len) = tag_len(rest) else { break };
            pos += len;
            insert = pos;
        } else if is_tag(rest, "<html") || is_tag(rest, "<head") {
            let Some(len) = tag_len(rest) else { break };
            pos += len;
            insert = pos;
            if is_tag(rest, "<head") {
                break;
            }
        } else {
            break;
        }
    }
    insert
}

/// Labels a `<meta>` may declare (a subset of the WHATWG encoding labels).
const KNOWN_CHARSETS: &[&str] = &[
    "utf-8",
    "us-ascii",
    "iso-8859-1",
    "iso-8859-2",
    "iso-8859-3",
    "iso-8859-4",
    "iso-8859-5",
    "iso-8859-6",
    "iso-8859-7",
    "iso-8859-8",
    "iso-8859-10",
    "iso-8859-13",
    "iso-8859-14",
    "iso-8859-15",
    "iso-8859-16",
    "windows-874",
    "windows-1250",
    "windows-1251",
    "windows-1252",
    "windows-1253",
    "windows-1254",
    "windows-1255",
    "windows-1256",
    "windows-1257",
    "windows-1258",
    "shift_jis",
    "euc-jp",
    "iso-2022-jp",
    "euc-kr",
    "gb2312",
    "gbk",
    "gb18030",
    "big5",
    "koi8-r",
    "koi8-u",
    "macintosh",
];

fn meta_charset(head: &[u8]) -> Option<&'static str> {
    let text = String::from_utf8_lossy(&head[..head.len().min(1024)]).to_ascii_lowercase();
    text.split("<meta").skip(1).find_map(|meta| {
        let tag = meta.split('>').next()?;
        let value = tag
            .split_once("charset")?
            .1
            .trim_start()
            .strip_prefix('=')?;
        let value = value.trim_start().trim_start_matches(['"', '\'']);
        let label = value
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            .next()?;
        // A meta cannot really declare UTF-16; browsers read it as UTF-8.
        if label.starts_with("utf-16") {
            return Some("utf-8");
        }
        KNOWN_CHARSETS.iter().find(|k| **k == label).copied()
    })
}

/// The charset of a report file, converting BOM-marked UTF-16 to UTF-8.
pub(crate) fn report_charset(bytes: &[u8]) -> (Cow<'_, [u8]>, &'static str) {
    let utf16 = match bytes {
        [0xFF, 0xFE, rest @ ..] => Some((rest, u16::from_le_bytes as fn([u8; 2]) -> u16)),
        [0xFE, 0xFF, rest @ ..] => Some((rest, u16::from_be_bytes as fn([u8; 2]) -> u16)),
        _ => None,
    };
    if let Some((rest, unit)) = utf16 {
        let units = rest.chunks_exact(2).map(|c| unit([c[0], c[1]]));
        let text: String = char::decode_utf16(units)
            .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect();
        return (Cow::Owned(text.into_bytes()), "utf-8");
    }
    let label = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        "utf-8"
    } else {
        meta_charset(bytes).unwrap_or("utf-8")
    };
    (Cow::Borrowed(bytes), label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inserts_first_in_head_without_passing_the_doctype_or_entering_content() {
        // `|` marks where the scripts must land.
        for case in [
            "<!DOCTYPE html><!-- <head> --><html lang=en><head>|<title>t</title></head></html>",
            "<html><head data-x=\">\">|<meta charset=utf-8></head></html>",
            "<!doctype html>\n<html class='a>b'>|\n<body>x</body></html>",
            "<!DOCTYPE html>|\n<p>no head, no closing body</p>",
            "<html><head>|<script>var s = \"</body>\";</script></head><body></body></html>",
            "|<header>not a head</header>",
            "<!--><html><head>|</head>",
        ] {
            let at = case.find('|').expect("marker");
            let html = case.replacen('|', "", 1);
            assert_eq!(insertion_offset(html.as_bytes()), at, "{case}");
        }
    }

    #[test]
    fn globals_cannot_close_their_script() {
        let out = inject_bridge(b"<p>", "d1", &["http://a</script>".into()], None, None);
        let text = String::from_utf8(out).expect("utf8");
        assert!(text.contains("\\u003c/script>"));
        assert!(text.contains("window.__VST_TARGET_ORIGIN__=null;"));
    }

    #[test]
    fn report_charset_comes_from_bom_then_meta() {
        let (_, label) = report_charset(b"<meta charset=\"windows-1252\"><p>\xe9</p>");
        assert_eq!(label, "windows-1252");
        let (bytes, label) = report_charset(b"\xff\xfe<\0p\0>\0");
        assert_eq!((bytes.as_ref(), label), (&b"<p>"[..], "utf-8"));
        assert_eq!(report_charset(b"<p>").1, "utf-8");
    }
}
