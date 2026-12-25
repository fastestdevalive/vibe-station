//! Quoting for the device shell, and URL validation. Every dynamic value in an
//! `adb shell` script goes through [`quote`].

use crate::error::{DeviceError, Result};

/// Single-quotes `value` for a POSIX shell.
pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

const MAX_URL: usize = 2000;
/// Schemes that run script, read the device's files or start an arbitrary
/// component. Apps' own schemes stay open.
const REFUSED_SCHEMES: [&str; 3] = ["javascript", "file", "intent"];

/// A link to open on a device: `scheme:rest`, no spaces or control characters.
pub fn check_url(url: &str) -> Result<()> {
    let valid_scheme = url.split_once(':').is_some_and(|(scheme, rest)| {
        !rest.is_empty()
            && scheme
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
            && !REFUSED_SCHEMES
                .iter()
                .any(|s| scheme.eq_ignore_ascii_case(s))
    });
    if !valid_scheme || url.len() > MAX_URL || url.chars().any(|c| c.is_control() || c == ' ') {
        return Err(DeviceError::Invalid("not a link".into()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoting_survives_quotes_and_metacharacters() {
        assert_eq!(quote("a'b; rm -rf /"), r"'a'\''b; rm -rf /'");
    }

    #[test]
    fn urls_need_a_scheme_and_no_spaces() {
        assert!(check_url("https://example.com/a?b=1").is_ok());
        assert!(check_url("myapp://x").is_ok());
        for bad in [
            "example.com",
            "-e:x y",
            "1x:y",
            "http:",
            "a b://c",
            "x://\n",
            "javascript:alert(1)",
            "FILE:///sdcard/a",
            "intent://x#Intent;end",
        ] {
            assert!(check_url(bad).is_err(), "{bad:?}");
        }
    }
}
