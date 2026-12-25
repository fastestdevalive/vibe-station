//! Discovery: merges each backend's listing into the state.

use std::time::Duration;

use vst_types::devices::{DeviceKind, DeviceStatus};

use super::{DeviceService, Entry, Open};
use crate::backend::{Listing, Screen};

/// A backend that takes longer keeps its last listing.
const LIST_TIMEOUT: Duration = Duration::from_secs(20);
/// Listings newer than this are reused.
const FRESH: Duration = Duration::from_secs(1);

impl DeviceService {
    /// Asks every backend what exists. Concurrent callers share one look.
    pub(super) async fn refresh(&self, force: bool) {
        let mut refreshed = self.0.refreshed.lock().await;
        if !force && refreshed.is_some_and(|at| at.elapsed() < FRESH) {
            return;
        }
        let looks: Vec<_> = self
            .0
            .backends
            .iter()
            .map(|b| {
                let backend = std::sync::Arc::clone(b);
                tokio::spawn(
                    async move { tokio::time::timeout(LIST_TIMEOUT, backend.list()).await },
                )
            })
            .collect();
        let mut closed = Vec::new();
        for (index, look) in looks.into_iter().enumerate() {
            // A failed look changes nothing: devices and sessions stay.
            match look.await {
                Ok(Ok(Ok(listing))) => self.merge(index, listing, &mut closed),
                Ok(Ok(Err(e))) => tracing::warn!("[devices] listing failed: {e}"),
                _ => tracing::warn!("[devices] listing timed out"),
            }
        }
        *refreshed = Some(tokio::time::Instant::now());
        drop(refreshed);
        for (id, open) in closed {
            self.close(&id, open);
        }
        self.publish();
    }

    /// Ends the streams and session of a device that is gone.
    pub(super) fn close(&self, id: &str, open: Open) {
        self.0.hub.close_device(id);
        tokio::spawn(async move { open.session.close().await });
    }

    fn merge(&self, backend: usize, listing: Listing, closed: &mut Vec<(String, Open)>) {
        let mut state = self.state();
        match listing.notice {
            Some(notice) => state.notices.insert(backend, notice),
            None => state.notices.remove(&backend),
        };
        let listed: Vec<String> = listing
            .devices
            .iter()
            .map(|f| f.device.id.clone())
            .collect();
        for mut found in listing.devices {
            let id = found.device.id.clone();
            let allowed = state.allowed_phones.contains(&id);
            let entry = state
                .entries
                .entry(id.clone())
                .or_insert_with(|| Entry::new(backend, found.clone()));
            let moved = entry.found.address != found.address;
            let live = found.device.status == DeviceStatus::Live;
            if live && !moved && found.device.width.is_none() {
                let old = &entry.found.device;
                (found.device.width, found.device.height) = (old.width, old.height);
                found.device.rotation = old.rotation;
            }
            let turned = {
                let (old, new) = (&entry.found.device, &found.device);
                (old.width, old.height, old.rotation) != (new.width, new.height, new.rotation)
            };
            entry.backend = backend;
            entry.found = found;
            entry.set_agents_allowed(allowed && !entry.found.weak);
            if live {
                entry.failure = None;
            } else if entry.boot.is_none() {
                entry.started_by_agent = None;
            }
            if !live {
                entry.control.reset();
            }
            let dead = entry.open.as_ref().is_some_and(|o| !o.session.healthy());
            if moved || !live || dead {
                entry.screen = None;
                if let Some(open) = entry.open.take() {
                    closed.push((id, open));
                }
            } else if turned {
                follow_listing(entry);
            }
        }
        state.entries.retain(|id, entry| {
            if entry.backend != backend || entry.boot.is_some() || listed.contains(id) {
                return true;
            }
            entry.control.reset();
            if let Some(open) = entry.open.take() {
                closed.push((id.clone(), open));
            }
            keep_unplugged(entry)
        });
    }
}

/// A phone that was described stays listed when unplugged, so its tab keeps the
/// last picture until it returns.
fn keep_unplugged(entry: &mut Entry) -> bool {
    let device = &mut entry.found.device;
    let described = device.os_version.is_some() && device.status != DeviceStatus::Unauthorized;
    if device.kind != DeviceKind::Phone || !described {
        return false;
    }
    if let Some(s) = entry.screen.take() {
        (device.width, device.height, device.rotation) =
            (Some(s.width), Some(s.height), Some(s.rotation));
    }
    device.status = DeviceStatus::Disconnected;
    device.locked = None;
    entry.found.address = None;
    true
}

/// The device turned or changed size since the session last looked: take the
/// listing's screen and have the session look again.
fn follow_listing(entry: &mut Entry) {
    let device = &entry.found.device;
    let (Some(known), Some(width), Some(height), Some(rotation)) =
        (entry.screen, device.width, device.height, device.rotation)
    else {
        return;
    };
    let listed = Screen {
        width,
        height,
        rotation,
    };
    if known != listed {
        entry.screen = Some(listed);
        if let Some(session) = entry
            .open
            .as_ref()
            .map(|o| std::sync::Arc::clone(&o.session))
        {
            // Failing only means touches follow at the next look.
            tokio::spawn(async move { session.screen().await.ok() });
        }
    }
}
