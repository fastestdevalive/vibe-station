//! The one error type callers match on. [`DeviceError::code`] is the wire `code`.

use vst_types::devices::DeviceHolder;

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum DeviceError {
    #[error("Someone else is using this device")]
    Held(Box<DeviceHolder>),
    #[error("The user has taken over this device")]
    UserTookOver,
    #[error("Control of this device ended")]
    ControlEnded,
    #[error("No agent is waiting for this device")]
    NoAgent,
    #[error("Not a usable package: {0}")]
    BadPackage(String),
    #[error("No such device")]
    NoSuchDevice,
    #[error("The device is already running")]
    AlreadyRunning,
    #[error("{0}")]
    ToolingMissing(String),
    #[error("The device is not live")]
    NotLive,
    #[error("The device is already being recorded")]
    AlreadyRecording,
    #[error("The device is not being recorded")]
    NotRecording,
    #[error("The phone is locked. Ask the user to unlock it.")]
    Locked,
    #[error("Agents are shut out now, but that couldn't be saved yet")]
    NotSaved,
    #[error("The user hasn't let agents use this phone")]
    AgentsNotAllowed,
    #[error("Not allowed on this device")]
    NotAllowed,
    #[error("A phone cannot be stopped")]
    NotStoppable,
    #[error("You can only stop devices you started")]
    NotYours,
    #[error("No element with that id is on screen")]
    NoSuchElement,
    #[error("No element information for this device")]
    NoElementInfo,
    #[error("Couldn't read the screen, try again")]
    ElementsUnavailable,
    #[error("Not supported on this device")]
    Unsupported,
    #[error("Too many live devices. Close one to watch this.")]
    TooManyStreams,
    #[error("Not a usable path: {0}")]
    BadPath(String),
    #[error("Invalid request: {0}")]
    Invalid(String),
    #[error("{0}")]
    Failed(String),
}

impl DeviceError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Held(_) => "held",
            Self::UserTookOver => "user_took_over",
            Self::ControlEnded => "control_ended",
            Self::NoAgent => "no_agent",
            Self::BadPackage(_) => "bad_package",
            Self::NoSuchDevice => "no_such_device",
            Self::AlreadyRunning => "already_running",
            Self::ToolingMissing(_) => "tooling_missing",
            Self::NotLive => "not_live",
            Self::AlreadyRecording => "already_recording",
            Self::NotRecording => "not_recording",
            Self::AgentsNotAllowed => "not_allowed",
            Self::Locked => "locked",
            Self::NotSaved => "not_saved",
            Self::NotAllowed => "not_allowed",
            Self::NotStoppable => "not_stoppable",
            Self::NotYours => "not_yours",
            Self::NoSuchElement => "no_such_element",
            Self::NoElementInfo => "no_element_info",
            Self::ElementsUnavailable => "elements_unavailable",
            Self::Unsupported => "unsupported",
            Self::TooManyStreams => "too_many_streams",
            Self::BadPath(_) => "bad_path",
            Self::Invalid(_) => "invalid",
            Self::Failed(_) => "failed",
        }
    }
}

pub type Result<T> = std::result::Result<T, DeviceError>;
