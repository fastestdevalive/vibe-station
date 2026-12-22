//! Fixed one-minute windows, per client address and in total.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

const WINDOW: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug)]
pub(crate) struct Bucket {
    per_client: u32,
    global: u32,
}

impl Bucket {
    pub const fn per_minute(per_client: u32, global: u32) -> Self {
        Self { per_client, global }
    }
}

#[derive(Debug)]
pub(crate) struct RateLimiter {
    bucket: Bucket,
    window: Mutex<Window>,
}

#[derive(Debug)]
struct Window {
    start: Instant,
    total: u32,
    /// Bounded by `Bucket::global`: only admitted requests add an entry.
    clients: HashMap<String, u32>,
}

impl RateLimiter {
    pub fn new(bucket: Bucket) -> Self {
        Self {
            bucket,
            window: Mutex::new(Window {
                start: Instant::now(),
                total: 0,
                clients: HashMap::new(),
            }),
        }
    }

    /// Count one request. `Err` is the `Retry-After` in seconds. A refused
    /// request counts against nothing, so one noisy address cannot use up the
    /// total.
    pub fn check(&self, client: &str) -> Result<(), u64> {
        self.check_at(client, Instant::now())
    }

    fn check_at(&self, client: &str, now: Instant) -> Result<(), u64> {
        let mut window = self.window.lock().unwrap_or_else(PoisonError::into_inner);
        if now.saturating_duration_since(window.start) >= WINDOW {
            window.start = now;
            window.total = 0;
            window.clients.clear();
        }
        let used = window.clients.get(client).copied().unwrap_or(0);
        if used >= self.bucket.per_client || window.total >= self.bucket.global {
            let left = WINDOW.saturating_sub(now.saturating_duration_since(window.start));
            return Err(left.as_secs().max(1));
        }
        window.clients.insert(client.to_string(), used + 1);
        window.total += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_per_client_and_in_total_then_resets() {
        let limiter = RateLimiter::new(Bucket::per_minute(2, 3));
        let t0 = Instant::now();
        assert!(limiter.check_at("a", t0).is_ok());
        assert!(limiter.check_at("a", t0).is_ok());
        assert!(limiter.check_at("a", t0).is_err());
        // The refused request did not use the total.
        assert!(limiter.check_at("b", t0).is_ok());
        assert!(limiter.check_at("c", t0).is_err());
        assert!(limiter.check_at("a", t0 + WINDOW).is_ok());
    }
}
