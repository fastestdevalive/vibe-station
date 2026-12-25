//! Against a scripted `adb`, so nothing real is asked.

use std::path::Path;

use super::*;

/// No answer limit: a loaded test machine can take longer than the real one.
const NO_LIMIT: Duration = Duration::MAX;

/// An `adb` in `dir` that runs `body`. The executable is committed and only the
/// body is written: running a file this process wrote can fail with `ETXTBSY`.
fn scripted_adb(dir: &Path, body: &str) -> Adb {
    std::fs::write(dir.join("answers"), body).expect("answers");
    let path = dir.join("adb");
    if !path.exists() {
        let fake = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/fake-adb");
        std::os::unix::fs::symlink(fake, &path).expect("link");
    }
    Adb::new(path, None)
}

/// An `adb` whose one emulator runs `avd` (no answer to `shell` when `None`).
/// Every call is appended to `calls`.
fn fake_adb(dir: &Path, avd: Option<&str>) -> Adb {
    let shell = avd.map_or_else(
        || "exit 1".to_string(),
        |avd| format!("printf '15\\nPixel\\nHW1\\n{avd}\\n1\\n'"),
    );
    let script = format!(
        "echo \"$*\" >> '{calls}'\ncase \"$*\" in\n\
         'devices -l') printf 'List of devices attached\\nemulator-5590 device model:x\\n';;\n\
         *'shell getprop'*) {shell};;\n*) ;;\nesac\n",
        calls = dir.join("calls").display()
    );
    scripted_adb(dir, &script)
}

#[tokio::test]
async fn a_port_taken_by_another_emulator_is_refused_before_it_is_touched() {
    let dir = tempfile::tempdir().expect("tempdir");
    let adb = fake_adb(dir.path(), Some("Someone_Else"));
    assert!(verify(&adb, "emulator-5590", "avd:Mine").await.is_err());
    assert!(verify(&adb, "emulator-5590", "avd:Someone_Else")
        .await
        .is_ok());

    let backend = AndroidBackend::new(
        AndroidOptions::default(),
        Arc::new(Mutex::new(Some(adb.path.clone()))),
        dir.path().join("logs"),
        Arc::new(Helpers::new(dir.path().join("helpers.json"))),
    );
    let stale = Found {
        device: device(
            "avd:Mine".into(),
            "Mine".into(),
            DeviceKind::Emulator,
            DeviceStatus::Live,
        ),
        address: Some("emulator-5590".into()),
        weak: false,
    };
    assert!(backend.stop(&stale).await.is_err());
    assert!(backend.open(&stale).await.is_err());
    let calls = std::fs::read_to_string(dir.path().join("calls")).expect("calls");
    assert!(
        !calls.contains("emu kill") && !calls.contains("push"),
        "{calls}"
    );
}

#[tokio::test]
async fn a_device_that_stops_answering_keeps_its_identity() {
    let dir = tempfile::tempdir().expect("tempdir");
    let identities = Identities::default();
    let adb = fake_adb(dir.path(), Some("Mine"));
    assert_eq!(
        running(&adb, &identities, NO_LIMIT).await.expect("list")[0]
            .device
            .id,
        "avd:Mine"
    );
    let silent = fake_adb(dir.path(), None);
    assert_eq!(
        running(&silent, &identities, NO_LIMIT).await.expect("list")[0]
            .device
            .id,
        "avd:Mine"
    );
    let missing = Adb::new(dir.path().join("no-adb"), None);
    assert!(
        running(&missing, &identities, NO_LIMIT).await.is_err(),
        "a failed listing is an error"
    );
}

#[tokio::test]
async fn an_emulator_someone_else_runs_is_not_launched_again() {
    let dir = tempfile::tempdir().expect("tempdir");
    let adb = fake_adb(dir.path(), Some("Mine"));
    let emulators = boot::Emulators::new(dir.path().join("logs"));
    let launched = emulators
        .boot(&adb, "Mine", None, CancellationToken::new())
        .await;
    assert_eq!(launched, Ok(false));
}

/// An `adb` listing these `devices -l` lines; phones answer with serial `HW1`,
/// except those named `mute`.
fn phones_adb(dir: &Path, lines: &str) -> Adb {
    let script = format!(
        "case \"$*\" in\n\
         'devices -l') printf 'List of devices attached\\n{lines}';;\n\
         *mute*'shell getprop'*) exit 1;;\n\
         *'shell getprop'*) printf '15\\nPixel\\nHW1\\n\\n1\\n';;\n\
         *'dumpsys trust') echo ' User (current): deviceLocked=1, x';;\n*) ;;\nesac\n"
    );
    scripted_adb(dir, &script)
}

#[tokio::test]
async fn one_phone_on_usb_and_wifi_is_listed_once_by_cable() {
    let dir = tempfile::tempdir().expect("tempdir");
    let adb = phones_adb(
        dir.path(),
        "10.0.0.2:5555 device model:Pixel\\nHW1 device model:Pixel\\n",
    );
    let got = running(&adb, &Identities::default(), NO_LIMIT)
        .await
        .expect("list");
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].device.id, "phone:HW1");
    assert_eq!(got[0].address.as_deref(), Some("HW1"));
    assert_eq!(got[0].device.locked, Some(true));
}

#[tokio::test]
async fn phones_that_cannot_be_used_say_why() {
    let dir = tempfile::tempdir().expect("tempdir");
    let adb = phones_adb(
        dir.path(),
        "NEW unauthorized\\nmute device\\nadb-HW2-abc._adb-tls-connect._tcp offline\\n",
    );
    let got = running(&adb, &Identities::default(), NO_LIMIT)
        .await
        .expect("list");
    let seen: Vec<_> = got
        .iter()
        .map(|f| (f.device.id.as_str(), f.device.status))
        .collect();
    assert_eq!(
        seen,
        [
            ("phone:NEW", DeviceStatus::Unauthorized),
            ("phone:mute", DeviceStatus::NotAnswering),
            ("phone:HW2", DeviceStatus::NotAnswering),
        ]
    );
}

#[test]
fn placeholder_and_address_serials_are_not_identities() {
    assert!(real_serial("R5CT10ABCDE"));
    for weak in [
        "",
        "unknown",
        "0123456789ABCDEF",
        "00000000",
        "10.0.0.2:5555",
    ] {
        assert!(!real_serial(weak), "{weak}");
    }
}

#[tokio::test]
async fn a_phone_without_a_serial_opens_at_its_address_but_is_weak() {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = "case \"$*\" in\n\
        'devices -l') printf 'List of devices attached\\nUSB1 device model:x\\n';;\n\
        *'shell getprop'*) printf '15\\nPixel\\n\\n\\n1\\n';;\n*) ;;\nesac\n";
    let adb = scripted_adb(dir.path(), script);
    let got = running(&adb, &Identities::default(), NO_LIMIT)
        .await
        .expect("list");
    assert_eq!(got[0].device.id, "phone:USB1");
    assert!(got[0].weak);
    assert!(verify(&adb, "USB1", &got[0].device.id).await.is_ok());
    assert!(verify(&adb, "USB1", "phone:OTHER").await.is_err());
}
