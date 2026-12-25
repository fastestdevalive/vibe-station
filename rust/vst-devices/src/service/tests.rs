//! Against a backend whose listing and boot are scripted.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{DevicePlatform, DeviceStatus};

use super::*;
use crate::backend::Listing;
use vst_types::devices::DeviceAction;

const ID: &str = "avd:Fake_Pixel";

struct Script {
    phone: bool,
    locked: bool,
    /// The listing is empty: unplugged.
    gone: bool,
    status: DeviceStatus,
    broken: bool,
    /// What `boot` answers: did this call launch it.
    launches: bool,
    /// How often the backend was asked for its whole list.
    lists: usize,
    /// Another device answers at the address now.
    moved: bool,
}

struct Scripted(Arc<Mutex<Script>>, FakeBackend);

impl Scripted {
    async fn found(&self) -> Found {
        let listing = self.1.list().await.expect("list");
        let mut found = listing
            .devices
            .into_iter()
            .find(|f| f.device.id == ID)
            .expect("fake");
        found.device.status = self.0.lock().expect("lock").status;
        found.weak = false;
        found.address =
            (found.device.status == DeviceStatus::Live).then(|| "emulator-5590".to_string());
        found
    }
}

#[async_trait]
impl Backend for Scripted {
    fn platform(&self) -> DevicePlatform {
        DevicePlatform::Android
    }
    async fn list(&self) -> Result<Listing> {
        self.0.lock().expect("lock").lists += 1;
        if self.0.lock().expect("lock").broken {
            return Err(DeviceError::Failed("adb did not answer".into()));
        }
        let phone = self.0.lock().expect("lock").phone;
        let mut found = self.found().await;
        if phone {
            found.device.kind = DeviceKind::Phone;
            (found.device.width, found.device.height) = (Some(400), Some(800));
        }
        Ok(Listing {
            devices: if self.0.lock().expect("lock").gone {
                Vec::new()
            } else {
                vec![found]
            },
            notice: None,
        })
    }
    async fn boot(&self, _: &Found, _: CancellationToken) -> Result<bool> {
        let mut script = self.0.lock().expect("lock");
        script.status = DeviceStatus::Live;
        Ok(script.launches)
    }
    async fn stop(&self, _: &Found) -> Result<()> {
        self.0.lock().expect("lock").status = DeviceStatus::Stopped;
        Ok(())
    }
    async fn open(&self, found: &Found) -> Result<Arc<dyn Session>> {
        self.1.open(found).await
    }
    async fn verify(&self, _: &Found) -> Result<()> {
        match self.0.lock().expect("lock").moved {
            true => Err(DeviceError::Failed("another device".into())),
            false => Ok(()),
        }
    }
    async fn locked(&self, _: &Found) -> Result<bool> {
        Ok(self.0.lock().expect("lock").locked)
    }
    async fn install(
        &self,
        found: &Found,
        package: &std::path::Path,
        built: &crate::checkout::BuiltFrom,
        source_lines: bool,
    ) -> Result<()> {
        self.1.install(found, package, built, source_lines).await
    }
}

fn service(dir: &std::path::Path, script: &Arc<Mutex<Script>>) -> DeviceService {
    let config = ServiceConfig {
        data_dir: dir.to_path_buf(),
        fake: true,
        machine: Arc::new(String::new),
        android: AndroidOptions::default(),
    };
    let backend = Scripted(Arc::clone(script), FakeBackend::new());
    DeviceService::build(config, Some(vec![Arc::new(backend)]))
}

fn script(status: DeviceStatus, launches: bool) -> Arc<Mutex<Script>> {
    Arc::new(Mutex::new(Script {
        phone: false,
        locked: false,
        gone: false,
        status,
        broken: false,
        launches,
        lists: 0,
        moved: false,
    }))
}

async fn settled(service: &DeviceService) -> Device {
    let mut changes = service.subscribe();
    loop {
        let now = service.device(ID).expect("device");
        if now.status != DeviceStatus::Booting {
            return now;
        }
        changes.changed().await.expect("changes");
    }
}

