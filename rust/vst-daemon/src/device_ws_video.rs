//! Keeps a viewer's video going: opens the stream apart from the socket loop
//! and tries again, backing off, while it is visible and the device is live.

use std::time::Duration;

use tokio::task::JoinHandle;
use tokio::time::Instant;
use vst_devices::stream::Subscription;
use vst_devices::{DeviceError, Viewer};

const FIRST_DELAY: Duration = Duration::from_secs(1);
const MAX_DELAY: Duration = Duration::from_secs(10);
/// A slot can free up at any moment.
const SLOT_DELAY: Duration = Duration::from_secs(3);
/// A stream that lasted this long was a good one.
const STEADY: Duration = Duration::from_secs(10);

pub(crate) struct Video {
    opening: Option<JoinHandle<Result<Subscription, DeviceError>>>,
    retry_at: Option<Instant>,
    delay: Duration,
    since: Instant,
}

/// What [`Video::wait`] saw.
pub(crate) enum Waited {
    Opened(Result<Subscription, DeviceError>),
    RetryDue,
}

impl Video {
    pub fn new() -> Self {
        Self {
            opening: None,
            retry_at: None,
            delay: FIRST_DELAY,
            since: Instant::now(),
        }
    }

    /// Starts opening what the viewer wants, unless that is under way or waiting.
    pub fn start(&mut self, viewer: &Viewer, streamable: bool) {
        if streamable && self.opening.is_none() && self.retry_at.is_none() && viewer.wants_stream()
        {
            self.opening = Some(tokio::spawn(viewer.open_stream()));
        }
    }

    pub fn pending(&self) -> bool {
        self.opening.is_some() || self.retry_at.is_some()
    }

    /// Cancel-safe. Only call while [`Video::pending`].
    pub async fn wait(&mut self) -> Waited {
        if let Some(opening) = &mut self.opening {
            let opened = opening
                .await
                .unwrap_or_else(|_| Err(DeviceError::Failed("starting the video failed".into())));
            self.opening = None;
            self.since = Instant::now();
            return Waited::Opened(opened);
        }
        match self.retry_at {
            Some(at) => tokio::time::sleep_until(at).await,
            None => std::future::pending().await,
        }
        self.retry_at = None;
        Waited::RetryDue
    }

    /// A stream failed to open, or ended.
    pub fn failed(&mut self, error: &DeviceError) {
        let mut delay = self.delay;
        self.delay = (delay * 2).min(MAX_DELAY);
        if *error == DeviceError::TooManyStreams {
            delay = delay.min(SLOT_DELAY);
        }
        self.retry_at = Some(Instant::now() + delay);
    }

    pub fn ended(&mut self) -> DeviceError {
        if self.since.elapsed() > STEADY {
            self.delay = FIRST_DELAY;
        }
        let error = DeviceError::Failed("the stream ended".into());
        self.failed(&error);
        error
    }

    /// Something changed (shown again, device back): try at once.
    pub fn reset(&mut self) {
        self.retry_at = None;
        self.delay = FIRST_DELAY;
    }
}
