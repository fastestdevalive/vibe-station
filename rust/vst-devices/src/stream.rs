//! One encoder per device and size, shared by its viewers. Access units are
//! converted to AVCC once. A new viewer replays the current group of pictures,
//! so a still screen shows at once.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use bytes::Bytes;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use crate::backend::{Session, VideoSource};
use crate::error::{DeviceError, Result};
use crate::h264;

/// Devices that can stream at once.
const MAX_LIVE: usize = 4;
/// How long an unwatched encoder stays, for tab switches.
const LINGER: Duration = Duration::from_secs(2);
/// A longer group of pictures is not kept for replay.
const MAX_REPLAY: usize = 600;
const QUEUE: usize = 256;

/// What the decoder must be configured with.
#[derive(Debug, PartialEq, Eq)]
pub struct StreamConfig {
    pub params: h264::Params,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug)]
pub struct Frame {
    pub key: bool,
    pub avcc: Bytes,
    pub config: Arc<StreamConfig>,
}

/// `(device id, longest side)`; `None` is the native size.
pub type StreamKey = (String, Option<u32>);

struct Shared {
    frames: broadcast::Sender<Arc<Frame>>,
    /// Frames since the last key frame. Locked while publishing, so that a new
    /// subscriber misses and repeats nothing.
    replay: Mutex<Vec<Arc<Frame>>>,
    stop: CancellationToken,
    viewers: Mutex<usize>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

type Streams = Arc<Mutex<HashMap<StreamKey, Arc<Shared>>>>;

#[derive(Clone, Default)]
pub struct StreamHub {
    streams: Streams,
    /// One stream opens at a time.
    opening: Arc<tokio::sync::Mutex<()>>,
}

/// One viewer's share of a stream. Dropping it leaves.
pub struct Subscription {
    pub replay: Vec<Arc<Frame>>,
    pub frames: broadcast::Receiver<Arc<Frame>>,
    key: StreamKey,
    shared: Arc<Shared>,
    streams: Streams,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        let left = {
            let mut viewers = lock(&self.shared.viewers);
            *viewers -= 1;
            *viewers
        };
        if left > 0 {
            return;
        }
        let (shared, streams, key) = (
            Arc::clone(&self.shared),
            Arc::clone(&self.streams),
            self.key.clone(),
        );
        // Outside a runtime (shutdown) the hub is being closed anyway.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                tokio::time::sleep(LINGER).await;
                let mut streams = lock(&streams);
                if *lock(&shared.viewers) == 0 {
                    if streams.get(&key).is_some_and(|s| Arc::ptr_eq(s, &shared)) {
                        streams.remove(&key);
                    }
                    shared.stop.cancel();
                }
            });
        }
    }
}

impl StreamHub {
    fn join(&self, key: &StreamKey) -> Option<Subscription> {
        let streams = lock(&self.streams);
        let shared = Arc::clone(streams.get(key).filter(|s| !s.stop.is_cancelled())?);
        *lock(&shared.viewers) += 1;
        let (replay, frames) = {
            let replay = lock(&shared.replay);
            (replay.clone(), shared.frames.subscribe())
        };
        Some(Subscription {
            replay,
            frames,
            key: key.clone(),
            shared,
            streams: Arc::clone(&self.streams),
        })
    }

    /// Joins the stream for `key`, opening an encoder on `session` if needed.
    pub async fn subscribe(
        &self,
        key: StreamKey,
        session: &Arc<dyn Session>,
    ) -> Result<Subscription> {
        let _opening = self.opening.lock().await;
        if let Some(joined) = self.join(&key) {
            return Ok(joined);
        }
        {
            let streams = lock(&self.streams);
            let mut devices: Vec<&str> = streams.keys().map(|(id, _)| id.as_str()).collect();
            devices.sort_unstable();
            devices.dedup();
            if devices.len() >= MAX_LIVE && !devices.contains(&key.0.as_str()) {
                return Err(DeviceError::TooManyStreams);
            }
        }
        let source = session.video(key.1).await?;
        let shared = Arc::new(Shared {
            frames: broadcast::channel(QUEUE).0,
            replay: Mutex::default(),
            stop: CancellationToken::new(),
            viewers: Mutex::new(0),
        });
        lock(&self.streams).insert(key.clone(), Arc::clone(&shared));
        tokio::spawn(pump(source, shared, Arc::clone(&self.streams), key.clone()));
        self.join(&key)
            .ok_or_else(|| DeviceError::Failed("the stream ended".into()))
    }

    /// Ends every stream of a device; its viewers see their channel close.
    pub fn close_device(&self, id: &str) {
        lock(&self.streams).retain(|key, shared| {
            let keep = key.0 != id;
            if !keep {
                shared.stop.cancel();
            }
            keep
        });
    }

    pub fn close_all(&self) {
        lock(&self.streams)
            .drain()
            .for_each(|(_, s)| s.stop.cancel());
    }
}

/// Moves packets from the encoder to the viewers until stopped or the source ends.
async fn pump(mut source: VideoSource, shared: Arc<Shared>, streams: Streams, key: StreamKey) {
    let mut params: Option<h264::Params> = None;
    let mut config: Option<Arc<StreamConfig>> = None;
    loop {
        let packet = tokio::select! {
            () = shared.stop.cancelled() => break,
            p = source.packets.recv() => p,
        };
        let Some(packet) = packet else { break };
        let unit = h264::convert(&packet.data);
        if unit.params.is_some() {
            params = unit.params;
        }
        if unit.avcc.is_empty() {
            continue;
        }
        let Some(params) = params.clone() else {
            continue;
        };
        let (width, height) = packet.size;
        if unit.key {
            let new = StreamConfig {
                params,
                width,
                height,
            };
            if config.as_deref() != Some(&new) {
                config = Some(Arc::new(new));
            }
        }
        // Nothing is decodable before the first key frame.
        let Some(config) = config.clone() else {
            continue;
        };
        let frame = Arc::new(Frame {
            key: unit.key,
            avcc: unit.avcc.into(),
            config,
        });
        let mut replay = lock(&shared.replay);
        if frame.key {
            replay.clear();
        }
        if frame.key || !replay.is_empty() {
            if replay.len() < MAX_REPLAY {
                replay.push(Arc::clone(&frame));
            } else {
                replay.clear();
            }
        }
        // No receivers just now is fine.
        let _ = shared.frames.send(frame);
    }
    {
        let mut streams = lock(&streams);
        if streams.get(&key).is_some_and(|s| Arc::ptr_eq(s, &shared)) {
            streams.remove(&key);
        }
    }
    // Viewers hold the sender through `shared`, so tell them with an empty replay
    // and a cancelled token.
    shared.stop.cancel();
    lock(&shared.replay).clear();
    source.stop().await;
}

impl Subscription {
    /// The longest side asked of the encoder.
    pub fn size(&self) -> Option<u32> {
        self.key.1
    }

    /// The next frame. `Err(Lagged)` means frames were dropped; `Err(Closed)`
    /// means the stream ended. Cancel-safe.
    pub async fn next(&mut self) -> std::result::Result<Arc<Frame>, broadcast::error::RecvError> {
        tokio::select! {
            biased;
            frame = self.frames.recv() => frame,
            () = self.shared.stop.cancelled() => Err(broadcast::error::RecvError::Closed),
        }
    }
}
