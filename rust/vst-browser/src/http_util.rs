//! Small request helpers shared by the report listener and the dev proxy.

/// Compare without leaking where two equal-length tokens differ.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

/// A relative `/`-separated path with no empty or dot component.
pub fn is_safe_rel_path(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.starts_with('/')
        && !rel.contains('\0')
        && !rel.contains('\\')
        && rel
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.'))
}

/// Decode a URL path; `+` is a literal. `None` on a bad escape or non-UTF-8.
pub(crate) fn percent_decode_path(input: &str) -> Option<String> {
    percent_decode(input, false)
}

/// Decode a query value, where `+` means a space.
pub(crate) fn percent_decode_query(input: &str) -> Option<String> {
    percent_decode(input, true)
}

fn percent_decode(input: &str, plus_is_space: bool) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else if bytes[i] == b'+' && plus_is_space {
            out.push(b' ');
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unsafe_relative_paths() {
        assert!(!is_safe_rel_path("../x.css"));
        assert!(!is_safe_rel_path(".git/config"));
        assert!(!is_safe_rel_path("a//b.css"));
        assert!(is_safe_rel_path("assets/x.css"));
    }

    #[test]
    fn plus_is_a_space_only_in_a_query() {
        assert_eq!(percent_decode_path("a+b%20c").as_deref(), Some("a+b c"));
        assert_eq!(percent_decode_query("a+b%20c").as_deref(), Some("a b c"));
    }
}
