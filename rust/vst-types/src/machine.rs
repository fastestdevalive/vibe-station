//! Machine (daemon host) and client (paired device) identity wire types.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

/// Longest identity string kept, in characters.
pub const MAX_TEXT_CHARS: usize = 64;

/// Strips control and bidi characters, trims, and truncates to
/// [`MAX_TEXT_CHARS`]. May return an empty string. Callers that must reject
/// over-long user input check the length before calling this.
pub fn clean_text(input: &str) -> String {
    let stripped: String = input
        .chars()
        .filter(|&c| !c.is_control() && !is_bidi_control(c))
        .collect();
    let capped: String = stripped.trim().chars().take(MAX_TEXT_CHARS).collect();
    capped.trim_end().to_string()
}

fn is_bidi_control(c: char) -> bool {
    matches!(
        c,
        '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    )
}

/// What sort of computer the daemon runs on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MachineKind {
    Mini,
    Studio,
    Laptop,
    Imac,
    Tower,
    Server,
    Cloud,
    Pi,
    #[default]
    #[serde(other)]
    Unknown,
}

impl MachineKind {
    /// Every kind, in declaration order.
    pub const ALL: [Self; 9] = [
        Self::Mini,
        Self::Studio,
        Self::Laptop,
        Self::Imac,
        Self::Tower,
        Self::Server,
        Self::Cloud,
        Self::Pi,
        Self::Unknown,
    ];

    /// The wire name, the same as the serde form.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mini => "mini",
            Self::Studio => "studio",
            Self::Laptop => "laptop",
            Self::Imac => "imac",
            Self::Tower => "tower",
            Self::Server => "server",
            Self::Cloud => "cloud",
            Self::Pi => "pi",
            Self::Unknown => "unknown",
        }
    }
}

/// Whether a value was probed or set by the user.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueSource {
    Detected,
    User,
}

/// The daemon's machine identity, with user overrides applied.
#[skip_serializing_none]
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub name_source: ValueSource,
    pub kind: MachineKind,
    pub kind_source: ValueSource,
    pub model: Option<String>,
    pub os: String,
    pub os_version: String,
    pub arch: String,
}

impl std::fmt::Debug for Machine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The name can hold a person's name.
        f.debug_struct("Machine")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("os", &self.os)
            .finish_non_exhaustive()
    }
}

/// `PATCH /machine` request body. Absent keeps a value; `null` or an empty
/// string clears the override. `kind` is a string so a bad one can be a 400.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchMachineBody {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "::serde_with::rust::double_option"
    )]
    pub name: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "::serde_with::rust::double_option"
    )]
    pub kind: Option<Option<String>>,
}

impl std::fmt::Debug for PatchMachineBody {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PatchMachineBody").finish_non_exhaustive()
    }
}

/// What sort of client is connected.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientKind {
    Web,
    Desktop,
    IosApp,
    AndroidApp,
    Cli,
    #[default]
    #[serde(other)]
    Unknown,
}

/// What a client says about itself. Untrusted; never used for auth.
#[skip_serializing_none]
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub kind: ClientKind,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub os: Option<String>,
    #[serde(default)]
    pub app_version: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
}

impl std::fmt::Debug for ClientInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClientInfo")
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_text_strips_trims_and_caps_by_chars() {
        assert_eq!(clean_text("  a\u{202E}b\n\u{2066}c  "), "abc");
        assert_eq!(clean_text(&"é".repeat(70)).chars().count(), MAX_TEXT_CHARS);
        assert_eq!(clean_text("\u{200F} "), "");
    }
}
