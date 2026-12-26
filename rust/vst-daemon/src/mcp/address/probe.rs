//! Does the public address reach this install's public server?

use std::time::Duration;

use async_trait::async_trait;
use tokio::time::Instant;
use vst_types::mcp_internal::INSTANCE_HEADER;
use vst_types::rest::mcp::McpAddressKind;

use crate::mcp::supervisor::Timings;

/// Attempts before a named or custom address counts as unreachable.
const START_ATTEMPTS: u32 = 3;
/// Failures in a row before a working address counts as down.
const LOST_AFTER: u32 = 3;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

#[async_trait]
pub trait Probe: Send + Sync {
    /// Whether `origin` answers as the install `instance_id`.
    async fn probe(&self, origin: &str, instance_id: &str) -> bool;
}

/// The real probe: the metadata document through the public address.
#[derive(Debug, Default)]
pub struct HttpProbe;

#[async_trait]
impl Probe for HttpProbe {
    async fn probe(&self, origin: &str, instance_id: &str) -> bool {
        let client = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build();
        let Ok(client) = client else {
            return false;
        };
        let url = format!("{origin}/.well-known/oauth-protected-resource");
        client.get(url).send().await.is_ok_and(|response| {
            response.status().is_success()
                && response
                    .headers()
                    .get(INSTANCE_HEADER)
                    .is_some_and(|v| v.as_bytes() == instance_id.as_bytes())
        })
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Health {
    #[default]
    Pending,
    Reachable,
    /// Never reached within the start deadline.
    Unreachable,
    /// Was reachable, then failed [`LOST_AFTER`] times.
    Lost,
}

/// When to probe next and what the results add up to.
#[derive(Debug, Default)]
pub struct Tracker {
    pub health: Health,
    /// `None` while stopped or a probe is running.
    pub next: Option<Instant>,
    /// Changes on every start and stop; results of another epoch are dropped.
    pub epoch: u64,
    active: bool,
    ever_ok: bool,
    failures: u32,
    attempts: u32,
    deadline: Option<Instant>,
}

impl Tracker {
    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn start(&mut self, kind: McpAddressKind, now: Instant, timings: &Timings) {
        self.stop();
        self.active = true;
        self.next = Some(now);
        self.deadline = match kind {
            McpAddressKind::Tailscale => Some(now + timings.tailscale_deadline),
            McpAddressKind::CloudflareQuick => Some(now + timings.quick_deadline),
            _ => None,
        };
    }

    pub fn stop(&mut self) {
        *self = Self {
            epoch: self.epoch + 1,
            ..Self::default()
        };
    }

    pub fn record(&mut self, ok: bool, now: Instant, timings: &Timings) {
        if ok {
            self.ever_ok = true;
            self.failures = 0;
            self.health = Health::Reachable;
        } else if self.ever_ok {
            self.failures += 1;
            if self.failures >= LOST_AFTER {
                self.health = Health::Lost;
            }
        } else {
            self.attempts += 1;
            let late = match self.deadline {
                Some(deadline) => now >= deadline,
                None => self.attempts >= START_ATTEMPTS,
            };
            if late {
                self.health = Health::Unreachable;
            }
        }
        let wait = if self.ever_ok {
            timings.probe_on_interval
        } else {
            timings.probe_start_interval
        };
        self.next = Some(now + wait);
    }
}
