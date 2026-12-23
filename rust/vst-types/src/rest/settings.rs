//! `GET /settings`, `PATCH /settings` — `routes/settings.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::domain::{Channel, CliId};

/// Permission settings block inside `GET /settings` and `PATCH /settings`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPermissions {
    pub default: crate::PermissionLevel,
}

/// The full config shape returned by `GET /settings`: `MainConfig` +
/// `UserSettings` + a runtime `homeDir`.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub default_projects_dir: Option<String>,
    pub skill_paths: Option<Vec<String>>,
    pub theme_id: Option<String>,
    pub markdown_style: Option<MarkdownStyle>,
    pub pid: Option<i64>,
    pub port: Option<i64>,
    pub cli_token: Option<String>,
    pub tauri_token: Option<String>,
    pub browser_epoch: Option<i64>,
    pub started_at: Option<String>,
    pub home_dir: String,
    /// Sticky content-search toggle state (Search tab, F1.1) — persisted across
    /// sessions so the user doesn't have to re-enable case/regex/word-match
    /// every time they open Search. Defaults to `false` when never set.
    pub search_case_sensitive: Option<bool>,
    pub search_regex: Option<bool>,
    pub search_whole_word: Option<bool>,
    /// Per-CLI default-channel overrides (read side). `None` when no overrides
    /// are persisted. The daemon resolves the effective default via
    /// `load_default_channel_overrides()` + the shared effective-default
    /// helper (plan Requirement 11/12); the write side is
    /// `PatchSettingsBody::default_channel_by_cli` (Phase 6).
    pub default_channel_by_cli: Option<BTreeMap<CliId, Channel>>,
    /// Mode last used to start a draft agent; preselected on the next draft.
    pub last_mode_id: Option<String>,
    pub file_scroll_map: Option<FileScrollMap>,
    /// When `true`, file/code-change Rich Chat tool entry rows default collapsed.
    pub compact_tool_blocks: Option<bool>,
    /// When `true`, pressing Enter in Rich Chat sends immediately (steer when
    /// eligible, otherwise interrupt the active turn and run the new prompt).
    #[serde(default)]
    pub enter_is_send_now: Option<bool>,
    #[serde(default)]
    pub permissions: Option<SettingsPermissions>,
}

/// `PATCH /settings` request body (all optional).
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchSettingsBody {
    pub default_projects_dir: Option<String>,
    pub skill_paths: Option<Vec<String>>,
    pub theme_id: Option<String>,
    pub markdown_style: Option<MarkdownStyle>,
    /// Request-only: when `true`, clears `markdown_style` to `None` on write.
    /// Never persisted into `Settings`/a `GET /settings` response.
    pub reset_markdown_style: Option<bool>,
    pub search_case_sensitive: Option<bool>,
    pub search_regex: Option<bool>,
    pub search_whole_word: Option<bool>,
    /// Write-side per-CLI default-channel overrides. Per-key merge on write:
    /// `Some(ch)` sets that CLI's override, `None`/`null` clears it (other
    /// keys untouched — never a whole-map replace). Valid values are
    /// `{Tmux, Json}` — `Pty` is rejected; a `Json` override for a CLI that
    /// can't run Rich Chat is also rejected (Decision 7/8).
    pub default_channel_by_cli: Option<BTreeMap<CliId, Option<Channel>>>,
    pub last_mode_id: Option<String>,
    pub file_scroll_map: Option<FileScrollMap>,
    pub compact_tool_blocks: Option<bool>,
    #[serde(default)]
    pub enter_is_send_now: Option<bool>,
    pub permissions: Option<SettingsPermissions>,
}

/// File preview scroll map preference. Default `minimap`; the web UI falls back
/// to marks for short files, narrow panes, phones, diffs and files over the cap.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileScrollMap {
    Marks,
    #[default]
    Minimap,
}

/// User-configurable Markdown overrides layered on top of the active theme's
/// `--md-*` defaults. All fields optional; absent = theme defaults.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownStyle {
    pub h1: Option<HeadingStyle>,
    pub h2: Option<HeadingStyle>,
    pub h3: Option<HeadingStyle>,
    pub h4: Option<HeadingStyle>,
    pub h5: Option<HeadingStyle>,
    pub h6: Option<HeadingStyle>,
    pub bold: Option<BoldStyle>,
    pub italic: Option<ItalicStyle>,
    pub inline_code: Option<InlineCodeStyle>,
    pub code_block: Option<CodeBlockStyle>,
    /// Shared by inline and fenced code — one field is the source of truth for
    /// both, mapping to `--md-code-font-family`.
    pub code_font_family: Option<String>,
    pub blockquote: Option<BlockquoteStyle>,
    pub link: Option<LinkStyle>,
}

/// Heading (`h1`..`h6`) style.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadingStyle {
    pub size: Option<String>,
    pub color: Option<String>,
    pub weight: Option<u16>,
}

/// Bold (`strong`) style.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoldStyle {
    pub weight: Option<u16>,
    pub color: Option<String>,
}

/// Italic (`em`) style.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItalicStyle {
    pub style: Option<String>,
    pub color: Option<String>,
}

/// Inline code style (no `font_family` — see `MarkdownStyle::code_font_family`).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineCodeStyle {
    pub bg: Option<String>,
    pub color: Option<String>,
}

/// Fenced code block style (no `font_family` — see `MarkdownStyle::code_font_family`).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeBlockStyle {
    pub bg: Option<String>,
    pub color: Option<String>,
    pub border: Option<String>,
}

/// Blockquote style.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockquoteStyle {
    pub border: Option<String>,
    pub color: Option<String>,
}

/// Link style.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkStyle {
    pub color: Option<String>,
}

/// `PATCH /settings` success response.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchSettingsResult {
    pub ok: bool,
    #[serde(default)]
    pub permissions: Option<crate::PermissionChangeResult>,
}
