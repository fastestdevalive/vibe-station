//! Against a real emulator and simulator, on a developer's machine only:
//!
//! `VST_DEVICE_TESTS=1 cargo test -p vst-devices --test host_devices -- --ignored --test-threads=1`
//!
//! Each test creates its own `vst-devtest` device, and stops and deletes it.
//! No other device is touched: the Android backend is restricted to the serial
//! of the port the test starts its emulator on.

use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use vst_devices::android::AndroidOptions;
use vst_devices::{DeviceService, ServiceConfig, ViewerOut};
use vst_types::devices::{DeviceAction, DeviceButton, DevicePlatform, DeviceStatus};

const NAME: &str = "vst-devtest";
const PORT: u16 = 5590;

fn enabled() -> bool {
    std::env::var("VST_DEVICE_TESTS").is_ok_and(|v| v == "1")
}

fn sdk() -> PathBuf {
    std::env::var_os("ANDROID_HOME").map_or_else(
        || PathBuf::from(std::env::var_os("HOME").expect("HOME")).join("Library/Android/sdk"),
        PathBuf::from,
    )
}

fn run(program: &std::path::Path, args: &[&str]) -> String {
    let out = Command::new(program)
        .args(args)
        .output()
        .expect("tool runs");
    assert!(
        out.status.success(),
        "{} {args:?}: {}",
        program.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn service(dir: &std::path::Path) -> DeviceService {
    DeviceService::new(ServiceConfig {
        data_dir: dir.to_path_buf(),
        fake: false,
        machine: Arc::new(|| "host".into()),
        android: AndroidOptions {
            only_serials: Some(vec![format!("emulator-{PORT}")]),
            emulator_port: Some(PORT),
        },
    })
}

/// Waits for a started device; fails on a boot that failed or takes too long.
async fn boot(service: &DeviceService, id: &str) {
    let booted = tokio::time::timeout(Duration::from_secs(240), async {
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let device = service.device(id).expect("still listed");
            assert_ne!(device.status, DeviceStatus::Failed, "{:?}", device.failure);
            if device.status == DeviceStatus::Live {
                break;
            }
        }
    });
    booted.await.expect("booted in time");
}

/// Boot → key frame → tap → screenshot → stop.
async fn journey(service: &DeviceService, id: &str) {
    assert_eq!(
        service.find(id).await.expect("listed").status,
        DeviceStatus::Stopped
    );
    service.start(id, None).await.expect("start");
    boot(service, id).await;

    let mut viewer = service.viewer(id);
    viewer.watch().await.expect("stream");
    let key = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            match viewer.next().await {
                ViewerOut::Frame(frame) if frame[0] == 1 => break frame.len(),
                ViewerOut::Ended => panic!("stream ended"),
                _ => {}
            }
        }
    });
    assert!(key.await.expect("a key frame") > 100);
    service
        .input(id, None, DeviceAction::Tap { x: 0.5, y: 0.5 }, false)
        .await
        .expect("tap");
    let png = service.screenshot(id).await.expect("screenshot");
    assert!(png.starts_with(b"\x89PNG"));
    let live = service.device(id).expect("listed");
    assert!(live.width.is_some_and(|w| w > 0), "size in dp/pt");
    match live.platform {
        DevicePlatform::Android => android_elements(service, id).await,
        DevicePlatform::Ios => elements(service, id, "ios").await,
    }

    // A smaller viewer gets a smaller encoder.
    viewer.set_size(600).await.expect("resize");
    let resized = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let ViewerOut::Config { width, height, .. } = viewer.next().await {
                if width.max(height) <= 640 {
                    break;
                }
            }
        }
    });
    resized.await.expect("a smaller picture");

    let scroll = DeviceAction::Scroll {
        x: 0.5,
        y: 0.5,
        dx: 0.0,
        dy: 0.2,
    };
    let swipe = DeviceAction::Swipe {
        x1: 0.5,
        y1: 0.8,
        x2: 0.5,
        y2: 0.3,
        ms: 200,
    };
    let home = DeviceAction::Press {
        button: DeviceButton::Home,
    };
    let typed = DeviceAction::Type {
        text: "vst 1".into(),
    };
    let pasted = DeviceAction::Type { text: "é".into() };
    for action in [scroll, swipe, typed, pasted, home] {
        service.input(id, None, action, false).await.expect("input");
    }
    if live.platform == DevicePlatform::Android {
        service
            .input(id, None, DeviceAction::Rotate, false)
            .await
            .expect("rotate");
        // The home screen may hold its orientation.
        println!(
            "rotation after Rotate: {:?}",
            service.device(id).and_then(|d| d.rotation)
        );
    }

    if let Some(shots) = std::env::var_os("VST_DEVICE_TEST_SHOTS") {
        show_input_lands(service, id, live.platform, std::path::Path::new(&shots)).await;
    }

    drop(viewer);
    service.shutdown().await;
    let stopped = service.stop(id, None, false).await.expect("stop");
    assert_eq!(stopped.status, DeviceStatus::Stopped);
}

