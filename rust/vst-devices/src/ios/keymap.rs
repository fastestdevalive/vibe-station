//! HID usages (keyboard page 0x07). Ported from zoes-device `ios/keys.go` and
//! `ios/keyboard.go` (MIT).

pub const LEFT_CTRL: u64 = 0xe0;
pub const LEFT_SHIFT: u64 = 0xe1;
pub const LEFT_ALT: u64 = 0xe2;
pub const LEFT_META: u64 = 0xe3;
pub const KEY_V: u64 = 0x19;

const UNSHIFTED: &str = "1234567890\n\x1b\x08\t -=[]\\;'`,./";
const SHIFTED: &str = "!@#$%^&*()\n\x1b\x08\t _+{}|:\"~<>?";
const CODES: [u64; 26] = [
    0x1e, 0x1f, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x2d,
    0x2e, 0x2f, 0x30, 0x31, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38,
];

/// `(usage, shift)` of a character on a US keyboard.
pub fn for_char(c: char) -> Option<(u64, bool)> {
    if c.is_ascii_alphabetic() {
        let usage = 0x04 + u64::from(c.to_ascii_lowercase() as u8 - b'a');
        return Some((usage, c.is_ascii_uppercase()));
    }
    let find = |set: &str| set.chars().position(|x| x == c).map(|i| CODES[i]);
    find(UNSHIFTED)
        .map(|u| (u, false))
        .or_else(|| find(SHIFTED).map(|u| (u, true)))
}

/// The usage of a DOM `KeyboardEvent.code`.
pub fn for_code(code: &str) -> Option<u64> {
    if let Some(letter) = code.strip_prefix("Key") {
        return match letter.as_bytes() {
            [c @ b'A'..=b'Z'] => Some(0x04 + u64::from(c - b'A')),
            _ => None,
        };
    }
    if let Some(n) = code
        .strip_prefix("Digit")
        .and_then(|n| n.parse::<u64>().ok())
    {
        return match n {
            0 => Some(0x27),
            1..=9 => Some(0x1d + n),
            _ => None,
        };
    }
    Some(match code {
        "Enter" | "NumpadEnter" => 0x28,
        "Escape" => 0x29,
        "Backspace" => 0x2a,
        "Tab" => 0x2b,
        "Space" => 0x2c,
        "Minus" => 0x2d,
        "Equal" => 0x2e,
        "BracketLeft" => 0x2f,
        "BracketRight" => 0x30,
        "Backslash" => 0x31,
        "Semicolon" => 0x33,
        "Quote" => 0x34,
        "Backquote" => 0x35,
        "Comma" => 0x36,
        "Period" => 0x37,
        "Slash" => 0x38,
        "Home" => 0x4a,
        "PageUp" => 0x4b,
        "Delete" => 0x4c,
        "End" => 0x4d,
        "PageDown" => 0x4e,
        "ArrowRight" => 0x4f,
        "ArrowLeft" => 0x50,
        "ArrowDown" => 0x51,
        "ArrowUp" => 0x52,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_characters_and_codes() {
        assert_eq!(for_char('a'), Some((0x04, false)));
        assert_eq!(for_char('Z'), Some((0x1d, true)));
        assert_eq!(for_char('!'), Some((0x1e, true)));
        assert_eq!(for_char('?'), Some((0x38, true)));
        assert_eq!(for_char('é'), None);
        assert_eq!(for_code("Digit1"), Some(0x1e));
        assert_eq!(for_code("KeyV"), Some(KEY_V));
    }
}
