//! Media tickets: a short-lived permission to GET one file route, for callers
//! that cannot send a token (the desktop app's `<video>` element).
//!
//! A ticket only remembers which file was asked for. Serving reads it through
//! the file route's own function, so the read gate is never duplicated. Held in
//! memory only; the ticket is a credential and is never logged.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use ring::rand::{SecureRandom, SystemRandom};

use crate::auth::hex_encode;

/// A ticket expires this long after its last use …
pub const IDLE_TTL: Duration = Duration::from_secs(60 * 60);
/// … and this long after it was made, however much it is used.
pub const MAX_LIFETIME: Duration = Duration::from_secs(12 * 60 * 60);
/// When full, the oldest ticket is dropped.
const MAX_TICKETS: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaScope {
    Project,
    Worktree,
    Vibe,
}

/// The file a ticket stands for, as the file route receives it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaTarget {
    pub scope: MediaScope,
    pub id: String,
    pub path: String,
}

impl MediaTarget {
    /// A relative path loses leading slashes, as it does in a file route URL.
    pub fn new(scope: MediaScope, id: String, path: &str, absolute: bool) -> Self {
        let path = if absolute {
            path
        } else {
            path.trim_start_matches('/')
        };
        Self {
            scope,
            id,
            path: path.to_string(),
        }
    }
}

struct Entry {
    target: MediaTarget,
    created: Instant,
    used: Instant,
}

impl Entry {
    fn is_live(&self, now: Instant) -> bool {
        now.duration_since(self.used) < IDLE_TTL && now.duration_since(self.created) < MAX_LIFETIME
    }
}

#[derive(Clone, Default)]
pub struct MediaTickets(Arc<Mutex<HashMap<String, Entry>>>);

/// No contents: the keys are credentials.
impl std::fmt::Debug for MediaTickets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MediaTickets")
    }
}

impl MediaTickets {
    /// A new 256-bit ticket. `None` if the system has no randomness to give.
    pub fn mint(&self, target: MediaTarget) -> Option<String> {
        self.mint_at(target, Instant::now())
    }

    /// The file behind a live ticket; using it restarts the idle timer.
    pub fn resolve(&self, ticket: &str) -> Option<MediaTarget> {
        self.resolve_at(ticket, Instant::now())
    }

    fn mint_at(&self, target: MediaTarget, now: Instant) -> Option<String> {
        let mut bytes = [0u8; 32];
        SystemRandom::new().fill(&mut bytes).ok()?;
        let ticket = hex_encode(&bytes);

        let mut map = self.lock();
        map.retain(|_, e| e.is_live(now));
        if map.len() >= MAX_TICKETS {
            let oldest = map
                .iter()
                .min_by_key(|(_, e)| e.created)
                .map(|(k, _)| k.clone());
            if let Some(oldest) = oldest {
                map.remove(&oldest);
            }
        }
        let entry = Entry {
            target,
            created: now,
            used: now,
        };
        map.insert(ticket.clone(), entry);
        Some(ticket)
    }

    fn resolve_at(&self, ticket: &str, now: Instant) -> Option<MediaTarget> {
        let mut map = self.lock();
        let entry = map.get_mut(ticket).filter(|e| e.is_live(now))?;
        entry.used = now;
        Some(entry.target.clone())
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Entry>> {
        // Every write is a single map operation, so a poisoned map is still sound.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> MediaTarget {
        MediaTarget::new(MediaScope::Worktree, "wt".into(), "a.mp4", false)
    }

    #[test]
    fn expires_when_idle_and_after_the_hard_lifetime() {
        let tickets = MediaTickets::default();
        let start = Instant::now();
        let idle = tickets.mint_at(target(), start).unwrap();
        assert!(tickets.resolve_at(&idle, start + IDLE_TTL).is_none());

        let busy = tickets.mint_at(target(), start).unwrap();
        let step = IDLE_TTL - Duration::from_secs(1);
        let mut now = start;
        while now + step < start + MAX_LIFETIME {
            now += step;
            assert!(tickets.resolve_at(&busy, now).is_some());
        }
        assert!(tickets.resolve_at(&busy, start + MAX_LIFETIME).is_none());
    }

    #[test]
    fn a_full_map_drops_the_oldest() {
        let tickets = MediaTickets::default();
        let start = Instant::now();
        let first = tickets.mint_at(target(), start).unwrap();
        let second = tickets
            .mint_at(target(), start + Duration::from_secs(1))
            .unwrap();
        for _ in 2..=MAX_TICKETS {
            tickets
                .mint_at(target(), start + Duration::from_secs(2))
                .unwrap();
        }
        let now = start + Duration::from_secs(3);
        assert!(tickets.resolve_at(&first, now).is_none());
        assert!(tickets.resolve_at(&second, now).is_some());
    }
}
