//! Wire types for Vibes (`/vibes`).

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::domain::CliId;
use crate::PermissionChoice;

/// Canonical set of 72 Vibe icon keys (from Prototype `BOTS`), mirrored in
/// `web-ui/src/api/types.ts`.
pub const VIBE_ICON_KEYS: [&str; 72] = [
    "beep", "bolt", "cyclo", "sprocket", "pip", "dozer", "ziggy", "nova", "grumble", "scholar",
    "tinker", "bucket", "hexa", "oval", "telly", "waver", "rex", "dj", "sunny", "blink", "trio",
    "mono", "nibbles", "tad", "bloop", "crank", "king", "sparky", "wheely", "lumen", "chirp",
    "scout", "ledger", "fizz", "boxer", "pebble", "rusty", "dot", "hums", "quill", "orbit",
    "clank", "gus", "mochi", "tank", "wiggle", "nimbus", "pico", "cubit", "echo", "marvin",
    "poppy", "gizmo", "sage", "rocket", "patch", "bumble", "rook", "zippy", "tock", "wren", "hal",
    "jolly", "fern", "rivet", "mote", "pixel", "brr", "cosmo", "ollie", "plonk", "remy",
];

/// Pre-alignment Vibe icon keys still accepted on read/write for backwards compatibility.
pub const LEGACY_VIBE_ICON_KEYS: &[&str] = &[
    "bot",
    "droid",
    "antenna",
    "visor",
    "spark",
    "orb",
    "gear",
    "compass",
    "telescope",
    "microscope",
    "radar",
    "satellite",
    "planet",
    "comet",
    "star",
    "moon",
    "sun",
    "cloud",
    "wave",
    "flame",
    "leaf",
    "sprout",
    "crystal",
    "prism",
    "cube",
    "hex",
    "spiral",
    "infinity",
    "brain",
    "bulb",
    "book",
    "scroll",
    "pen",
    "brush",
    "palette",
    "music",
    "bell",
    "megaphone",
    "chat",
    "eye",
    "glasses",
    "monocle",
    "mask",
    "crown",
    "shield",
    "sword",
    "wand",
    "key",
    "lock",
    "anchor",
    "lighthouse",
    "hourglass",
    "clock",
    "calendar",
    "map",
    "pin",
    "flag",
    "trophy",
    "medal",
    "gem",
    "coin",
    "puzzle",
    "dice",
    "gamepad",
    "camera",
    "coffee",
    "tea",
    "cat",
    "owl",
];

pub const DEFAULT_VIBE_ICON: &str = VIBE_ICON_KEYS[0];

/// Returns `true` if `key` is one of the 72 allowed Vibe icon keys (or a legacy key).
#[must_use]
pub fn is_valid_vibe_icon(key: &str) -> bool {
    VIBE_ICON_KEYS.contains(&key) || LEGACY_VIBE_ICON_KEYS.contains(&key)
}

/// Canonical serialized Vibe object (`Vibe`).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vibe {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub folder: String,
    pub default_cli: CliId,
    pub default_mode_id: Option<String>,
    pub default_model: Option<String>,
    pub permission_choice: Option<PermissionChoice>,
    pub pinned_at: Option<String>,
    pub created_at: String,
    pub last_activity_at: Option<String>,
    pub chat_count: usize,
    pub needs_you: usize,
    #[serde(default)]
    pub memory_count: usize,
    #[serde(default)]
    pub folder_file_count: usize,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub external_pending: bool,
}

/// `POST /api/vibes` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateVibeBody {
    pub name: String,
    #[serde(default)]
    pub icon: Option<String>,
    pub default_cli: CliId,
    #[serde(default)]
    pub default_mode_id: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
}

/// `PATCH /api/vibes/:id` body.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchVibeBody {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub default_cli: Option<CliId>,
    #[serde(default, with = "::serde_with::rust::double_option")]
    pub default_mode_id: Option<Option<String>>,
    #[serde(default, with = "::serde_with::rust::double_option")]
    pub default_model: Option<Option<String>>,
}

/// `GET /api/vibes/:id/delete-preview` response.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VibeDeletePreview {
    pub chat_count: usize,
    pub running_count: usize,
    pub memory: VibeDeletePreviewMemory,
    pub folder: VibeDeletePreviewFolder,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VibeDeletePreviewMemory {
    pub entries: usize,
    pub topics: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VibeDeletePreviewFolder {
    pub path: String,
    pub file_count: usize,
    pub is_symlink: bool,
}

/// `GET /api/vibes/:id/about` and `PUT /api/vibes/:id/about` response.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VibeAboutResponse {
    pub text: String,
    pub hash: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub external_pending: bool,
}

/// `PUT /api/vibes/:id/about` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutVibeAboutBody {
    pub text: String,
}

/// Single entry in `MEMORY.md`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub entry_id: String,
    pub text: String,
}

/// `POST /api/vibes/:id/memory` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMemoryEntryBody {
    pub text: String,
}

/// `PATCH /api/vibes/:id/memory/:entryId` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchMemoryEntryBody {
    pub text: String,
}

/// Topic summary item in `GET /api/vibes/:id/topics`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VibeTopicSummary {
    pub name: String,
    pub first_line: String,
}

/// `GET /api/vibes/:id/topics/:name` and `PUT /api/vibes/:id/topics/:name` response.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VibeTopicResponse {
    pub name: String,
    pub text: String,
    pub hash: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub external_pending: bool,
}

/// `PUT /api/vibes/:id/topics/:name` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutVibeTopicBody {
    pub text: String,
}

/// `POST /api/vibes/:id/external/keep` and `POST /api/vibes/:id/external/revert` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VibeExternalActionBody {
    pub file: String,
}
