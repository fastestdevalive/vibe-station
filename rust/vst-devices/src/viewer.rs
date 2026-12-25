//! One `/ws/device` viewer: which stream it watches, what it is sent next and
//! its touches. Framed as `[u8 flags, bit0 = key][u32 BE seq][AVCC]`.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::Arc;

use tokio::sync::broadcast::error::RecvError;
use vst_types::devices::{DeviceAction, TouchPhase};

use crate::error::Result;
use crate::service::DeviceService;
use crate::stream::{Frame, StreamConfig, Subscription};

/// Encoder sizes: a viewer's longest side is rounded up to one of these.
const BUCKETS: [u32; 4] = [640, 960, 1280, 1920];
/// Frames the viewer may leave unacknowledged before we skip to a key frame.
const MAX_UNACKED: u32 = 90;
const MAX_BACKLOG: u32 = 30;

pub fn size_bucket(long: u32) -> Option<u32> {
    BUCKETS.into_iter().find(|b| long <= *b)
}

#[derive(Debug)]
pub enum ViewerOut {
    Config {
        codec: String,
        description: Vec<u8>,
        width: u32,
        height: u32,
    },
    Frame(Vec<u8>),
    /// The stream ended; the viewer may watch again.
    Ended,
}

pub struct Viewer {
    service: DeviceService,
    id: String,
    /// Owns this viewer's touches.
    owner: u64,
    current: Option<Subscription>,
    /// A stream of another size, shown from its first key frame.
    next: Option<Subscription>,
    size: Option<u32>,
    visible: bool,
    queue: VecDeque<ViewerOut>,
    config: Option<Arc<StreamConfig>>,
    seq: u32,
    acked: u32,
    /// Last frame of a replayed group: it arrives in one burst, so it doesn't
    /// count against the viewer.
    replayed: u32,
    congested: bool,
    /// Skipping until a key frame.
    need_key: bool,
}

impl Viewer {
    pub(crate) fn new(service: DeviceService, id: String, owner: u64) -> Self {
        Self {
            service,
            id,
            owner,
            current: None,
            next: None,
            size: None,
            visible: false,
            queue: VecDeque::new(),
            config: None,
            seq: 0,
            acked: 0,
            replayed: 0,
            congested: false,
            need_key: true,
        }
    }

    /// Shows the viewer and waits for its stream. Not cancel-safe: inside
    /// `select!` use [`Viewer::open_stream`].
    pub async fn watch(&mut self) -> Result<()> {
        self.visible = true;
        if self.wants_stream() {
            let subscription = self.open_stream().await?;
            self.adopt(subscription);
        }
        Ok(())
    }

    pub fn watching(&self) -> bool {
        self.current.is_some()
    }

    /// Visible, with no stream or one of another size.
    pub fn wants_stream(&self) -> bool {
        let newest = self.next.as_ref().or(self.current.as_ref());
        self.visible && newest.map_or(true, |s| s.size() != self.size)
    }