/// Reads the tree, then taps an element by its id. Counts only are printed.
async fn elements(service: &DeviceService, id: &str, source: &str) {
    service
        .input(
            id,
            None,
            DeviceAction::Press {
                button: DeviceButton::Home,
            },
            false,
        )
        .await
        .expect("home");
    tokio::time::sleep(Duration::from_secs(4)).await;
    let started = std::time::Instant::now();
    let tree = service.ui(id, false).await.expect("tree");
    let ids = tree.elements.iter().filter(|e| e.id.is_some()).count();
    println!(
        "{source}: {} elements, {ids} with an id, via {} in {:?}",
        tree.elements.len(),
        tree.source,
        started.elapsed()
    );
    assert_eq!(tree.source, source);
    assert!(!tree.elements.is_empty());
    let inside = |v: f32| (0.0..=1.0001).contains(&v);
    assert!(tree
        .elements
        .iter()
        .all(|e| inside(e.rect.x + e.rect.w) && inside(e.rect.y + e.rect.h)));
    let element = tree
        .elements
        .iter()
        .find_map(|e| e.id.clone())
        .expect("an element with an id");
    service
        .input(id, None, DeviceAction::TapElement { element }, false)
        .await
        .expect("tap by id");
}

/// The helper is added beside another service, and `uiautomator` answers when
/// the helper can't.
async fn android_elements(service: &DeviceService, id: &str) {
    let serial = format!("emulator-{PORT}");
    let adb = |script: &str| {
        run(
            &sdk().join("platform-tools/adb"),
            &["-s", &serial, "shell", script],
        )
    };
    let other = "com.example.none/.Reader";
    adb(&format!(
        "settings put secure enabled_accessibility_services {other}"
    ));
    elements(service, id, "accessibility").await;
    let on = adb("settings get secure enabled_accessibility_services");
    assert!(
        on.contains(other) && on.contains("dev.vibestation.helper/"),
        "{on}"
    );
    // A second read finds it set up already.
    elements(service, id, "accessibility").await;

    adb("pm disable-user dev.vibestation.helper");
    elements(service, id, "uiautomator").await;
    adb("pm enable dev.vibestation.helper");
    elements(service, id, "accessibility").await;
}

/// Input that succeeds can still miss. Saves screenshots around a swipe to the
/// search field and some typing, to check by eye that they landed.
async fn show_input_lands(
    service: &DeviceService,
    id: &str,
    platform: DevicePlatform,
    dir: &std::path::Path,
) {
    let settle = || tokio::time::sleep(Duration::from_secs(4));
    let shot = |step: &'static str| async move {
        let png = service.screenshot(id).await.expect("screenshot");
        std::fs::write(dir.join(format!("{platform:?}-{step}.png")), png).expect("write");
    };
    let act = |action| async move { service.input(id, None, action, false).await.expect("input") };
    act(DeviceAction::Press {
        button: DeviceButton::Home,
    })
    .await;
    settle().await;
    shot("1-home").await;
    // Android: swipe up for the app drawer. iOS: swipe down for search.
    let (y1, y2) = match platform {
        DevicePlatform::Android => (0.85, 0.2),
        DevicePlatform::Ios => (0.4, 0.75),
    };
    act(DeviceAction::Swipe {
        x1: 0.5,
        y1,
        x2: 0.5,
        y2,
        ms: 250,
    })
    .await;
    settle().await;
    shot("2-swiped").await;
    if platform == DevicePlatform::Android {
        act(DeviceAction::Tap { x: 0.5, y: 0.08 }).await;
        settle().await;
    }
    act(DeviceAction::Type {
        text: "maps".into(),
    })
    .await;
    settle().await;
    shot("3-typed").await;

    if platform != DevicePlatform::Ios {
        return;
    }
    let home = || async move {
        act(DeviceAction::Press {
            button: DeviceButton::Home,
        })
        .await;
        settle().await;
    };
    home().await;
    home().await;
    // Settings, where the iPhone's home screen has it.
    act(DeviceAction::Tap { x: 0.84, y: 0.46 }).await;
    settle().await;
    shot("4-settings").await;
    // Wheel-sized deltas, one drag: the list moves and no row is opened.
    for _ in 0..8 {
        act(DeviceAction::Scroll {
            x: 0.5,
            y: 0.7,
            dx: 0.0,
            dy: 0.05,
        })
        .await;
    }
    settle().await;
    shot("5-scrolled").await;
    act(DeviceAction::Press {
        button: DeviceButton::Recents,
    })
    .await;
    settle().await;
    shot("6-recents").await;
}

/// Removes the AVD however the test ends.
struct Avd;

