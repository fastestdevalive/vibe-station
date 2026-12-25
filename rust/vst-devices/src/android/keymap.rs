//! DOM `KeyboardEvent.code` → Android keycode.

pub(super) fn keycode(code: &str) -> Option<u32> {
    let numbered = |prefix: &str| {
        code.strip_prefix(prefix)
            .and_then(|n| n.parse::<u32>().ok())
    };
    if let Some(letter) = code.strip_prefix("Key") {
        return match letter.as_bytes() {
            [c @ b'A'..=b'Z'] => Some(29 + u32::from(c - b'A')),
            _ => None,
        };
    }
    if let Some(n) = numbered("Digit") {
        return (n < 10).then_some(7 + n);
    }
    if let Some(n) = numbered("Numpad") {
        return (n < 10).then_some(144 + n);
    }
    if let Some(n) = numbered("F") {
        return (1..=12).contains(&n).then(|| 130 + n);
    }
    Some(match code {
        "Enter" => 66,
        "NumpadEnter" => 160,
        "Escape" => 111,
        "Backspace" => 67,
        "Tab" => 61,
        "Space" => 62,
        "Delete" => 112,
        "Home" => 122,
        "End" => 123,
        "PageUp" => 92,
        "PageDown" => 93,
        "ArrowUp" => 19,
        "ArrowDown" => 20,
        "ArrowLeft" => 21,
        "ArrowRight" => 22,
        "Minus" => 69,
        "Equal" => 70,
        "BracketLeft" => 71,
        "BracketRight" => 72,
        "Backslash" => 73,
        "Semicolon" => 74,
        "Quote" => 75,
        "Slash" => 76,
        "Backquote" => 68,
        "Comma" => 55,
        "Period" => 56,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_letters_digits_and_named_keys() {
        assert_eq!(keycode("KeyA"), Some(29));
        assert_eq!(keycode("Digit0"), Some(7));
        assert_eq!(keycode("F1"), Some(131));
        assert_eq!(keycode("Enter"), Some(66));
        assert_eq!(keycode("KeyAB"), None);
        assert_eq!(keycode("Fn"), None);
    }
}
