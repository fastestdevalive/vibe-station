//! Best-effort secret redaction for Vibe memory writes (FA §10.16).
//!
//! Pattern-based and best-effort; never a guarantee.

/// Redact common API keys, tokens, and private key blocks from `input`.
#[must_use]
pub fn redact_secrets(input: &str) -> String {
    let mut out = redact_pem_blocks(input);
    for prefix in [
        "sk-ant-",
        "sk-proj-",
        "sk-",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "AKIA",
        "AIza",
    ] {
        out = redact_token_prefix(&out, prefix, 12);
    }
    out = redact_bearer(&out);
    out = redact_kv_secrets(&out);
    out
}

fn redact_pem_blocks(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("-----BEGIN ") {
        out.push_str(&rest[..start]);
        let after_begin = &rest[start..];
        if let Some(end_idx) = after_begin.find("-----END ") {
            let tail = &after_begin[end_idx..];
            if let Some(close) = tail.find("-----") {
                // Skip past the closing `-----` of `-----END ...-----`.
                let after_end_label = &tail[close + 5..];
                if let Some(end_dashes) = after_end_label.find("-----") {
                    out.push_str("[REDACTED]");
                    rest = &after_end_label[end_dashes + 5..];
                    continue;
                }
            }
        }
        out.push_str("[REDACTED]");
        return out;
    }
    out.push_str(rest);
    out
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

fn redact_token_prefix(input: &str, prefix: &str, min_tail: usize) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(prefix) {
        // Ensure prefix starts at a word/delimiter boundary (not mid-identifier).
        let boundary_ok = idx == 0
            || !rest.as_bytes()[idx - 1].is_ascii_alphanumeric()
                && rest.as_bytes()[idx - 1] != b'_';
        if !boundary_ok {
            out.push_str(&rest[..idx + prefix.len()]);
            rest = &rest[idx + prefix.len()..];
            continue;
        }
        let after = &rest[idx + prefix.len()..];
        let tail_len = after
            .as_bytes()
            .iter()
            .take_while(|&&b| is_token_char(b))
            .count();
        if tail_len >= min_tail {
            out.push_str(&rest[..idx]);
            out.push_str("[REDACTED]");
            rest = &after[tail_len..];
        } else {
            out.push_str(&rest[..idx + prefix.len()]);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn redact_bearer(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let needle = "Bearer ";
    while let Some(idx) = rest.find(needle) {
        let after = &rest[idx + needle.len()..];
        let tok_len = after
            .as_bytes()
            .iter()
            .take_while(|&&b| is_token_char(b) || b == b'+' || b == b'/' || b == b'=')
            .count();
        if tok_len >= 12 {
            out.push_str(&rest[..idx + needle.len()]);
            out.push_str("[REDACTED]");
            rest = &after[tok_len..];
        } else {
            out.push_str(&rest[..idx + needle.len()]);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn redact_kv_secrets(input: &str) -> String {
    let mut lines_out = Vec::new();
    for line in input.split('\n') {
        lines_out.push(redact_kv_in_line(line));
    }
    lines_out.join("\n")
}

fn redact_kv_in_line(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    for key in ["password=", "api_key=", "apikey=", "secret=", "token="] {
        if let Some(idx) = lower.find(key) {
            let val_start = idx + key.len();
            let after = &line[val_start..];
            let trimmed = after.trim_start();
            if trimmed.starts_with("[REDACTED]") || trimmed.is_empty() {
                continue;
            }
            let val_len = after
                .bytes()
                .take_while(|&b| !b.is_ascii_whitespace() && b != b'"' && b != b'\'')
                .count();
            if val_len >= 6 {
                let mut res = String::with_capacity(line.len());
                res.push_str(&line[..val_start]);
                res.push_str("[REDACTED]");
                res.push_str(&after[val_len..]);
                return res;
            }
        }
    }
    line.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_api_keys_and_bearer_and_pem() {
        let s = "Use sk-ant-api03-abcdef1234567890 and ghp_1234567890abcdef and Bearer eyJhbGciOiJIUzI1NiJ9.abc";
        let r = redact_secrets(s);
        assert!(!r.contains("abcdef1234567890"));
        assert!(!r.contains("1234567890abcdef"));
        assert!(!r.contains("eyJhbGci"));
        assert!(r.contains("[REDACTED]"));

        let pem = "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----\nafter";
        let rp = redact_secrets(pem);
        assert_eq!(rp, "before\n[REDACTED]\nafter");

        let prose = "This Vibe helps with Rust architecture and token counting.";
        assert_eq!(redact_secrets(prose), prose);
    }
}
