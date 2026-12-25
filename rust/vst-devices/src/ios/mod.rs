//! iOS simulators: `simctl` for listing and power, idb_companion (over a Unix
//! socket) for video and input. Ported from zoes-device `ios/` (MIT).

mod companion;
mod keymap;
mod proto;
mod session;
mod simctl;
mod tree;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{DevicePlatform, ToolingKind, ToolingNotice};

use crate::backend::{Backend, Found, Listing, Session};
use crate::checkout::BuiltFrom;
use crate::error::{DeviceError, Result};
use crate::helpers::Helpers;
use crate::tools;

pub struct IosBackend {
    /// Holds the companions' sockets and logs (mode 0700).
    run_dir: PathBuf,
    helpers: Arc<Helpers>,
}

impl IosBackend {
    pub fn new(run_dir: PathBuf, helpers: Arc<Helpers>) -> Self {
        Self { run_dir, helpers }
    }
}

fn notice(kind: ToolingKind, detail: &str) -> Option<ToolingNotice> {
    Some(ToolingNotice {
        platform: DevicePlatform::Ios,
        kind,
        detail: detail.into(),
    })
}

#[async_trait]
impl Backend for IosBackend {
    fn platform(&self) -> DevicePlatform {
        DevicePlatform::Ios
    }

    async fn list(&self) -> Result<Listing> {
        match simctl::list().await {
            Ok(devices) => {
                // Without idb_companion simulators can be started but not shown.
                let notice = tools::find("idb_companion").is_none().then(|| {
                    notice(
                        ToolingKind::MissingIdb,
                        "brew install facebook/fb/idb-companion",
                    )
                });
                Ok(Listing {
                    devices,
                    notice: notice.flatten(),
                })
            }
            Err(DeviceError::ToolingMissing(detail)) => Ok(Listing {
                devices: Vec::new(),
                notice: notice(ToolingKind::MissingXcode, &detail),
            }),
            Err(e) => Err(e),
        }
    }

    async fn boot(&self, found: &Found, cancel: CancellationToken) -> Result<bool> {
        let udid = udid(found)?;
        let launched = simctl::boot(udid).await?;
        let ready = tokio::select! {
            ready = simctl::wait_booted(udid) => ready,
            () = cancel.cancelled() => Err(DeviceError::Failed("start cancelled".into())),
        };
        if let Err(e) = ready {
            // A simulator someone else booted stays.
            if launched {
                simctl::shutdown(udid).await?;
            }
            return Err(e);
        }
        Ok(launched)
    }

    async fn stop(&self, found: &Found) -> Result<()> {
        simctl::shutdown(udid(found)?).await
    }

    async fn open(&self, found: &Found) -> Result<Arc<dyn Session>> {
        let udid = udid(found)?;
        let binary = tools::find("idb_companion")
            .ok_or_else(|| DeviceError::ToolingMissing("idb_companion isn't installed".into()))?;
        let session =
            session::IosSession::open(udid, &binary, &self.run_dir, Arc::clone(&self.helpers))
                .await?;
        Ok(Arc::new(session))
    }

    async fn install(
        &self,
        found: &Found,
        package: &Path,
        _built: &BuiltFrom,
        _source_lines: bool,
    ) -> Result<()> {
        simctl::install(udid(found)?, package).await
    }
}

/// The UDID in a `sim:<udid>` id.
fn udid(found: &Found) -> Result<&str> {
    found
        .device
        .id
        .strip_prefix("sim:")
        .ok_or(DeviceError::NotAllowed)
}
