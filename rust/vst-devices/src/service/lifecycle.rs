//! Start, cancel and stop.

use std::sync::Arc;
use std::time::Duration;

use tokio_util::sync::CancellationToken;
use vst_types::devices::{Device, DeviceHolder, DeviceKind, DevicePlatform, DeviceStatus};

use super::{Boot, DeviceService};
use crate::backend::{Backend, Found};
use crate::error::{DeviceError, Result};

const BOOT_TIMEOUT: Duration = Duration::from_secs(180);
const CANCEL_WAIT: Duration = Duration::from_secs(20);

impl DeviceService {
    /// Why an id we don't know can't be found: its platform's tools may be missing.
    fn unknown(&self, id: &str) -> DeviceError {
        let platform = if id.starts_with("sim:") {
            DevicePlatform::Ios
        } else {
            DevicePlatform::Android
        };
        let state = self.state();
        state
            .notices
            .values()
            .find(|n| n.platform == platform)
            .map_or(DeviceError::NoSuchDevice, |n| {
                DeviceError::ToolingMissing(n.detail.clone())
            })
    }

    /// Boots a stopped device in the background. `agent` is the calling session.
    pub async fn start(&self, id: &str, agent: Option<&str>) -> Result<Device> {
        self.find(id).await.map_err(|_| self.unknown(id))?;
        // Someone may have booted it since the last look.
        self.refresh(true).await;
        let boot = Boot::default();
        let (backend, found) = {
            let mut state = self.state();
            let backend_index = state
                .entries
                .get(id)
                .ok_or(DeviceError::NoSuchDevice)?
                .backend;
            let entry = state.entries.get_mut(id).ok_or(DeviceError::NoSuchDevice)?;
            if entry.found.device.kind == DeviceKind::Phone {
                return Err(DeviceError::NotAllowed);
            }
            let status = entry.found.device.status;
            if entry.boot.is_some() || matches!(status, DeviceStatus::Live | DeviceStatus::Booting)
            {
                return Err(DeviceError::AlreadyRunning);
            }
            entry.boot = Some(boot.clone());
            entry.failure = None;
            entry.started_by_agent = agent.map(str::to_string);
            (
                Arc::clone(&self.0.backends[backend_index]),
                entry.found.clone(),
            )
        };
        self.publish();
        let service = self.clone();
        tokio::spawn(async move {
            service.boot(backend, found, boot.cancel).await;
            boot.done.cancel();
        });
        self.require(id)
    }

    async fn boot(&self, backend: Arc<dyn Backend>, found: Found, cancel: CancellationToken) {
        let id = found.device.id.clone();
        let mut boot = backend.boot(&found, cancel.clone());
        let mut timed_out = false;
        let result = tokio::select! {
            result = &mut boot => result,
            () = tokio::time::sleep(BOOT_TIMEOUT) => {
                timed_out = true;
                cancel.cancel();
                boot.await
            }
        };
        let cancelled = cancel.is_cancelled() && !timed_out;
        // Look before dropping the booting mark, so it doesn't flicker to stopped.
        self.refresh(true).await;
        if let Some(entry) = self.state().entries.get_mut(&id) {
            entry.boot = None;
            if timed_out {
                entry.failure = Some("It didn’t finish starting within 3 minutes".into());
            } else if let (Err(e), false) = (&result, cancelled) {
                entry.failure = Some(e.to_string());
            }
            // Only what we launched is the agent's to stop.
            if result != Ok(true) {
                entry.started_by_agent = None;
            }
        }
        self.publish();
    }

    /// Cancels a start and returns the device as it is once that is over, so
    /// the reply is never older than the change the list reports.
    pub async fn cancel_start(&self, id: &str) -> Result<Device> {
        let boot = self.state().entries.get(id).and_then(|e| e.boot.clone());
        if let Some(boot) = boot {
            boot.cancel.cancel();
            // A backend slow to give up must not hold the request for ever.
            let _ = tokio::time::timeout(CANCEL_WAIT, boot.done.cancelled()).await;
        }
        self.require(id)
    }

    /// Stops a running device, or cancels its start. An agent may only stop
    /// what it started and nobody else is using; the user needs `force` while
    /// an agent drives.
    pub async fn stop(&self, id: &str, agent: Option<&str>, force: bool) -> Result<Device> {
        let device = self.find(id).await?;
        if device.kind == DeviceKind::Phone {
            return Err(DeviceError::NotStoppable);
        }
        if agent.is_some() && device.started_by_agent.as_deref() != agent {
            return Err(DeviceError::NotYours);
        }
        self.with_control(id, |control| match (agent, control.holder()) {
            (Some(agent), _) => control.check_agent(agent),
            (None, Some(holder @ DeviceHolder::Agent { .. })) if !force => {
                Err(DeviceError::Held(Box::new(holder)))
            }
            _ => Ok(()),
        })??;
        if device.status == DeviceStatus::Booting {
            return self.cancel_start(id).await;
        }
        if device.status != DeviceStatus::Live {
            return Err(DeviceError::NotLive);
        }
        let (backend, found, open) = {
            let mut state = self.state();
            let entry = state.entries.get_mut(id).ok_or(DeviceError::NoSuchDevice)?;
            entry.stopping = true;
            entry.control.reset();
            (
                Arc::clone(&self.0.backends[entry.backend]),
                entry.found.clone(),
                entry.open.take(),
            )
        };
        if let Some(open) = open {
            self.close(id, open);
        }
        // Runs to its end even if the caller leaves, so the mark is cleared.
        let (service, stopped) = (self.clone(), id.to_string());
        tokio::spawn(async move {
            let result = backend.stop(&found).await;
            service.refresh(true).await;
            if let Some(entry) = service.state().entries.get_mut(&stopped) {
                entry.stopping = false;
            }
            result
        })
        .await
        .map_err(|_| DeviceError::Failed("stopping failed".into()))??;
        self.require(id)
    }
}