    /// The stream this viewer wants, to be opened apart from it and handed to
    /// [`Viewer::adopt`].
    pub fn open_stream(&self) -> impl Future<Output = Result<Subscription>> + Send + 'static {
        let (service, id, size) = (self.service.clone(), self.id.clone(), self.size);
        async move { service.stream(&id, size).await }
    }

    /// Takes an opened stream. One being watched stays until the new one has a
    /// key frame.
    pub fn adopt(&mut self, mut subscription: Subscription) {
        if !self.visible {
            return;
        }
        if self.current.is_some() && subscription.replay.is_empty() {
            self.next = Some(subscription);
            return;
        }
        self.next = None;
        self.need_key = true;
        for frame in std::mem::take(&mut subscription.replay) {
            self.push(&frame);
        }
        self.replayed = self.seq;
        self.current = Some(subscription);
    }

    fn push(&mut self, frame: &Frame) {
        if self.need_key && !frame.key {
            return;
        }
        self.need_key = false;
        if self.config.as_deref() != Some(&*frame.config) {
            let c = &frame.config;
            self.queue.push_back(ViewerOut::Config {
                codec: c.params.codec(),
                description: c.params.record(),
                width: c.width,
                height: c.height,
            });
            self.config = Some(Arc::clone(&frame.config));
        }
        self.seq = self.seq.wrapping_add(1);
        let mut out = Vec::with_capacity(5 + frame.avcc.len());
        out.push(u8::from(frame.key));
        out.extend(self.seq.to_be_bytes());
        out.extend(&frame.avcc);
        self.queue.push_back(ViewerOut::Frame(out));
    }

    fn behind(&self) -> bool {
        self.congested || self.seq.saturating_sub(self.acked.max(self.replayed)) > MAX_UNACKED
    }

    /// The next thing to send; waits forever while nothing is watched.
    /// Cancel-safe.
    pub async fn next(&mut self) -> ViewerOut {
        loop {
            if let Some(out) = self.queue.pop_front() {
                return out;
            }
            let (current, next) = (&mut self.current, &mut self.next);
            let Some(current) = current else {
                return std::future::pending().await;
            };
            let (frame, from_next) = tokio::select! {
                frame = current.next() => (frame, false),
                frame = async {
                    match next {
                        Some(n) => n.next().await,
                        None => std::future::pending().await,
                    }
                } => (frame, true),
            };
            match frame {
                Ok(frame) if from_next => {
                    if frame.key {
                        self.current = self.next.take();
                        self.push(&frame);
                    }
                }
                // While behind, drop up to a key frame rather than fall further back.
                Ok(frame) => {
                    if self.behind() && !frame.key {
                        self.need_key = true;
                    } else {
                        self.push(&frame);
                    }
                }
                Err(RecvError::Lagged(_)) => self.need_key = true,
                Err(RecvError::Closed) if from_next => self.next = None,
                Err(RecvError::Closed) => {
                    self.current = self.next.take();
                    self.need_key = true;
                    if self.current.is_none() {
                        return ViewerOut::Ended;
                    }
                }
            }
        }
    }

    pub fn ack(&mut self, seq: u32, backlog: u32) {
        self.acked = self.acked.max(seq);
        self.congested = backlog > MAX_BACKLOG;
    }

    /// A hidden viewer gives up its share of the encoder. A new viewer is
    /// hidden until it says otherwise.
    pub fn set_visible(&mut self, visible: bool) {
        self.visible = visible;
        if !visible {
            self.unwatch();
        }
    }

    pub fn unwatch(&mut self) {
        self.current = None;
        self.next = None;
        self.queue.clear();
        self.need_key = true;
    }

    /// The longest side the picture is drawn at; see [`Viewer::wants_stream`].
    pub fn resize(&mut self, long: u32) {
        self.size = size_bucket(long);
    }

    /// [`Viewer::resize`], then switches encoder if one is being watched.
    pub async fn set_size(&mut self, long: u32) -> Result<()> {
        self.resize(long);
        if self.current.is_some() && self.wants_stream() {
            let subscription = self.open_stream().await?;
            self.adopt(subscription);
        }
        Ok(())
    }

    pub fn input_handle(&self) -> ViewerInput {
        ViewerInput {
            service: self.service.clone(),
            id: self.id.clone(),
            owner: self.owner,
        }
    }
}

/// A viewer's touches and input, usable apart from its video.
pub struct ViewerInput {
    service: DeviceService,
    id: String,
    owner: u64,
}

impl ViewerInput {
    pub async fn touch(&self, phase: TouchPhase, x: f32, y: f32) -> Result<()> {
        self.service.touch(&self.id, self.owner, phase, x, y).await
    }

    pub async fn input(&self, action: DeviceAction) -> Result<()> {
        self.service.input(&self.id, None, action, false).await
    }

    /// Lifts the finger this viewer holds, if any.
    pub async fn release(&self) {
        self.service.lift(&self.id, self.owner).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_round_up_to_a_bucket_and_large_ones_are_native() {
        assert_eq!(size_bucket(1), Some(640));
        assert_eq!(size_bucket(961), Some(1280));
        assert_eq!(size_bucket(4000), None);
    }
}
