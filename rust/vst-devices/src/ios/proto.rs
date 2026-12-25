//! The few messages of idb's `CompanionService` we use, written by hand with
//! the field numbers of `idb.proto`.
//! Copyright (c) Meta Platforms, Inc. and affiliates. MIT License,
//! <https://github.com/facebook/idb>.

#[derive(Clone, PartialEq, prost::Message)]
pub struct DescribeRequest {
    #[prost(bool, tag = "1")]
    pub fetch_diagnostics: bool,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct DescribeResponse {
    #[prost(message, optional, tag = "1")]
    pub target_description: Option<TargetDescription>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct TargetDescription {
    #[prost(message, optional, tag = "3")]
    pub screen_dimensions: Option<ScreenDimensions>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct ScreenDimensions {
    #[prost(uint64, tag = "1")]
    pub width: u64,
    #[prost(uint64, tag = "2")]
    pub height: u64,
    #[prost(uint64, tag = "4")]
    pub width_points: u64,
    #[prost(uint64, tag = "5")]
    pub height_points: u64,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct ScreenshotRequest {
    /// 0 = PNG.
    #[prost(int32, tag = "1")]
    pub format: i32,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct ScreenshotResponse {
    #[prost(bytes = "vec", tag = "1")]
    pub image_data: Vec<u8>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct AccessibilityInfoRequest {
    /// 1 = NESTED.
    #[prost(int32, tag = "3")]
    pub format: i32,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct AccessibilityInfoResponse {
    #[prost(string, tag = "1")]
    pub json: String,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct VideoStreamRequest {
    #[prost(oneof = "VideoControl", tags = "1, 2")]
    pub control: Option<VideoControl>,
}

#[derive(Clone, PartialEq, prost::Oneof)]
pub enum VideoControl {
    #[prost(message, tag = "1")]
    Start(VideoStart),
    #[prost(message, tag = "2")]
    Stop(Empty),
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct VideoStart {
    #[prost(uint64, tag = "2")]
    pub fps: u64,
    /// 0 = H264.
    #[prost(int32, tag = "3")]
    pub format: i32,
    #[prost(double, tag = "5")]
    pub scale_factor: f64,
    #[prost(double, tag = "6")]
    pub avg_bitrate: f64,
    /// Seconds.
    #[prost(double, tag = "7")]
    pub key_frame_rate: f64,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Empty {}

#[derive(Clone, PartialEq, prost::Message)]
pub struct VideoStreamResponse {
    #[prost(message, optional, tag = "2")]
    pub payload: Option<Payload>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Payload {
    #[prost(bytes = "vec", tag = "2")]
    pub data: Vec<u8>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct HidEvent {
    #[prost(message, optional, tag = "1")]
    pub press: Option<HidPress>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct HidPress {
    #[prost(message, optional, tag = "1")]
    pub action: Option<HidPressAction>,
    /// 0 = down, 1 = up.
    #[prost(int32, tag = "2")]
    pub direction: i32,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct HidPressAction {
    #[prost(oneof = "HidAction", tags = "1, 2, 3")]
    pub action: Option<HidAction>,
}

#[derive(Clone, PartialEq, prost::Oneof)]
pub enum HidAction {
    #[prost(message, tag = "1")]
    Touch(HidTouch),
    #[prost(message, tag = "2")]
    Button(HidButton),
    #[prost(message, tag = "3")]
    Key(HidKey),
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct HidTouch {
    #[prost(message, optional, tag = "1")]
    pub point: Option<Point>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Point {
    #[prost(double, tag = "1")]
    pub x: f64,
    #[prost(double, tag = "2")]
    pub y: f64,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct HidButton {
    #[prost(int32, tag = "1")]
    pub button: i32,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct HidKey {
    #[prost(uint64, tag = "1")]
    pub keycode: u64,
}
