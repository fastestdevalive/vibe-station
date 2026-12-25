//! The service's journey on the scripted devices: list, start, watch, stop.

use std::sync::Arc;
use std::time::Duration;

use vst_devices::android::AndroidOptions;
use vst_devices::{DeviceError, DeviceService, ServiceConfig, ViewerOut};
use vst_types::artifacts::ScopeKind;
use vst_types::devices::{DeviceAction, DeviceCaptureRequest, DeviceHolder, DeviceStatus};

const PIXEL: &str = "avd:Fake_Pixel";

fn service(dir: &std::path::Path) -> DeviceService {
    DeviceService::new(ServiceConfig {
        data_dir: dir.to_path_buf(),
        fake: true,
        machine: Arc::new(|| "test-mac".into()),
        android: AndroidOptions::default(),
    })
}

async fn wait_for(service: &DeviceService, id: &str, status: DeviceStatus) {
    let mut changes = service.subscribe();
    let done = async {
        while service.device(id).map(|d| d.status) != Some(status) {
            changes.changed().await.expect("service alive");
        }
    };
    tokio::time::timeout(Duration::from_secs(10), done)
        .await
        .expect("status");
}

#[tokio::test(start_paused = true)]
async fn start_watch_and_stop_a_device() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = service(dir.path());
    assert_eq!(service.list().await.devices.len(), 4);
    assert_eq!(
        service
            .input(PIXEL, None, DeviceAction::Rotate, false)
            .await,
        Err(DeviceError::NotLive)
    );

    let booting = service.start(PIXEL, Some("agent-1")).await.expect("start");
    assert_eq!(booting.status, DeviceStatus::Booting);
    assert_eq!(
        service.start(PIXEL, None).await,
        Err(DeviceError::AlreadyRunning)
    );
    wait_for(&service, PIXEL, DeviceStatus::Live).await;

    let mut viewer = service.viewer(PIXEL);
    viewer.watch().await.expect("watch");
    let ViewerOut::Config { codec, .. } = viewer.next().await else {
        panic!("config first")
    };
    assert!(codec.starts_with("avc1."));
    let ViewerOut::Frame(frame) = viewer.next().await else {
        panic!("then a frame")
    };
    assert_eq!(&frame[..5], &[1, 0, 0, 0, 1], "a key frame numbered 1");

    service
        .input(PIXEL, None, DeviceAction::Rotate, false)
        .await
        .expect("rotate");
    assert_eq!(service.device(PIXEL).and_then(|d| d.rotation), Some(90));

    assert_eq!(
        service.stop(PIXEL, Some("agent-2"), false).await,
        Err(DeviceError::NotYours)
    );
    let stopped = service
        .stop(PIXEL, Some("agent-1"), false)
        .await
        .expect("stop");
    assert_eq!(
        (stopped.status, stopped.started_by_agent),
        (DeviceStatus::Stopped, None)
    );
}

#[tokio::test(start_paused = true)]
async fn failed_and_cancelled_starts_and_phones() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = service(dir.path());
    service.start("avd:Fake_Broken", None).await.expect("start");
    wait_for(&service, "avd:Fake_Broken", DeviceStatus::Failed).await;
    assert!(service
        .device("avd:Fake_Broken")
        .and_then(|d| d.failure)
        .is_some());

    service.start(PIXEL, None).await.expect("start");
    let cancelled = service.cancel_start(PIXEL).await.expect("cancel");
    assert_eq!(cancelled.status, DeviceStatus::Stopped);
    wait_for(&service, PIXEL, DeviceStatus::Stopped).await;

    assert_eq!(
        service.stop("phone:FAKE1", None, false).await,
        Err(DeviceError::NotStoppable)
    );
    assert_eq!(
        service.start("avd:nope", None).await,
        Err(DeviceError::NoSuchDevice)
    );
}

#[tokio::test(start_paused = true)]
async fn agents_take_turns_and_the_user_always_wins() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = service(dir.path());
    service.start(PIXEL, None).await.expect("start");
    wait_for(&service, PIXEL, DeviceStatus::Live).await;
    let tap = DeviceAction::Tap { x: 0.5, y: 0.5 };
    let act = |agent: &'static str, action| service.input(PIXEL, Some(agent), action, false);

    act("a", tap.clone()).await.expect("first act claims");
    assert!(
        matches!(act("b", tap.clone()).await, Err(DeviceError::Held(h))
        if matches!(&*h, DeviceHolder::Agent { session_id, .. } if session_id == "a"))
    );
    assert!(matches!(
        service.input(PIXEL, None, tap.clone(), true).await,
        Err(DeviceError::Held(_))
    ));

    // The user takes over in the middle of the agent's swipe.
    let swipe = DeviceAction::Swipe {
        x1: 0.5,
        y1: 0.8,
        x2: 0.5,
        y2: 0.2,
        ms: 2000,
    };
    let (swiped, pressed) = tokio::join!(act("a", swipe), async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        service.input(PIXEL, None, tap.clone(), false).await
    });
    assert_eq!(swiped, Err(DeviceError::UserTookOver));
    pressed.expect("the press only takes over");
    assert_eq!(act("a", tap.clone()).await, Err(DeviceError::UserTookOver));

    assert_eq!(service.hand_back(PIXEL).expect("hand back").1, "a");
    act("a", tap).await.expect("works again");
    service.session_ended("a");
    assert_eq!(service.device(PIXEL).and_then(|d| d.holder), None);
}

