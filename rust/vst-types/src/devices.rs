//! Devices (emulators, simulators, phones): wire types for `/api/devices`,
//! the `devices:changed` event and the `/ws/device` video socket.
//! `web-ui/src/api/types.ts` mirrors these types 1:1.
//!
//! Typed text and screen contents pass through [`DeviceAction`] and
//! [`UiElement`]; their `Debug` impls hide both so they can't reach a log.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceKind {
    Emulator,
    Simulator,
    Phone,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DevicePlatform {
    Android,
    Ios,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceStatus {
    Stopped,
    Booting,
    Live,
    Unauthorized,
    Disconnected,
    NotAnswering,
    Failed,
}

/// What an agent is doing now. A closed set: never typed text or labels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentAction {
    Looking,
    Tapping,
    Swiping,
    Typing,
    Pressing,
    Installing,
    Resuming,
}

/// 0-1 of the upright picture.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct DevicePoint {
    pub x: f32,
    pub y: f32,
}

#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "by", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum DeviceHolder {
    Agent {
        session_id: String,
        action: Option<AgentAction>,
        pointer: Option<DevicePoint>,
    },
    User {
        /// The agent that was driving when the user took over.
        paused_session_id: Option<String>,
    },
}

#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    /// `avd:<name>`, `phone:<hardware serial>` or `sim:<udid>`.
    pub id: String,
    pub name: String,
    pub kind: DeviceKind,
    pub platform: DevicePlatform,
    pub status: DeviceStatus,
    pub os_version: Option<String>,
    /// Upright size in dp (Android) or points (iOS).
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// Degrees: 0, 90, 180 or 270.
    pub rotation: Option<u16>,
    pub holder: Option<DeviceHolder>,
    /// Foreground app and screen names, when the platform tells us.
    pub app: Option<String>,
    pub screen: Option<String>,
    pub locked: Option<bool>,
    pub app_closed: Option<bool>,
    pub installing: Option<bool>,
    pub view_only: Option<bool>,
    /// Phones only.
    pub agents_allowed: Option<bool>,
    pub started_by_agent: Option<String>,
    /// Why it didn't start.
    pub failure: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolingKind {
    MissingAdb,
    MissingXcode,
    MissingIdb,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolingNotice {
    pub platform: DevicePlatform,
    pub kind: ToolingKind,
    pub detail: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct DeviceList {
    /// Name of the machine running the daemon.
    pub machine: String,
    pub devices: Vec<Device>,
    pub notices: Vec<ToolingNotice>,
    /// The recordings under way.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recording: Vec<DeviceRecording>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DeviceRecording {
    /// The device.
    pub id: String,
    /// When it began, milliseconds since the Unix epoch.
    pub since: u64,
    #[serde(flatten)]
    pub scope: DeviceCaptureRequest,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceButton {
    Back,
    Home,
    Recents,
    Power,
    VolumeUp,
    VolumeDown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceAppearance {
    Light,
    Dark,
}

/// One input. Coordinates are 0-1 of the upright picture.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DeviceAction {
    Tap {
        x: f32,
        y: f32,
    },
    TapElement {
        element: String,
    },
    Swipe {
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
        ms: u32,
    },
    Scroll {
        x: f32,
        y: f32,
        dx: f32,
        dy: f32,
    },
    /// Text the user or agent typed.
    Type {
        text: String,
    },
    /// A DOM `KeyboardEvent.code`, with modifiers.
    Key {
        code: String,
        shift: Option<bool>,
        ctrl: Option<bool>,
        meta: Option<bool>,
        alt: Option<bool>,
    },
    Press {
        button: DeviceButton,
    },
    Rotate,
    Appearance {
        mode: DeviceAppearance,
    },
    OpenLink {
        url: String,
    },
}

impl std::fmt::Debug for DeviceAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let kind = match self {
            Self::Tap { .. } => "Tap",
            Self::TapElement { .. } => "TapElement",
            Self::Swipe { .. } => "Swipe",
            Self::Scroll { .. } => "Scroll",
            Self::Type { .. } => "Type",
            Self::Key { .. } => "Key",
            Self::Press { .. } => "Press",
            Self::Rotate => "Rotate",
            Self::Appearance { .. } => "Appearance",
            Self::OpenLink { .. } => "OpenLink",
        };
        f.write_str(kind)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInputRequest {
    pub action: DeviceAction,
    /// Repeated by "Do it on all": refused with `held` instead of taking over.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mirrored: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// One element on screen.
#[skip_serializing_none]
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiElement {
    pub id: Option<String>,
    pub name: String,
    pub role: String,
    /// 0-1 of the upright picture.
    pub rect: UiRect,
    /// How many listed elements contain it: the nearest earlier element with
    /// a smaller depth is its parent.
    pub depth: u32,
    /// It takes presses itself.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clickable: bool,
    pub file: Option<String>,
    pub line: Option<u32>,
}

impl std::fmt::Debug for UiElement {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UiElement")
            .field("rect", &self.rect)
            .field("depth", &self.depth)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DeviceUiResponse {
    pub elements: Vec<UiElement>,
    /// `accessibility`, `uiautomator` or `ios`.
    pub source: String,
    /// The elements' source lines may not match the code as it is now.
    #[serde(
        default,
        rename = "sourceOutdated",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub source_outdated: bool,
}

#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStopRequest {
    pub force: Option<bool>,
}

#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSettings {
    pub adb_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DeviceAgentsAllowedRequest {
    pub allowed: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DeviceInstallRequest {
    /// Absolute path on the daemon's machine.
    pub path: String,
    /// Don't let the app report the source lines of its elements.
    #[serde(
        default,
        rename = "noSourceLines",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub no_source_lines: bool,
}

#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct DeviceInstallResponse {
    pub commit: Option<String>,
    pub worktree: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCaptureRequest {
    pub scope_kind: crate::artifacts::ScopeKind,
    pub scope_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DeviceCaptureResponse {
    pub path: String,
}

/// Daemon → viewer text frames on `/ws/device`. Video is binary:
/// `[u8 flags, bit0 = key][u32 BE seq][AVCC access unit]`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DeviceStreamEvent {
    Config {
        codec: String,
        /// avcC record, base64.
        description: String,
        width: u32,
        height: u32,
    },
    State {
        device: Box<Device>,
    },
    Error {
        code: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TouchPhase {
    Down,
    Move,
    Up,
    Cancel,
}

/// Viewer → daemon text frames on `/ws/device`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DeviceViewerMessage {
    Ack {
        seq: u32,
        backlog: u32,
    },
    /// Longest side of the drawn picture, pixels.
    Size {
        long: u32,
    },
    Visible {
        visible: bool,
    },
    Input {
        action: DeviceAction,
    },
    Touch {
        phase: TouchPhase,
        x: f32,
        y: f32,
    },
}
