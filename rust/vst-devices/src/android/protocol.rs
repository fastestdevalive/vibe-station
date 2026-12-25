//! scrcpy 5.1 wire formats (big endian): control messages and video headers.
//! Ported from zoes-device `android/scrcpy.go` (MIT), checked against scrcpy's
//! `control_msg.c`.

use vst_types::devices::{DeviceButton, TouchPhase};

use crate::backend::Modifiers;

pub const SERVER_VERSION: &str = "5.1";
/// SHA-256 of the vendored server, from the release's `SHA256SUMS.txt`.
#[cfg(test)]
const SERVER_SHA256: &str = "7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739";
pub const SERVER: &[u8] = include_bytes!("../../vendor/scrcpy/scrcpy-server");

/// The dummy byte's successor: device name, NUL padded.
pub const DEVICE_NAME_LEN: usize = 64;
pub const CODEC_H264: u32 = 0x6832_3634;
pub const HEADER_LEN: usize = 12;
const MAX_PACKET: u32 = 32 << 20;
/// scrcpy's virtual finger, injected as a touchscreen (-1 is the mouse).
const FINGER: u64 = u64::MAX - 1;
const ACTION_DOWN: u8 = 0;
const ACTION_UP: u8 = 1;
const ACTION_MOVE: u8 = 2;
/// The client truncates longer text messages.
pub const TEXT_CHUNK: usize = 300;

#[derive(Debug, PartialEq, Eq)]
pub enum Header {
    /// Sent at start and on every resize or rotation; no payload.
    Session {
        width: u32,
        height: u32,
    },
    Media {
        len: usize,
    },
}

pub fn parse_header(h: [u8; HEADER_LEN]) -> Option<Header> {
    let word = |i: usize| u32::from_be_bytes([h[i], h[i + 1], h[i + 2], h[i + 3]]);
    if h[0] & 0x80 != 0 {
        return Some(Header::Session {
            width: word(4),
            height: word(8),
        });
    }
    let len = word(8);
    (len <= MAX_PACKET).then_some(Header::Media { len: len as usize })
}

fn pixel(fraction: f32, size: u32) -> u32 {
    ((fraction.clamp(0.0, 1.0) * size as f32).round() as u32).min(size.saturating_sub(1))
}

/// `position`: x, y in pixels and the screen size they were computed against.
fn position(out: &mut Vec<u8>, x: f32, y: f32, (w, h): (u32, u32)) {
    out.extend(pixel(x, w).to_be_bytes());
    out.extend(pixel(y, h).to_be_bytes());
    out.extend((w as u16).to_be_bytes());
    out.extend((h as u16).to_be_bytes());
}

pub fn touch(phase: TouchPhase, x: f32, y: f32, screen: (u32, u32)) -> Vec<u8> {
    let (action, pressure) = match phase {
        TouchPhase::Down => (ACTION_DOWN, u16::MAX),
        TouchPhase::Move => (ACTION_MOVE, u16::MAX),
        TouchPhase::Up | TouchPhase::Cancel => (ACTION_UP, 0),
    };
    let mut b = vec![2, action];
    b.extend(FINGER.to_be_bytes());
    position(&mut b, x, y, screen);
    b.extend(pressure.to_be_bytes());
    b.extend([0; 8]); // action button, buttons
    b
}

/// `ticks` of the wheel; positive scrolls right and up.
pub fn scroll(x: f32, y: f32, screen: (u32, u32), ticks_x: f32, ticks_y: f32) -> Vec<u8> {
    let fixed = |v: f32| ((v / 16.0).clamp(-1.0, 1.0) * 32768.0).min(32767.0) as i16;
    let mut b = vec![3];
    position(&mut b, x, y, screen);
    b.extend(fixed(ticks_x).to_be_bytes());
    b.extend(fixed(ticks_y).to_be_bytes());
    b.extend([0; 4]); // buttons
    b
}

pub fn meta_state(m: Modifiers) -> u32 {
    // Android's generic bit plus the left key's.
    [
        (m.shift, 0x41),
        (m.alt, 0x12),
        (m.ctrl, 0x3000),
        (m.meta, 0x30000),
    ]
    .iter()
    .filter(|(held, _)| *held)
    .fold(0, |acc, (_, bits)| acc | bits)
}

/// A key going down and back up.
pub fn key(code: u32, meta: u32) -> Vec<u8> {
    let mut b = Vec::with_capacity(28);
    for action in [ACTION_DOWN, ACTION_UP] {
        b.extend([0, action]);
        b.extend(code.to_be_bytes());
        b.extend([0; 4]); // repeat
        b.extend(meta.to_be_bytes());
    }
    b
}

pub fn button_keycode(button: DeviceButton) -> u32 {
    match button {
        DeviceButton::Home => 3,
        DeviceButton::Back => 4,
        DeviceButton::VolumeUp => 24,
        DeviceButton::VolumeDown => 25,
        DeviceButton::Power => 26,
        DeviceButton::Recents => 187,
    }
}

/// `INJECT_TEXT`; only for text the device's key map can produce (ASCII).
pub fn text(chunk: &str) -> Vec<u8> {
    let mut b = vec![1];
    b.extend((chunk.len() as u32).to_be_bytes());
    b.extend(chunk.as_bytes());
    b
}

/// `SET_CLIPBOARD` with paste, for anything else. The clipboard keeps the text.
pub fn paste(value: &str) -> Vec<u8> {
    let mut b = vec![9];
    b.extend(0u64.to_be_bytes()); // sequence: no acknowledgement
    b.push(1); // paste
    b.extend((value.len() as u32).to_be_bytes());
    b.extend(value.as_bytes());
    b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn touch_down_bytes() {
        let got = touch(TouchPhase::Down, 0.5, 1.0, (1080, 2400));
        let want = [
            2, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe, 0, 0, 0x02, 0x1c, 0, 0, 0x09,
            0x5f, 0x04, 0x38, 0x09, 0x60, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0,
        ];
        assert_eq!(got, want);
    }

    #[test]
    fn scroll_key_and_text_shapes() {
        let s = scroll(0.0, 0.0, (100, 100), 0.0, -16.0);
        assert_eq!(s.len(), 21);
        assert_eq!(&s[13..17], &[0, 0, 0x80, 0]);
        assert_eq!(key(4, 0).len(), 28);
        assert_eq!(text("hi"), [1, 0, 0, 0, 2, b'h', b'i']);
        assert_eq!(paste("é")[9..], [1, 0, 0, 0, 2, 0xc3, 0xa9]);
    }

    #[test]
    fn headers() {
        let mut h = [0; 12];
        h[0] = 0x80;
        h[6] = 4;
        h[10] = 8;
        assert_eq!(
            parse_header(h),
            Some(Header::Session {
                width: 1024,
                height: 2048
            })
        );
        let media = [0x20, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0];
        assert_eq!(parse_header(media), Some(Header::Media { len: 256 }));
        assert_eq!(parse_header([0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0, 0, 0]), None);
    }

    #[test]
    fn vendored_server_is_the_released_file() {
        use sha2::{Digest, Sha256};
        assert_eq!(hex::encode(Sha256::digest(SERVER)), SERVER_SHA256);
    }
}