#[tokio::test(start_paused = true)]
async fn a_queued_install_does_not_survive_losing_control() {
    let dir = tempfile::tempdir().expect("tempdir");
    let package = dir.path().join("app.apk");
    std::fs::write(&package, b"apk").expect("apk");
    let service = service(dir.path());
    service.start(PIXEL, None).await.expect("start");
    wait_for(&service, PIXEL, DeviceStatus::Live).await;
    let install = || service.install(PIXEL, Some("a"), package.clone(), true);

    let (first, second, ()) = tokio::join!(install(), install(), async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        service.take(PIXEL, None).await.expect("take over");
        service.hand_back(PIXEL).expect("hand back");
    });
    // Either may run first: it finishes, the queued one is refused.
    let mut results = [first.map(drop), second.map(drop)];
    results.sort_by_key(Result::is_err);
    assert_eq!(results, [Ok(()), Err(DeviceError::ControlEnded)]);
}

#[tokio::test(start_paused = true)]
async fn tapping_an_element_by_id_follows_the_control_rules() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = service(dir.path());
    service.start(PIXEL, None).await.expect("start");
    wait_for(&service, PIXEL, DeviceStatus::Live).await;
    let tap = |element: &str| DeviceAction::TapElement {
        element: element.into(),
    };
    let by = |agent, element| service.input(PIXEL, agent, tap(element), false);

    assert_eq!(by(Some("a"), "nope").await, Err(DeviceError::NoSuchElement));
    assert_eq!(service.device(PIXEL).and_then(|d| d.holder), None);
    // The second of two rows with one id.
    by(Some("a"), "row#2").await.expect("tap");
    assert!(matches!(
        service.device(PIXEL).and_then(|d| d.holder),
        Some(DeviceHolder::Agent { pointer: Some(at), .. }) if (at.y - 0.34).abs() < 1e-6
    ));
    assert!(matches!(
        by(Some("b"), "title").await,
        Err(DeviceError::Held(_))
    ));
    by(None, "title").await.expect("the press only takes over");
    assert_eq!(by(Some("a"), "title").await, Err(DeviceError::UserTookOver));
}

const PHONE: &str = "phone:FAKE1";

fn scope() -> DeviceCaptureRequest {
    DeviceCaptureRequest {
        scope_kind: ScopeKind::Worktree,
        scope_id: "w".into(),
    }
}

#[tokio::test(start_paused = true)]
async fn agents_use_a_phone_only_while_the_user_lets_them() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = service(dir.path());
    let tap = DeviceAction::Tap { x: 0.5, y: 0.5 };
    let agent = |action| service.input(PHONE, Some("a"), action, false);

    assert_eq!(agent(tap.clone()).await, Err(DeviceError::AgentsNotAllowed));
    assert_eq!(
        service.agent_may_use(PHONE).await,
        Err(DeviceError::AgentsNotAllowed)
    );
    service
        .input(PHONE, None, tap.clone(), false)
        .await
        .expect("the user needs no permission");
    service.release(PHONE, None).await.expect("release");

    service
        .set_agents_allowed(PHONE, true)
        .await
        .expect("allow");
    agent(tap.clone()).await.expect("allowed");
    service.set_agents_allowed(PHONE, false).await.expect("bar");
    assert_eq!(service.device(PHONE).and_then(|d| d.holder), None);
    assert_eq!(agent(tap).await, Err(DeviceError::AgentsNotAllowed));
}

#[tokio::test]
async fn a_recording_is_a_playable_file_however_it_ends() {
    let dir = tempfile::tempdir().expect("tempdir");
    let service = service(dir.path());
    let file = dir.path().join("a.mp4");
    let saved = |path: std::path::PathBuf| async move { Ok(path.display().to_string()) };

    service
        .start_recording(PHONE, scope(), file.clone(), saved)
        .await
        .expect("record");
    assert_eq!(
        service
            .start_recording(PHONE, scope(), file.clone(), saved)
            .await,
        Err(DeviceError::AlreadyRecording)
    );
    tokio::time::sleep(Duration::from_millis(600)).await;
    let path = service.stop_recording(PHONE).await.expect("stop");
    assert_eq!(path, file.display().to_string());
    assert_eq!(boxes(&file), ["ftyp", "mdat", "moov"]);
    assert_eq!(
        service.stop_recording(PHONE).await,
        Err(DeviceError::NotRecording)
    );

    service
        .start_recording(PHONE, scope(), file.clone(), saved)
        .await
        .expect("record");
    tokio::time::sleep(Duration::from_millis(300)).await;
    service.shutdown().await;
    assert_eq!(boxes(&file), ["ftyp", "mdat", "moov"]);
}

/// The top-level boxes, checking that their sizes add up to the file.
fn boxes(file: &std::path::Path) -> Vec<String> {
    let data = std::fs::read(file).expect("file");
    let (mut at, mut names) = (0, Vec::new());
    while at < data.len() {
        let mut size = u32::from_be_bytes(data[at..at + 4].try_into().expect("size")) as usize;
        names.push(String::from_utf8_lossy(&data[at + 4..at + 8]).into_owned());
        if size == 1 {
            size = u64::from_be_bytes(data[at + 8..at + 16].try_into().expect("size")) as usize;
        }
        assert!(size >= 8);
        at += size;
    }
    assert_eq!(at, data.len());
    names
}
