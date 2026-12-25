//! `vst device install`: its own per-device operation. Control is taken like
//! any input, but a take-over doesn't stop an install already running.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio_util::sync::CancellationToken;
use vst_types::devices::{AgentAction, DeviceInstallResponse, DevicePlatform, DeviceStatus};

use super::DeviceService;
use crate::checkout::built_from;
use crate::error::{DeviceError, Result};

/// An `.apk` file for Android, an `.app` folder for a simulator.
async fn check_package(platform: DevicePlatform, package: &Path) -> Result<()> {
    let (extension, folder, wanted) = match platform {
        DevicePlatform::Android => ("apk", false, "expected an .apk file"),
        DevicePlatform::Ios => ("app", true, "expected a simulator .app folder"),
    };
    let meta = tokio::fs::metadata(package)
        .await
        .map_err(|_| DeviceError::BadPackage("there is nothing at that path".into()))?;
    let right = package.is_absolute()
        && package.extension().is_some_and(|e| e == extension)
        && meta.is_dir() == folder;
    right
        .then_some(())
        .ok_or_else(|| DeviceError::BadPackage(wanted.into()))
}

impl DeviceService {
    /// Takes control; for an agent, the token that says it still has it.
    fn claim_for_install(
        &self,
        id: &str,
        agent: Option<&str>,
    ) -> Result<Option<CancellationToken>> {
        self.with_control(id, |control| match agent {
            Some(agent) => control
                .agent_act(agent, Some(AgentAction::Installing), None)
                .map(Some),
            None => {
                control.user_take(false);
                Ok(None)
            }
        })?
    }

    /// Whether the caller still has the control it claimed: it may have changed
    /// while another install ran. Claims nothing.
    fn still_in_control(
        &self,
        id: &str,
        agent: Option<&str>,
        stop: Option<&CancellationToken>,
    ) -> Result<()> {
        match (agent, stop) {
            (Some(agent), Some(stop)) => {
                if stop.is_cancelled() {
                    return Err(self.stopped(id));
                }
                let installing = Some(AgentAction::Installing);
                self.with_control(id, |c| c.agent_alive(agent, installing))
            }
            _ => self.with_control(id, |c| c.check_user())?,
        }
    }

    fn set_installing(&self, id: &str, installing: bool) {
        if let Some(entry) = self.state().entries.get_mut(id) {
            entry.installing = installing;
        }
        self.publish();
    }

    /// Installs the package at `package`, an absolute path on this machine.
    /// `source_lines` lets the app report where its elements come from. Runs to its end even if the caller leaves.
    pub async fn install(
        &self,
        id: &str,
        agent: Option<&str>,
        package: PathBuf,
        source_lines: bool,
    ) -> Result<DeviceInstallResponse> {
        if agent.is_some() {
            self.agent_may_use(id).await?;
        }
        let device = self.find(id).await?;
        if device.status != DeviceStatus::Live {
            return Err(DeviceError::NotLive);
        }
        check_package(device.platform, &package).await?;
        if agent.is_some() {
            self.refuse_locked(id).await?;
        }
        let stop = self.claim_for_install(id, agent)?;
        let (service, id, agent) = (self.clone(), id.to_string(), agent.map(str::to_string));
        let installed = tokio::spawn(async move {
            service
                .install_now(&id, agent.as_deref(), stop, &package, source_lines)
                .await
        });
        installed
            .await
            .map_err(|_| DeviceError::Failed("installing failed".into()))?
    }

    async fn install_now(
        &self,
        id: &str,
        agent: Option<&str>,
        stop: Option<CancellationToken>,
        package: &Path,
        source_lines: bool,
    ) -> Result<DeviceInstallResponse> {
        let one = self.state().entries.get(id).map(|e| Arc::clone(&e.install));
        let one = one.ok_or(DeviceError::NoSuchDevice)?;
        let _one = one.lock().await;
        self.still_in_control(id, agent, stop.as_ref())?;
        let (backend, found) = {
            let state = self.state();
            let entry = state.entries.get(id).ok_or(DeviceError::NoSuchDevice)?;
            (
                Arc::clone(&self.0.backends[entry.backend]),
                entry.found.clone(),
            )
        };
        self.set_installing(id, true);
        let built = built_from(package).await;
        let result = backend.install(&found, package, &built, source_lines).await;
        // Count the quiet time from here, before the hold can expire again.
        if let Some(agent) = agent {
            if let Some(entry) = self.state().entries.get_mut(id) {
                entry.control.agent_alive(agent, None);
            }
        }
        self.set_installing(id, false);
        result.map(|()| DeviceInstallResponse {
            commit: built.commit,
            worktree: built.worktree,
        })
    }
}