#[tokio::test]
async fn only_what_an_agent_launched_is_its_to_stop() {
    let dir = tempfile::tempdir().expect("tempdir");
    for launched in [false, true] {
        let service = service(dir.path(), &script(DeviceStatus::Stopped, launched));
        service.start(ID, Some("s1")).await.expect("start");
        let device = settled(&service).await;
        assert_eq!(device.status, DeviceStatus::Live);
        assert_eq!(device.started_by_agent.is_some(), launched);
        assert_eq!(service.stop(ID, Some("s1"), false).await.is_ok(), launched);
    }
}

#[tokio::test]
async fn start_looks_again_and_refuses_one_that_is_booting() {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = script(DeviceStatus::Stopped, true);
    let service = service(dir.path(), &script);
    service.list().await;
    script.lock().expect("lock").status = DeviceStatus::Booting;
    assert_eq!(
        service.start(ID, Some("s1")).await,
        Err(DeviceError::AlreadyRunning)
    );
}

#[tokio::test]
async fn a_failed_listing_keeps_the_devices_and_their_sessions() {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = script(DeviceStatus::Live, true);
    let service = service(dir.path(), &script);
    service.list().await;
    let (session, _) = service.open(ID).await.expect("open");
    script.lock().expect("lock").broken = true;
    service.refresh(true).await;
    assert_eq!(service.device(ID).expect("kept").status, DeviceStatus::Live);
    let (again, _) = service.open(ID).await.expect("open");
    assert!(Arc::ptr_eq(&session, &again));
}

#[tokio::test]
async fn an_unplugged_phone_stays_listed_and_returns() {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = script(DeviceStatus::Live, true);
    script.lock().expect("lock").phone = true;
    let service = service(dir.path(), &script);
    service.list().await;
    script.lock().expect("lock").gone = true;
    service.refresh(true).await;
    let kept = service.device(ID).expect("kept");
    assert_eq!(kept.status, DeviceStatus::Disconnected);
    assert!(kept.width.is_some());
    script.lock().expect("lock").gone = false;
    service.refresh(true).await;
    assert_eq!(service.device(ID).expect("back").status, DeviceStatus::Live);
}

#[tokio::test]
async fn agents_need_a_saved_yes_and_an_unlocked_phone() {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = script(DeviceStatus::Live, true);
    script.lock().expect("lock").phone = true;
    let service = service(dir.path(), &script);
    service.list().await;
    let allowed = || service.device(ID).and_then(|d| d.agents_allowed);
    let tap = DeviceAction::Tap { x: 0.5, y: 0.5 };

    service.set_agents_allowed(ID, true).await.expect("allow");
    script.lock().expect("lock").locked = true;
    assert_eq!(
        service.input(ID, Some("a"), tap, false).await,
        Err(DeviceError::Locked)
    );

    // Saving fails from here on: off still applies, on does not.
    std::fs::create_dir(dir.path().join("devices.json.tmp")).expect("block");
    assert_eq!(
        service.set_agents_allowed(ID, false).await,
        Err(DeviceError::NotSaved)
    );
    assert_eq!(allowed(), Some(false));
    assert!(service.set_agents_allowed(ID, true).await.is_err());
    assert_eq!(allowed(), Some(false));
}

#[tokio::test]
async fn an_agent_command_checks_only_a_phones_address() {
    for phone in [false, true] {
        let dir = tempfile::tempdir().expect("tempdir");
        let script = script(DeviceStatus::Live, true);
        script.lock().expect("lock").phone = phone;
        let service = service(dir.path(), &script);
        service.list().await;
        if phone {
            service.set_agents_allowed(ID, true).await.expect("allow");
        }
        // As long ago as any listing could be.
        *service.0.refreshed.lock().await = None;
        script.lock().expect("lock").moved = true;
        assert_eq!(service.agent_may_use(ID).await.is_err(), phone);
        assert_eq!(script.lock().expect("lock").lists, 1);
    }
}
