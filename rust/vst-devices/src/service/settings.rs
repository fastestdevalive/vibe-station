//! `<data dir>/devices.json`: the Devices settings.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use vst_types::devices::{Device, DeviceKind, DeviceSettings};

use super::DeviceService;
use crate::error::{DeviceError, Result};
use crate::tools;

/// What `devices.json` holds.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Stored {
    adb_path: Option<String>,
    pub agents_allowed_phones: Vec<String>,
}

impl Stored {
    pub fn adb_path(&self) -> Option<PathBuf> {
        self.adb_path.as_deref().map(PathBuf::from)
    }
}

pub(super) fn load(file: &Path) -> Stored {
    std::fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

impl DeviceService {
    pub fn settings(&self) -> DeviceSettings {
        let adb = self
            .0
            .adb_path
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        DeviceSettings {
            adb_path: adb.map(|p| p.to_string_lossy().into_owned()),
        }
    }

    /// Stores the settings; an empty adb path returns to the automatic lookup.
    pub async fn set_settings(&self, settings: DeviceSettings) -> Result<DeviceSettings> {
        let adb_path = settings
            .adb_path
            .filter(|p| !p.trim().is_empty())
            .map(PathBuf::from);
        if let Some(path) = &adb_path {
            let named_adb = path.file_name().is_some_and(|n| n == "adb");
            if !path.is_absolute() || !named_adb || !tools::is_executable(path) {
                return Err(DeviceError::BadPath(
                    "expected the full path of an adb program".into(),
                ));
            }
        }
        let stored = DeviceSettings {
            adb_path: adb_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
        };
        let saving = self.0.saving.lock().await;
        self.save(stored.adb_path.clone()).await?;
        *self
            .0
            .adb_path
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = adb_path;
        drop(saving);
        self.refresh(true).await;
        Ok(stored)
    }

    /// Writes the current settings; call with `saving` held.
    async fn save(&self, adb_path: Option<String>) -> Result<()> {
        let phones = self.state().allowed_phones.clone();
        self.write(adb_path, phones).await
    }

    async fn write(&self, adb_path: Option<String>, phones: BTreeSet<String>) -> Result<()> {
        let stored = Stored {
            adb_path,
            agents_allowed_phones: phones.into_iter().collect(),
        };
        let fail =
            |e: std::io::Error| DeviceError::Failed(format!("couldn't save the setting: {e}"));
        let json = serde_json::to_vec_pretty(&stored).map_err(|e| fail(e.into()))?;
        let temporary = self.0.settings_file.with_extension("json.tmp");
        tokio::fs::write(&temporary, json).await.map_err(fail)?;
        tokio::fs::rename(&temporary, &self.0.settings_file)
            .await
            .map_err(fail)
    }

    /// Saves until it works: a restart must not let agents back in.
    fn keep_saving(&self) {
        let service = self.clone();
        tokio::spawn(async move {
            let mut pause = Duration::from_secs(1);
            loop {
                tokio::time::sleep(pause).await;
                let _saving = service.0.saving.lock().await;
                if service.save(service.settings().adb_path).await.is_ok() {
                    break;
                }
                pause = (pause * 2).min(Duration::from_secs(60));
            }
        });
    }

    fn apply_agents_allowed(&self, id: &str, allowed: bool) {
        {
            let mut state = self.state();
            if allowed {
                state.allowed_phones.insert(id.to_string());
            } else {
                state.allowed_phones.remove(id);
            }
            if let Some(entry) = state.entries.get_mut(id) {
                entry.set_agents_allowed(allowed);
            }
        }
        self.publish();
    }

    /// The user's "Let agents use this phone". On only once it is saved; off at
    /// once, ending an agent's hold.
    pub async fn set_agents_allowed(&self, id: &str, allowed: bool) -> Result<Device> {
        if self.find(id).await?.kind != DeviceKind::Phone {
            return Err(DeviceError::Invalid("only a phone needs this".into()));
        }
        let _saving = self.0.saving.lock().await;
        if !allowed {
            self.apply_agents_allowed(id, false);
            if self.save(self.settings().adb_path).await.is_err() {
                self.keep_saving();
                return Err(DeviceError::NotSaved);
            }
            return self.require(id);
        }
        if self.state().entries.get(id).is_some_and(|e| e.found.weak) {
            return Err(DeviceError::Invalid(
                "this phone reports no serial of its own, so agents can't be let in".into(),
            ));
        }
        let mut phones = self.state().allowed_phones.clone();
        phones.insert(id.to_string());
        self.write(self.settings().adb_path, phones).await?;
        self.apply_agents_allowed(id, true);
        self.require(id)
    }
}
