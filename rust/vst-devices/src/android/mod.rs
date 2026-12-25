//! Android: discovery, boot and stop through `adb` and `emulator`; video and
//! input through scrcpy's server.

mod adb;
mod avd;
mod boot;
mod helper;
mod keymap;
mod protocol;
mod server;
mod session;
mod source;
mod tree;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{
    Device, DeviceKind, DevicePlatform, DeviceStatus, ToolingKind, ToolingNotice,
};

use crate::backend::{Backend, Found, Listing, Screen, Session};
use crate::checkout::BuiltFrom;
use crate::error::{DeviceError, Result};
use crate::helpers::Helpers;
use crate::tools;
pub use adb::Adb;

const INSTALL_TIMEOUT: Duration = Duration::from_secs(300);
/// A listed device that takes longer to describe itself isn't answering.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

/// How the daemon (or a test) configures the Android backend.
#[derive(Clone, Debug, Default)]
pub struct AndroidOptions {
    /// Restricts every adb command to these serials. Host tests set it so that
    /// no other device is ever touched.
    pub only_serials: Option<Vec<String>>,
    /// The console port to start an emulator on (serial `emulator-<port>`).
    pub emulator_port: Option<u16>,
}

pub struct AndroidBackend {
    options: AndroidOptions,
    /// Set from the Devices settings; wins over the lookup.
    adb_path: Arc<Mutex<Option<PathBuf>>>,
    emulators: boot::Emulators,
    helpers: Arc<Helpers>,
    identities: Identities,
    sources: Arc<source::Sources>,
}

impl AndroidBackend {
    pub fn new(
        options: AndroidOptions,
        adb_path: Arc<Mutex<Option<PathBuf>>>,
        log_dir: PathBuf,
        helpers: Arc<Helpers>,
    ) -> Self {
        Self {
            options,
            adb_path,
            emulators: boot::Emulators::new(log_dir),
            helpers,
            identities: Mutex::default(),
            sources: Arc::default(),
        }
    }

    fn adb(&self) -> Option<Adb> {
        let configured = self
            .adb_path
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        configured
            .filter(|p| tools::is_executable(p))
            .or_else(|| tools::find("adb"))
            .map(|path| Adb::new(path, self.options.only_serials.clone()))
    }

    fn required_adb(&self) -> Result<Adb> {
        self.adb()
            .ok_or_else(|| DeviceError::ToolingMissing("adb isn't installed".into()))
    }
}

fn device(id: String, name: String, kind: DeviceKind, status: DeviceStatus) -> Device {
    Device {
        id,
        name,
        kind,
        platform: DevicePlatform::Android,
        status,
        os_version: None,
        width: None,
        height: None,
        rotation: None,
        holder: None,
        app: None,
        screen: None,
        locked: None,
        app_closed: None,
        installing: None,
        view_only: None,
        agents_allowed: None,
        started_by_agent: None,
        failure: None,
    }
}

fn with_screen(mut device: Device, screen: Option<Screen>) -> Device {
    if let Some(s) = screen {
        (device.width, device.height, device.rotation) =
            (Some(s.width), Some(s.height), Some(s.rotation));
    }
    device
}

/// What each serial last said about itself, for when it doesn't answer.
type Identities = Mutex<HashMap<String, adb::Properties>>;

fn cached(identities: &Identities) -> MutexGuard<'_, HashMap<String, adb::Properties>> {
    identities
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// `adb-<serial>-<random>._adb-tls-connect._tcp`, how adb names a phone paired
/// over Wi-Fi: the serial is known even before the phone answers.
fn mdns_serial(address: &str) -> Option<String> {
    let (name, _) = address.strip_prefix("adb-")?.split_once("._adb")?;
    name.rsplit_once('-').map(|(serial, _)| serial.to_string())
}

fn over_network(address: Option<&str>) -> bool {
    address.is_some_and(|a| a.contains(':') || a.contains("._adb"))
}

/// Lists one device once: the address that works wins, then the cable.
fn merge_address(found: &mut Vec<Found>, new: Found) {
    let Some(old) = found.iter_mut().find(|f| f.device.id == new.device.id) else {
        return found.push(new);
    };
    let live = |f: &Found| f.device.status == DeviceStatus::Live;
    let cable = |f: &Found| !over_network(f.address.as_deref());
    if (live(&new), cable(&new)) > (live(old), cable(old)) {
        *old = new;
    }
}

