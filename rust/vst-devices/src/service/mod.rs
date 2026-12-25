//! [`DeviceService`]: the one writer of device state. Lifecycle (start/stop)
//! is in [`lifecycle`], discovery in [`catalog`].

mod catalog;
mod control;
mod install;
mod lifecycle;
mod recording;
mod settings;
mod ui;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{
    Device, DeviceKind, DeviceList, DeviceRecording, DeviceStatus, ToolingNotice,
};

use crate::android::{AndroidBackend, AndroidOptions};
use crate::backend::{Backend, Found, Screen, Session};
use crate::control::Control;
use crate::error::{DeviceError, Result};
use crate::fake::FakeBackend;
use crate::helpers::Helpers;
use crate::input::{self, InputCommand};
use crate::ios::IosBackend;
use crate::stream::{StreamHub, Subscription};
use crate::viewer::Viewer;

const NOTICES: &str = include_str!("../../THIRD-PARTY-NOTICES.md");

pub type MachineName = Arc<dyn Fn() -> String + Send + Sync>;

pub struct ServiceConfig {
    /// The daemon's data folder.
    pub data_dir: PathBuf,
    /// Use the scripted devices instead of the real tools.
    pub fake: bool,
    pub machine: MachineName,
    pub android: AndroidOptions,
}

struct Open {
    session: Arc<dyn Session>,
    input: mpsc::Sender<InputCommand>,
}

/// A start under way.
#[derive(Clone, Default)]
struct Boot {
    cancel: CancellationToken,
    /// Cancelled once the outcome is in the entry and published.
    done: CancellationToken,
}

struct Entry {
    backend: usize,
    found: Found,
    /// From the open session; fresher than the listing.
    screen: Option<Screen>,
    /// Set while we are starting it.
    boot: Option<Boot>,
    failure: Option<String>,
    /// A stop is under way: no new session.
    stopping: bool,
    started_by_agent: Option<String>,
    open: Option<Open>,
    /// One session opens at a time.
    opening: Arc<tokio::sync::Mutex<()>>,
    control: Control,
    installing: bool,
    /// One install runs at a time.
    install: Arc<tokio::sync::Mutex<()>>,
    /// Phones only: the user's "Let agents use this phone".
    agents_allowed: bool,
}

impl Entry {
    fn new(backend: usize, found: Found) -> Self {
        Self {
            backend,
            found,
            screen: None,
            boot: None,
            failure: None,
            stopping: false,
            started_by_agent: None,
            open: None,
            opening: Arc::default(),
            control: Control::default(),
            installing: false,
            install: Arc::default(),
            agents_allowed: false,
        }
    }

    fn set_agents_allowed(&mut self, allowed: bool) {
        self.agents_allowed = allowed;
        let phone = self.found.device.kind == DeviceKind::Phone;
        self.control.bar_agents(phone && !allowed);
    }

    fn view(&self) -> Device {
        let mut d = self.found.device.clone();
        if self.boot.is_some() {
            d.status = DeviceStatus::Booting;
        } else if self.failure.is_some() && d.status != DeviceStatus::Live {
            d.status = DeviceStatus::Failed;
            d.failure.clone_from(&self.failure);
        }
        if let (DeviceStatus::Live, Some(s)) = (d.status, self.screen) {
            (d.width, d.height, d.rotation) = (Some(s.width), Some(s.height), Some(s.rotation));
        }
        if d.kind == DeviceKind::Phone {
            d.agents_allowed = Some(self.agents_allowed);
        }
        d.holder = self.control.holder();
        d.installing = self.installing.then_some(true);
        d.started_by_agent.clone_from(&self.started_by_agent);
        d
    }
}

#[derive(Default)]
struct State {
    entries: BTreeMap<String, Entry>,
    /// Per backend.
    notices: BTreeMap<usize, ToolingNotice>,
    /// Phones agents may use, stored in `devices.json`.
    allowed_phones: BTreeSet<String>,
    /// Devices being recorded now.
    recording: BTreeMap<String, DeviceRecording>,
}

struct Inner {
    backends: Vec<Arc<dyn Backend>>,
    state: Mutex<State>,
    /// When discovery last finished; held while one runs.
    refreshed: tokio::sync::Mutex<Option<tokio::time::Instant>>,
    changes: watch::Sender<DeviceList>,
    hub: StreamHub,
    helpers: Arc<Helpers>,
    adb_path: Arc<Mutex<Option<PathBuf>>>,
    /// Held from reading the settings until they are on disk.
    saving: tokio::sync::Mutex<()>,
    settings_file: PathBuf,
    data_dir: PathBuf,
    machine: MachineName,
    viewers: AtomicU64,
    recordings: recording::Recordings,
}

