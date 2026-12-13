//! Wire shape of the in-app package download types (mirrored by
//! `web-ui/src/api/types.ts`): new fields stay optional so older JSON parses.

use serde_json::{json, Value};
use vst_types::rest::update::{
    DownloadKind, DownloadedFile, ManualStep, ManualStepKind, OpenDownloadedAction,
    OpenDownloadedBody, UpdateApiError, UpdateApiErrorCode, UpdateCheckResponse, UpdateStatus,
};

fn status_json() -> Value {
    json!({
        "current": "1.0.0",
        "behindCount": 0,
        "updateAvailable": false,
        "skipped": [],
        "installMethod": "dmg",
        "targets": [],
        "autoCheck": true,
        "platform": "macos-aarch64",
        "noAsset": false
    })
}

fn sample() -> DownloadedFile {
    DownloadedFile {
        version: "1.2.3".into(),
        kind: DownloadKind::Dmg,
        path: "/Users/u/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg".into(),
        sha256: "a".repeat(64),
        size: 42,
    }
}

#[test]
fn status_without_downloaded_parses_as_none() {
    let s: UpdateStatus = serde_json::from_value(status_json()).unwrap();
    assert_eq!(s.downloaded, None);
    // and is omitted again on the way out
    let back = serde_json::to_value(&s).unwrap();
    assert!(back.get("downloaded").is_none());
}

#[test]
fn downloaded_file_shape_and_round_trip() {
    let d = sample();
    let v = serde_json::to_value(&d).unwrap();
    assert_eq!(
        v,
        json!({
            "version": "1.2.3",
            "kind": "dmg",
            "path": "/Users/u/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg",
            "sha256": "a".repeat(64),
            "size": 42
        })
    );
    let back: DownloadedFile = serde_json::from_value(v).unwrap();
    assert_eq!(back, d);
    let deb = serde_json::to_value(DownloadKind::Deb).unwrap();
    assert_eq!(deb, json!("deb"));

    let mut sv = status_json();
    sv["downloaded"] = serde_json::to_value(&d).unwrap();
    let s: UpdateStatus = serde_json::from_value(sv).unwrap();
    assert_eq!(s.downloaded, Some(d));
}

#[test]
fn check_response_without_can_download_defaults_false() {
    let mut v = status_json();
    v["canInstall"] = json!(true);
    let r: UpdateCheckResponse = serde_json::from_value(v).unwrap();
    assert!(r.can_install);
    assert!(!r.can_download);
    let out = serde_json::to_value(&r).unwrap();
    assert_eq!(out["canDownload"], json!(false));
}

#[test]
fn check_response_without_can_open_defaults_false() {
    let mut v = status_json();
    v["canInstall"] = json!(true);
    v["canDownload"] = json!(true);
    let r: UpdateCheckResponse = serde_json::from_value(v).unwrap();
    assert!(!r.can_open);
    let out = serde_json::to_value(UpdateCheckResponse {
        can_open: true,
        ..r
    })
    .unwrap();
    assert_eq!(out["canOpen"], json!(true));
}

#[test]
fn open_body_parses_actions() {
    let b: OpenDownloadedBody = serde_json::from_str(r#"{"action":"reveal"}"#).unwrap();
    assert_eq!(b.action, OpenDownloadedAction::Reveal);
    let b: OpenDownloadedBody = serde_json::from_str(r#"{"action":"install"}"#).unwrap();
    assert_eq!(b.action, OpenDownloadedAction::Install);
    assert!(serde_json::from_str::<OpenDownloadedBody>(r#"{"action":"rm"}"#).is_err());
}

#[test]
fn new_error_codes_round_trip() {
    assert_eq!(
        serde_json::to_string(&UpdateApiError::new(UpdateApiErrorCode::CannotOpenOnHost)).unwrap(),
        r#"{"error":"cannot_open_on_host"}"#
    );
    let e: UpdateApiError = serde_json::from_str(r#"{"error":"download_changed"}"#).unwrap();
    assert_eq!(e.error, UpdateApiErrorCode::DownloadChanged);
    for (code, wire) in [
        (UpdateApiErrorCode::NoDownload, "no_download"),
        (UpdateApiErrorCode::DownloadMissing, "download_missing"),
        (UpdateApiErrorCode::NotOnHost, "not_on_host"),
        (UpdateApiErrorCode::CannotOpenOnHost, "cannot_open_on_host"),
    ] {
        let v = serde_json::to_value(UpdateApiError::new(code.clone())).unwrap();
        assert_eq!(v["error"], json!(wire));
        let back: UpdateApiError = serde_json::from_value(v).unwrap();
        assert_eq!(back.error, code);
    }
}

#[test]
fn unknown_download_kind_parses_so_the_status_still_reads() {
    let k: DownloadKind = serde_json::from_value(json!("msi")).unwrap();
    assert_eq!(k, DownloadKind::Unknown);
    let mut d = serde_json::to_value(sample()).unwrap();
    d["kind"] = json!("appimage");
    let mut sv = status_json();
    sv["downloaded"] = d;
    let s: UpdateStatus = serde_json::from_value(sv).unwrap();
    assert_eq!(s.downloaded.map(|d| d.kind), Some(DownloadKind::Unknown));
}

#[test]
fn manual_step_compat_is_omitted_when_false_and_defaults_false() {
    let plain = ManualStep {
        kind: ManualStepKind::Text,
        text: "x".into(),
        url: None,
        compat: false,
    };
    assert_eq!(
        serde_json::to_value(&plain).unwrap(),
        json!({"kind": "text", "text": "x"})
    );
    let old: ManualStep = serde_json::from_value(json!({"kind": "text", "text": "x"})).unwrap();
    assert!(!old.compat);
    let compat = ManualStep {
        compat: true,
        ..plain
    };
    let v = serde_json::to_value(&compat).unwrap();
    assert_eq!(v, json!({"kind": "text", "text": "x", "compat": true}));
    assert_eq!(serde_json::from_value::<ManualStep>(v).unwrap(), compat);
}