/// Whether a reported serial tells one phone from every other: some makers
/// ship none, or the same one on every unit.
fn real_serial(serial: &str) -> bool {
    let placeholder = ["unknown", "0123456789abcdef", "123456789abcdef"]
        .contains(&serial.to_ascii_lowercase().as_str());
    let one_character = serial.chars().all(|c| serial.starts_with(c));
    !(placeholder || one_character || over_network(Some(serial)))
}

/// The id of the phone at `address`. One without a serial of its own goes by
/// the address, and is weak.
fn phone_id(props: &adb::Properties, address: &str) -> String {
    let serial = props.serial.clone().or_else(|| mdns_serial(address));
    format!("phone:{}", serial.as_deref().unwrap_or(address))
}

/// What a device that answered said.
struct Answer {
    props: adb::Properties,
    screen: Option<Screen>,
    locked: Option<bool>,
}

async fn ask(adb: Adb, serial: String, limit: Duration) -> Option<Answer> {
    let answer = async {
        let props = adb.properties(&serial).await.ok()?;
        let screen = adb.screen(&serial).await.ok();
        let phone = !adb::is_emulator(&serial);
        let locked = match phone {
            true => adb.locked(&serial).await.ok(),
            false => None,
        };
        Some(Answer {
            props,
            screen,
            locked,
        })
    };
    tokio::time::timeout(limit, answer).await.ok()?
}

/// The entries adb lists, described. Phones are keyed by hardware serial so
/// that one phone on USB and Wi-Fi is listed once. A device that hasn't
/// described itself within `limit` isn't answering.
async fn running(adb: &Adb, identities: &Identities, limit: Duration) -> Result<Vec<Found>> {
    let listing = adb.devices().await?;
    cached(identities).retain(|serial, _| listing.iter().any(|l| &l.serial == serial));
    // All at once, so one silent device doesn't hold up the others.
    let asking: Vec<_> = listing
        .into_iter()
        .map(|listed| {
            let answer = (listed.status() == DeviceStatus::Live)
                .then(|| tokio::spawn(ask(adb.clone(), listed.serial.clone(), limit)));
            (listed, answer)
        })
        .collect();
    let mut found: Vec<Found> = Vec::new();
    for (listed, answer) in asking {
        let emulator = adb::is_emulator(&listed.serial);
        let mut status = listed.status();
        let answer = match answer {
            Some(task) => task.await.ok().flatten(),
            None => None,
        };
        let (asked, screen, locked) = match answer {
            Some(a) => (Some(a.props), a.screen, a.locked),
            None => (None, None, None),
        };
        // adb sees the phone but gets no reply.
        if status == DeviceStatus::Live && asked.is_none() && !emulator {
            status = DeviceStatus::NotAnswering;
        }
        let props = match asked {
            Some(props) => {
                cached(identities).insert(listed.serial.clone(), props.clone());
                props
            }
            None => cached(identities)
                .get(&listed.serial)
                .cloned()
                .unwrap_or_default(),
        };
        let weak = !emulator && !props.serial.as_deref().is_some_and(real_serial);
        let entry = if emulator {
            // Without its AVD name an emulator has no identity; it is booting.
            let Some(avd) = props.avd.clone() else {
                continue;
            };
            device(
                format!("avd:{avd}"),
                avd.replace('_', " "),
                DeviceKind::Emulator,
                status,
            )
        } else {
            let name = props.model.clone().unwrap_or_else(|| listed.name());
            let id = phone_id(&props, &listed.serial);
            device(id, name, DeviceKind::Phone, status)
        };
        let mut entry = with_screen(entry, screen);
        entry.locked = locked;
        entry.os_version = props.release.map(|r| format!("Android {r}"));
        let new = Found {
            device: entry,
            address: Some(listed.serial),
            weak,
        };
        merge_address(&mut found, new);
    }
    Ok(found)
}