impl Drop for Avd {
    fn drop(&mut self) {
        let adb = sdk().join("platform-tools/adb");
        let serial = format!("emulator-{PORT}");
        // Ours only: ask the emulator on our port what it is before stopping it.
        let name = Command::new(&adb)
            .args(["-s", &serial, "emu", "avd", "name"])
            .output();
        if name.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).starts_with(NAME)) {
            let _ = Command::new(&adb)
                .args(["-s", &serial, "emu", "kill"])
                .output();
            std::thread::sleep(Duration::from_secs(10));
        }
        let manager = sdk().join("cmdline-tools/latest/bin/avdmanager");
        let _ = Command::new(manager)
            .args(["delete", "avd", "-n", NAME])
            .output();
    }
}

/// Creates the `vst-devtest` AVD; the guard removes it.
fn create_avd() -> Avd {
    let existing = run(&sdk().join("emulator/emulator"), &["-list-avds"]);
    assert!(
        !existing.lines().any(|l| l.trim() == NAME),
        "{NAME} already exists; not touching it"
    );
    let devices = run(&sdk().join("platform-tools/adb"), &["devices"]);
    assert!(
        !devices.contains(&format!("emulator-{PORT}")),
        "port {PORT} is taken"
    );
    let image = std::env::var("VST_DEVICE_TEST_IMAGE")
        .unwrap_or_else(|_| "system-images;android-30;google_apis;arm64-v8a".into());
    let manager = sdk().join("cmdline-tools/latest/bin/avdmanager");
    let cleanup = Avd;
    run(
        &manager,
        &["create", "avd", "-n", NAME, "-k", &image, "-d", "pixel_5"],
    );
    cleanup
}

#[tokio::test]
#[ignore = "needs a real Android SDK; see the module docs"]
async fn android_emulator_journey() {
    if !enabled() {
        return;
    }
    let _cleanup = create_avd();
    let dir = tempfile::tempdir().expect("tempdir");
    journey(&service(dir.path()), &format!("avd:{NAME}")).await;
}

/// Source lines of a debuggable Compose app installed through the service:
/// `VST_DEVICE_TEST_APK=<apk> VST_DEVICE_TEST_ACTIVITY=<package/.Activity>`.
#[tokio::test]
#[ignore = "needs a real Android SDK and a debuggable Compose APK"]
async fn android_source_lines() {
    let apk = std::env::var_os("VST_DEVICE_TEST_APK").map(PathBuf::from);
    let activity = std::env::var("VST_DEVICE_TEST_ACTIVITY").ok();
    let (true, Some(apk), Some(activity)) = (enabled(), apk, activity) else {
        return;
    };
    let _cleanup = create_avd();
    let dir = tempfile::tempdir().expect("tempdir");
    let service = service(dir.path());
    let id = format!("avd:{NAME}");
    service.start(&id, None).await.expect("start");
    boot(&service, &id).await;
    let built = service
        .install(&id, None, apk, true)
        .await
        .expect("install");
    println!("built from: {built:?}");
    let serial = format!("emulator-{PORT}");
    let adb = sdk().join("platform-tools/adb");
    let shell = |script: &str| run(&adb, &["-s", &serial, "shell", script]);
    // Twice: the second start is a fresh process too.
    for round in 1..=2 {
        let package = activity.split('/').next().expect("package");
        shell(&format!(
            "am force-stop {package}; am start -W -n {activity}"
        ));
        tokio::time::sleep(Duration::from_secs(5)).await;
        let started = std::time::Instant::now();
        let tree = service.ui(&id, true).await.expect("tree");
        println!(
            "round {round}: {:?}, outdated {}",
            started.elapsed(),
            tree.source_outdated
        );
        // Only ever run against a test app, so its names may be printed.
        for e in &tree.elements {
            println!("  {} {:?} {:?}:{:?}", e.role, e.name, e.file, e.line);
        }
        assert!(tree.elements.iter().any(|e| e.line.is_some()));
    }
}

/// Deletes the simulator this test created, however it ends.
struct Simulator(String);

impl Drop for Simulator {
    fn drop(&mut self) {
        let xcrun = std::path::Path::new("/usr/bin/xcrun");
        for verb in ["shutdown", "delete"] {
            let _ = Command::new(xcrun).args(["simctl", verb, &self.0]).output();
        }
    }
}

#[tokio::test]
#[ignore = "needs Xcode and idb_companion; see the module docs"]
async fn ios_simulator_journey() {
    if !enabled() {
        return;
    }
    let kind = std::env::var("VST_DEVICE_TEST_SIMTYPE")
        .unwrap_or_else(|_| "com.apple.CoreSimulator.SimDeviceType.iPhone-17e".into());
    let udid = run(
        std::path::Path::new("/usr/bin/xcrun"),
        &["simctl", "create", NAME, &kind],
    );
    let sim = Simulator(udid.trim().to_string());

    let dir = tempfile::tempdir().expect("tempdir");
    journey(&service(dir.path()), &format!("sim:{}", sim.0)).await;
}
