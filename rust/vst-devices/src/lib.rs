#![forbid(unsafe_code)]

//! Devices: Android emulators, iOS simulators and USB Android phones, their
//! live video, input and recordings.
//!
//! [`service::DeviceService`] is the one writer of device state. It knows
//! nothing about HTTP, WebSockets or agents.
//!
//! Parts are ported from zoes-device (MIT, © 2026 mingo023),
//! <https://github.com/usezoes/zoes-device>; see `vendor/zoes-device.LICENSE`.
//!
//! Typed text and screen contents are never logged.

pub mod android;
pub mod backend;
pub mod checkout;
mod control;
mod drag;
pub mod error;
pub mod fake;
pub mod h264;
pub mod helpers;
pub mod input;
pub mod input_queue;
pub mod ios;
mod mp4;
mod record;
pub mod service;
pub mod shell;
pub mod stream;
pub mod tools;
mod ui;
pub mod viewer;

pub use error::DeviceError;
pub use service::{DeviceService, ServiceConfig};
pub use viewer::{Viewer, ViewerOut};