/// A serial is only an address: another device may be behind it now.
async fn verify(adb: &Adb, serial: &str, id: &str) -> Result<()> {
    let props = adb.properties(serial).await?;
    let same = match id.split_once(':') {
        Some(("avd", avd)) => props.avd.as_deref() == Some(avd),
        Some(("phone", _)) => phone_id(&props, serial) == id,
        _ => false,
    };
    if same {
        Ok(())
    } else {
        Err(DeviceError::Failed(
            "another device is now at this address".into(),
        ))
    }
}

#[async_trait]
impl Backend for AndroidBackend {
    fn platform(&self) -> DevicePlatform {
        DevicePlatform::Android
    }

    async fn list(&self) -> Result<Listing> {
        let Some(adb) = self.adb() else {
            let notice = ToolingNotice {
                platform: DevicePlatform::Android,
                kind: ToolingKind::MissingAdb,
                detail: "adb isn't installed".into(),
            };
            return Ok(Listing {
                devices: Vec::new(),
                notice: Some(notice),
            });
        };
        let mut devices = running(&adb, &self.identities, ANSWER_TIMEOUT).await?;
        for avd in avd::list().await? {
            let id = format!("avd:{}", avd.name);
            if devices.iter().all(|f| f.device.id != id) {
                let mut off = device(
                    id,
                    avd.name.replace('_', " "),
                    DeviceKind::Emulator,
                    DeviceStatus::Stopped,
                );
                off.os_version = avd.os_version;
                devices.push(Found {
                    device: off,
                    address: None,
                    weak: false,
                });
            }
        }
        Ok(Listing {
            devices,
            notice: None,
        })
    }

    async fn boot(&self, found: &Found, cancel: CancellationToken) -> Result<bool> {
        let adb = self.required_adb()?;
        let avd = found
            .device
            .id
            .strip_prefix("avd:")
            .ok_or(DeviceError::NotAllowed)?;
        self.emulators
            .boot(&adb, avd, self.options.emulator_port, cancel)
            .await
    }

    async fn stop(&self, found: &Found) -> Result<()> {
        let adb = self.required_adb()?;
        let serial = found.address.as_deref().ok_or(DeviceError::NotLive)?;
        let avd = found
            .device
            .id
            .strip_prefix("avd:")
            .ok_or(DeviceError::NotStoppable)?;
        verify(&adb, serial, &found.device.id).await?;
        self.emulators.stop(&adb, serial, avd).await
    }

    async fn open(&self, found: &Found) -> Result<Arc<dyn Session>> {
        let adb = self.required_adb()?;
        let serial = found.address.clone().ok_or(DeviceError::NotLive)?;
        verify(&adb, &serial, &found.device.id).await?;
        let id = found.device.id.clone();
        let helpers = Arc::clone(&self.helpers);
        let sources = Arc::clone(&self.sources);
        let session = session::AndroidSession::open(adb, serial, id, helpers, sources).await?;
        Ok(Arc::new(session))
    }

    async fn verify(&self, found: &Found) -> Result<()> {
        let serial = found.address.as_deref().ok_or(DeviceError::NotLive)?;
        verify(&self.required_adb()?, serial, &found.device.id).await
    }

    async fn locked(&self, found: &Found) -> Result<bool> {
        if found.device.kind != DeviceKind::Phone {
            return Ok(false);
        }
        let serial = found.address.as_deref().ok_or(DeviceError::NotLive)?;
        self.required_adb()?.locked(serial).await
    }

    async fn install(
        &self,
        found: &Found,
        package: &Path,
        built: &BuiltFrom,
        source_lines: bool,
    ) -> Result<()> {
        let adb = self.required_adb()?;
        let serial = found.address.as_deref().ok_or(DeviceError::NotLive)?;
        verify(&adb, serial, &found.device.id).await?;
        let package = package
            .to_str()
            .ok_or_else(|| DeviceError::BadPackage("the path isn't text".into()))?;
        // `adb` itself reads the file: nothing goes through a device shell.
        let before = source::packages(&adb, serial).await;
        adb.on(serial, &["install", "-r", package], INSTALL_TIMEOUT)
            .await?;
        let built = source_lines.then_some(built);
        self.sources.installed(&adb, serial, before, built).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
