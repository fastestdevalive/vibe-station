//! Records one device's video stream into an MP4 until told to stop, the stream
//! ends (the device stopped or unplugged) or a limit is reached.

use std::path::Path;
use std::time::Duration;

use tokio::sync::broadcast::error::RecvError;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::mp4::{Mp4, TIMESCALE};
use crate::stream::{Frame, Subscription};

const MAX_DURATION: Duration = Duration::from_secs(10 * 60);
const MAX_BYTES: u64 = 250 * 1024 * 1024;

fn ticks(since: Instant) -> u64 {
    (since.elapsed().as_secs_f64() * f64::from(TIMESCALE)) as u64
}

struct Recording {
    mp4: Option<Mp4>,
    since: Instant,
    last: u64,
    need_key: bool,
}

impl Recording {
    async fn push(&mut self, path: &Path, frame: &Frame) -> std::io::Result<()> {
        if self.need_key && !frame.key {
            return Ok(());
        }
        self.need_key = false;
        if self.mp4.is_none() {
            let file = tokio::fs::File::create(path).await?;
            self.mp4 = Some(Mp4::create(file).await?);
            self.since = Instant::now();
        }
        // Frames replayed at the start arrive at once: each still needs its own time.
        let at = ticks(self.since).max(self.last + 1);
        self.last = at;
        match &mut self.mp4 {
            Some(mp4) => mp4.push(&frame.avcc, at, frame.key, &frame.config).await,
            None => Ok(()),
        }
    }
}

/// Writes `video` to `path`. An error means there is no usable file.
pub(crate) async fn record(
    mut video: Subscription,
    path: &Path,
    stop: CancellationToken,
) -> std::io::Result<()> {
    let mut recording = Recording {
        mp4: None,
        since: Instant::now(),
        last: 0,
        need_key: true,
    };
    let deadline = Instant::now() + MAX_DURATION;
    for frame in std::mem::take(&mut video.replay) {
        recording.push(path, &frame).await?;
    }
    while recording.mp4.as_ref().map_or(0, Mp4::bytes) < MAX_BYTES {
        let frame = tokio::select! {
            () = stop.cancelled() => break,
            () = tokio::time::sleep_until(deadline) => break,
            frame = video.next() => frame,
        };
        match frame {
            Ok(frame) => recording.push(path, &frame).await?,
            Err(RecvError::Lagged(_)) => recording.need_key = true,
            Err(RecvError::Closed) => break,
        }
    }
    let end = ticks(recording.since).max(recording.last + 1);
    match recording.mp4 {
        Some(mp4) => mp4.finish(end).await,
        None => Err(std::io::Error::other("no picture arrived")),
    }
}
