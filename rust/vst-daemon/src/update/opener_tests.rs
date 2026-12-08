use super::*;
use std::fs;
use tempfile::tempdir;

const NAME: &str = "vibe-station-1.2.3-aarch64-apple-darwin.dmg";

fn seen(v: &str) -> LatestSeen {
    LatestSeen {
        version: v.into(),
        tag: format!("v{v}"),
        body: None,
        html_url: "https://example.test/r".into(),
        behind_count: 1,
        assets: vec![],
    }
}

/// A recorded dmg in `dir` with its real sha256.
fn record(dir: &Path, name: &str, kind: DownloadKind) -> DownloadedFile {
    let p = dir.join(name);
    fs::write(&p, b"dmg payload").unwrap();
    DownloadedFile {
        version: "1.2.3".into(),
        kind,
        path: p.to_string_lossy().into_owned(),
        sha256: sha256_file(&p).unwrap(),
        size: 11,
    }
}

#[test]
fn verify_accepts_the_recorded_file_and_rejects_everything_else() {
    let t = tempdir().unwrap();
    let dir = t.path().to_path_buf();
    let allowed = vec![dir.clone()];
    let rec = record(&dir, NAME, DownloadKind::Dmg);
    let ls = seen("1.2.3");

    assert_eq!(
        verify(Some(&rec), "1.0.0", Some(&ls), &allowed).unwrap(),
        PathBuf::from(&rec.path)
    );
    // record / currency checks
    assert_eq!(
        verify(None, "1.0.0", Some(&ls), &allowed),
        Err(OpenError::NoDownload)
    );
    assert_eq!(
        verify(Some(&rec), "1.2.3", Some(&ls), &allowed),
        Err(OpenError::NoDownload)
    );
    assert_eq!(
        verify(Some(&rec), "1.0.0", Some(&seen("1.2.4")), &allowed),
        Err(OpenError::NoDownload)
    );
    assert_eq!(
        verify(Some(&rec), "1.0.0", None, &allowed),
        Err(OpenError::NoDownload)
    );
    // outside the allowed dirs
    let other = tempdir().unwrap();
    assert!(matches!(
        verify(
            Some(&rec),
            "1.0.0",
            Some(&ls),
            &[other.path().to_path_buf()]
        ),
        Err(OpenError::Missing(_))
    ));
    // wrong name
    let bad_name = record(&dir, "other.dmg", DownloadKind::Dmg);
    assert!(matches!(
        verify(Some(&bad_name), "1.0.0", Some(&ls), &allowed),
        Err(OpenError::Missing(_))
    ));
    // kind does not match the extension
    let mut as_deb = rec.clone();
    as_deb.kind = DownloadKind::Deb;
    assert!(matches!(
        verify(Some(&as_deb), "1.0.0", Some(&ls), &allowed),
        Err(OpenError::Missing(_))
    ));
    // a kind this build does not know (recorded by a newer daemon)
    let mut unknown = rec.clone();
    unknown.kind = DownloadKind::Unknown;
    assert_eq!(
        verify(Some(&unknown), "1.0.0", Some(&ls), &allowed),
        Err(OpenError::NoDownload)
    );
    // symlink to a valid file
    let link_name = "vibe-station-1.2.3-link.dmg";
    std::os::unix::fs::symlink(&rec.path, dir.join(link_name)).unwrap();
    let mut via_link = rec.clone();
    via_link.path = dir.join(link_name).to_string_lossy().into_owned();
    assert!(matches!(
        verify(Some(&via_link), "1.0.0", Some(&ls), &allowed),
        Err(OpenError::Missing(_))
    ));
    // changed bytes
    let mut f = fs::OpenOptions::new().append(true).open(&rec.path).unwrap();
    std::io::Write::write_all(&mut f, b"!").unwrap();
    assert_eq!(
        verify(Some(&rec), "1.0.0", Some(&ls), &allowed),
        Err(OpenError::Changed)
    );
    // deleted
    fs::remove_file(&rec.path).unwrap();
    assert!(matches!(
        verify(Some(&rec), "1.0.0", Some(&ls), &allowed),
        Err(OpenError::Missing(_))
    ));
}

#[test]
fn open_argv_per_os() {
    let p = Path::new("/d/vibe-station-1.2.3-x.dmg");
    let os = |s: &str| OsString::from(s);
    assert_eq!(
        open_argv(OpenDownloadedAction::Install, p, HostOs::Macos).unwrap(),
        (PathBuf::from("/usr/bin/open"), vec![p.as_os_str().into()])
    );
    assert_eq!(
        open_argv(OpenDownloadedAction::Reveal, p, HostOs::Macos).unwrap(),
        (
            PathBuf::from("/usr/bin/open"),
            vec![os("-R"), p.as_os_str().into()]
        )
    );
    assert_eq!(
        open_argv(OpenDownloadedAction::Install, p, HostOs::Linux).unwrap(),
        (
            PathBuf::from("/usr/bin/xdg-open"),
            vec![p.as_os_str().into()]
        )
    );
    assert_eq!(
        open_argv(OpenDownloadedAction::Reveal, p, HostOs::Linux).unwrap(),
        (PathBuf::from("/usr/bin/xdg-open"), vec![os("/d")])
    );
    assert!(matches!(
        open_argv(OpenDownloadedAction::Install, p, HostOs::Other),
        Err(OpenError::CannotOpen(_))
    ));
}

#[test]
fn linux_display_detection() {
    let none = |_: &str| None;
    assert!(!linux_has_display(&none));
    let empty = |_: &str| Some(String::new());
    assert!(!linux_has_display(&empty));
    let x = |k: &str| (k == "DISPLAY").then(|| ":0".to_string());
    assert!(linux_has_display(&x));
    let w = |k: &str| (k == "WAYLAND_DISPLAY").then(|| "wayland-0".to_string());
    assert!(linux_has_display(&w));
}

#[test]
fn host_open_blocker_per_os() {
    let none = |_: &str| None;
    let x = |k: &str| (k == "DISPLAY").then(|| ":0".to_string());
    assert_eq!(host_open_blocker(HostOs::Macos, &none), None);
    assert_eq!(host_open_blocker(HostOs::Linux, &x), None);
    for os in [HostOs::Linux, HostOs::Other] {
        let e = host_open_blocker(os, &none).expect("blocked");
        assert_eq!(e.code(), UpdateApiErrorCode::CannotOpenOnHost, "{os:?}");
    }
}

#[test]
fn error_codes_and_statuses() {
    let cases = [
        (OpenError::NoDownload, "no_download", 404),
        (OpenError::Missing("x".into()), "download_missing", 409),
        (OpenError::Changed, "download_changed", 409),
        (
            OpenError::CannotOpen("x".into()),
            "cannot_open_on_host",
            422,
        ),
    ];
    for (e, code, status) in cases {
        assert_eq!(
            serde_json::to_value(e.code()).unwrap(),
            serde_json::json!(code)
        );
        assert_eq!(e.status().as_u16(), status);
    }
}