fn backends(
    fake: bool,
    android: AndroidOptions,
    dir: &Path,
    adb_path: Arc<Mutex<Option<PathBuf>>>,
    helpers: &Arc<Helpers>,
) -> Vec<Arc<dyn Backend>> {
    if fake {
        return vec![Arc::new(FakeBackend::new())];
    }
    let android = AndroidBackend::new(android, adb_path, dir.join("logs"), Arc::clone(helpers));
    let mut all: Vec<Arc<dyn Backend>> = vec![Arc::new(android)];
    if cfg!(target_os = "macos") {
        all.push(Arc::new(IosBackend::new(
            dir.join("run"),
            Arc::clone(helpers),
        )));
    }
    all
}

#[derive(Clone)]
pub struct DeviceService(Arc<Inner>);

impl DeviceService {
    pub fn new(config: ServiceConfig) -> Self {
        Self::build(config, None)
    }

    fn build(config: ServiceConfig, scripted: Option<Vec<Arc<dyn Backend>>>) -> Self {
        let dir = config.data_dir.join("devices");
        let helpers = Arc::new(Helpers::new(dir.join("helpers.json")));
        let settings_file = config.data_dir.join("devices.json");
        let stored = settings::load(&settings_file);
        let adb_path = Arc::new(Mutex::new(stored.adb_path()));
        let backends = scripted.unwrap_or_else(|| {
            backends(
                config.fake,
                config.android,
                &dir,
                Arc::clone(&adb_path),
                &helpers,
            )
        });
        let list = DeviceList {
            machine: (config.machine)(),
            ..DeviceList::default()
        };
        Self(Arc::new(Inner {
            backends,
            state: Mutex::new(State {
                allowed_phones: stored.agents_allowed_phones.into_iter().collect(),
                ..State::default()
            }),
            refreshed: tokio::sync::Mutex::new(None),
            changes: watch::channel(list).0,
            hub: StreamHub::default(),
            helpers,
            adb_path,
            saving: tokio::sync::Mutex::new(()),
            settings_file,
            data_dir: config.data_dir,
            machine: config.machine,
            viewers: AtomicU64::new(0),
            recordings: recording::Recordings::default(),
        }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn snapshot(&self) -> DeviceList {
        let state = self.state();
        DeviceList {
            machine: (self.0.machine)(),
            devices: state.entries.values().map(Entry::view).collect(),
            notices: state.notices.values().cloned().collect(),
            recording: state.recording.values().cloned().collect(),
        }
    }

    /// Tells subscribers when the list differs from what they last saw. The
    /// list is read while the channel is locked, so a newer one is never
    /// overwritten by an older. Don't call it holding the state lock.
    fn publish(&self) {
        self.0.changes.send_if_modified(|old| {
            let list = self.snapshot();
            let changed = *old != list;
            if changed {
                *old = list;
            }
            changed
        });
    }

    /// The list after each change.
    pub fn subscribe(&self) -> watch::Receiver<DeviceList> {
        self.0.changes.subscribe()
    }

    /// Looks again (at most once a second) and returns the list.
    pub async fn list(&self) -> DeviceList {
        self.refresh(false).await;
        self.snapshot()
    }

    pub fn is_stopping(&self, id: &str) -> bool {
        self.state().entries.get(id).is_some_and(|e| e.stopping)
    }

    pub fn device(&self, id: &str) -> Option<Device> {
        self.state().entries.get(id).map(Entry::view)
    }

    fn require(&self, id: &str) -> Result<Device> {
        self.device(id).ok_or(DeviceError::NoSuchDevice)
    }

    /// A device by id, looking again when it is unknown.
    pub async fn find(&self, id: &str) -> Result<Device> {
        if self.device(id).is_none() {
            self.refresh(false).await;
        }
        self.require(id)
    }

    /// The open session of a live device, opening it on first use. A caller
    /// that gives up doesn't leave the opening half done.
    async fn open(&self, id: &str) -> Result<(Arc<dyn Session>, mpsc::Sender<InputCommand>)> {
        let (service, id) = (self.clone(), id.to_string());
        tokio::spawn(async move { service.open_now(&id).await })
            .await
            .map_err(|_| DeviceError::Failed("opening the device failed".into()))?
    }

    async fn open_now(&self, id: &str) -> Result<(Arc<dyn Session>, mpsc::Sender<InputCommand>)> {
        let device = self.find(id).await?;
        if device.status != DeviceStatus::Live {
            return Err(DeviceError::NotLive);
        }
        let opening = self.state().entries.get(id).map(|e| Arc::clone(&e.opening));
        let opening = opening.ok_or(DeviceError::NoSuchDevice)?;
        let _one = opening.lock().await;
        let (backend, found, dead) = {
            let mut state = self.state();
            let entry = state.entries.get_mut(id).ok_or(DeviceError::NoSuchDevice)?;
            if entry.stopping {
                return Err(DeviceError::NotLive);
            }
            if let Some(open) = entry.open.as_ref().filter(|o| o.session.healthy()) {
                return Ok((Arc::clone(&open.session), open.input.clone()));
            }
            (
                Arc::clone(&self.0.backends[entry.backend]),
                entry.found.clone(),
                entry.open.take(),
            )
        };
        if let Some(dead) = dead {
            self.close(id, dead);
        }
        let session = backend.open(&found).await?;
        let screen = session.screen().await.ok();
        let input = input::spawn(Arc::clone(&session));
        let stored = {
            let mut state = self.state();
            match state.entries.get_mut(id) {
                Some(entry) if entry.found.address == found.address => {
                    entry.screen = screen;
                    entry.open = Some(Open {
                        session: Arc::clone(&session),
                        input: input.clone(),
                    });
                    true
                }
                _ => false,
            }
        };
        if !stored {
            session.close().await;
            return Err(DeviceError::NotLive);
        }
        self.publish();
        Ok((session, input))
    }

    /// Video of a live device at a size bucket. Runs to its end even when the
    /// caller gives up; an unwanted stream then lingers and stops.
    pub async fn stream(&self, id: &str, size: Option<u32>) -> Result<Subscription> {
        let (service, id) = (self.clone(), id.to_string());
        let opened = tokio::spawn(async move {
            let (session, _) = service.open(&id).await?;
            service.0.hub.subscribe((id, size), &session).await
        });
        opened
            .await
            .map_err(|_| DeviceError::Failed("starting the video failed".into()))?
    }

    pub fn viewer(&self, id: &str) -> Viewer {
        let owner = self.0.viewers.fetch_add(1, Ordering::Relaxed);
        Viewer::new(self.clone(), id.to_string(), owner)
    }

    /// Whether agents may touch or look at this device at all.
    pub async fn agent_may_use(&self, id: &str) -> Result<()> {
        self.find(id).await?;
        let (backend, found) = {
            let state = self.state();
            let entry = state.entries.get(id).ok_or(DeviceError::NoSuchDevice)?;
            if entry.found.device.kind != DeviceKind::Phone {
                return Ok(());
            }
            if !entry.agents_allowed {
                return Err(DeviceError::AgentsNotAllowed);
            }
            (
                Arc::clone(&self.0.backends[entry.backend]),
                entry.found.clone(),
            )
        };
        // Nobody may be watching the list: an address can have changed hands.
        backend.verify(&found).await
    }

    /// Agents don't type into a lock screen: asked afresh each time.
    async fn refuse_locked(&self, id: &str) -> Result<()> {
        let (backend, found) = {
            let state = self.state();
            let entry = state.entries.get(id).ok_or(DeviceError::NoSuchDevice)?;
            (
                Arc::clone(&self.0.backends[entry.backend]),
                entry.found.clone(),
            )
        };
        match backend.locked(&found).await? {
            true => Err(DeviceError::Locked),
            false => Ok(()),
        }
    }

    /// A PNG of a live device.
    pub async fn screenshot(&self, id: &str) -> Result<Vec<u8>> {
        let (session, _) = self.open(id).await?;
        session.screenshot().await
    }

    /// Boot work: reaps helpers a previous run left behind and writes out the
    /// licences of what we vendor.
    pub async fn boot_cleanup(&self) {
        self.0.helpers.reap().await;
        let dir = self.0.data_dir.join("devices");
        let written = async {
            tokio::fs::create_dir_all(&dir).await?;
            tokio::fs::write(dir.join("THIRD-PARTY-NOTICES.md"), NOTICES).await
        };
        if let Err(e) = written.await {
            tracing::warn!("[devices] could not write the third-party notices: {e}");
        }
    }

    /// Looks for devices every few seconds while someone is connected, and
    /// lets go of quiet holds whether or not anyone is.
    pub fn start_poller(&self, clients: impl Fn() -> usize + Send + 'static) -> JoinHandle<()> {
        let service = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(3));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                service.expire();
                if clients() > 0 {
                    service.refresh(false).await;
                }
            }
        })
    }

    /// Ends streams and helpers. Emulators and simulators stay running and are
    /// found again by the next daemon.
    pub async fn shutdown(&self) {
        self.stop_recordings().await;
        self.0.hub.close_all();
        let open: Vec<Open> = self
            .state()
            .entries
            .values_mut()
            .filter_map(|e| e.open.take())
            .collect();
        let closing: Vec<_> = open
            .into_iter()
            .map(|o| tokio::spawn(async move { o.session.close().await }))
            .collect();
        let all = async {
            for task in closing {
                // A panic in one must not stop the others.
                let _ = task.await;
            }
        };
        if tokio::time::timeout(std::time::Duration::from_secs(5), all)
            .await
            .is_err()
        {
            tracing::warn!("[devices] sessions did not close in time");
        }
        self.0.helpers.kill_all().await;
    }
}

#[cfg(test)]
mod tests;
