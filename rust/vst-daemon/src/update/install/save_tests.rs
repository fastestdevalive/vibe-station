use super::*;
use crate::update::install::signature::test_support::{
    keypair_from_seed, manifest_bytes, sign_minisig,
};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use tempfile::tempdir;

// mockito 0.31 is process-global: serialise (distinct path prefix `/save`).
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn age(p: &Path, secs: u64) {
    fs::File::options()
        .write(true)
        .open(p)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(secs))
        .unwrap();
}

#[test]
fn versioned_name_inserts_version() {
    assert_eq!(
        versioned_name("vibe-station-aarch64-apple-darwin.dmg", "0.0.12-beta"),
        "vibe-station-0.0.12-beta-aarch64-apple-darwin.dmg"
    );
    assert_eq!(
        versioned_name("vibe-station_9.9.9_amd64.deb", "9.9.9"),
        "vibe-station-9.9.9-vibe-station_9.9.9_amd64.deb"
    );
}

#[test]
fn candidate_name_suffixes_before_last_dot() {
    assert_eq!(candidate_name("a-1.0-x.dmg", 0), "a-1.0-x.dmg");
    assert_eq!(candidate_name("a-1.0-x.dmg", 1), "a-1.0-x-2.dmg");
    assert_eq!(candidate_name("a-1.0-x.dmg", 2), "a-1.0-x-3.dmg");
    assert_eq!(candidate_name("noext", 1), "noext-2");
}

#[test]
fn candidate_names_are_shell_safe_unquoted() {
    let name = "vibe-station-1.2.3-x86_64-unknown-linux-gnu.deb";
    for i in 0..=MAX_COPIES {
        let c = candidate_name(name, i);
        assert!(
            c.chars()
                .all(|ch| ch.is_ascii_alphanumeric() || "._-".contains(ch)),
            "{c}"
        );
        assert!(
            c.starts_with("vibe-station-1.2.3-") && c.ends_with(".deb"),
            "{c}"
        );
    }
}

#[test]
fn publish_skips_taken_names_and_never_overwrites() {
    let t = tempdir().unwrap();
    let dir = t.path();
    let name = "vibe-station-1.0-x.dmg";
    fs::write(dir.join(name), b"user").unwrap();
    fs::write(dir.join("vibe-station-1.0-x-2.dmg"), b"user1").unwrap();
    let part = dir.join(".vibe-station-1.0-x.dmg.part");
    fs::write(&part, b"payload").unwrap();
    let dest = publish_no_clobber(&part, dir, name).unwrap();
    assert_eq!(dest, dir.join("vibe-station-1.0-x-3.dmg"));
    assert_eq!(fs::read(dir.join(name)).unwrap(), b"user");
    assert_eq!(
        fs::read(dir.join("vibe-station-1.0-x-2.dmg")).unwrap(),
        b"user1"
    );
    assert!(!part.exists());
    assert_eq!(fs::read(&dest).unwrap(), b"payload");
}

#[test]
fn publish_gives_up_after_too_many_copies() {
    let t = tempdir().unwrap();
    let dir = t.path();
    for i in 0..=MAX_COPIES {
        fs::write(dir.join(candidate_name("p.deb", i)), b"x").unwrap();
    }
    let part = dir.join(".p.deb.part");
    fs::write(&part, b"payload").unwrap();
    let err = publish_no_clobber(&part, dir, "p.deb").unwrap_err();
    assert_eq!(err.reason, UpdateReason::WriteFailed);
    assert!(err.message.contains("too many copies"));
}

#[test]
fn placeholder_fallback_publishes_skips_and_cleans_up() {
    let t = tempdir().unwrap();
    let dir = t.path();
    // free candidate
    let part = dir.join(".a.part");
    fs::write(&part, b"bytes").unwrap();
    let cand = dir.join("a.dmg");
    assert!(publish_via_placeholder(&part, &cand).unwrap());
    assert_eq!(fs::read(&cand).unwrap(), b"bytes");
    assert!(!part.exists());
    // taken candidate
    let part2 = dir.join(".b.part");
    fs::write(&part2, b"new").unwrap();
    assert!(!publish_via_placeholder(&part2, &cand).unwrap());
    assert_eq!(fs::read(&cand).unwrap(), b"bytes");
    // rename fails (part missing): no empty placeholder left behind
    let cand2 = dir.join("c.dmg");
    assert!(publish_via_placeholder(&dir.join(".missing.part"), &cand2).is_err());
    assert!(!cand2.exists());
}

#[test]
fn sweep_removes_only_old_regular_parts() {
    let t = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let dir = t.path();
    let old1 = dir.join(".vibe-station-1.0-x.dmg.part");
    let old2 = dir.join(".vibe-station-old.deb.part");
    let keep = dir.join("keep.part");
    let published = dir.join("vibe-station-1.0-x.dmg");
    let fresh = dir.join(".vibe-station-fresh.dmg.part");
    let target = outside.path().join("target");
    let link = dir.join(".vibe-station-link.part");
    for p in [&old1, &old2, &keep, &published, &target] {
        fs::write(p, b"x").unwrap();
        age(p, 7200);
    }
    std::os::unix::fs::symlink(&target, &link).unwrap();
    fs::write(&fresh, b"x").unwrap();

    sweep_stale_parts(dir);

    assert!(!old1.exists());
    assert!(!old2.exists());
    for p in [&fresh, &keep, &published, &target] {
        assert!(p.exists(), "{} should remain", p.display());
    }
    assert!(fs::symlink_metadata(&link).is_ok(), "symlink should remain");
}

#[test]
fn downloads_dir_prefers_home_downloads() {
    let t = tempdir().unwrap();
    let home = t.path().join("home");
    let vst_home = t.path().join("vst");
    fs::create_dir_all(&home).unwrap();
    assert_eq!(downloads_dir(&home, &vst_home), vst_home.join("downloads"));
    fs::create_dir_all(home.join("Downloads")).unwrap();
    assert_eq!(downloads_dir(&home, &vst_home), home.join("Downloads"));
    assert_eq!(
        downloads_dir(Path::new(""), &vst_home),
        vst_home.join("downloads")
    );
}

#[test]
fn deb_steps_match_the_legacy_wire_output_and_are_compat() {
    let steps = deb_steps("/x/y.deb");
    assert_eq!(
        steps,
        vec![
            ManualStep {
                kind: ManualStepKind::Command,
                text: "sudo apt install /x/y.deb".into(),
                url: None,
                compat: true,
            },
            ManualStep {
                kind: ManualStepKind::Text,
                text: DEB_RELAUNCH_TEXT.into(),
                url: None,
                compat: true,
            },
        ]
    );
}

#[test]
fn dmg_step_is_one_compat_text_step() {
    let path = "/d/vibe-station-1.2.3-x.dmg";
    assert_eq!(
        dmg_steps(path),
        vec![ManualStep {
            kind: ManualStepKind::Text,
            text: dmg_downloaded_text(path),
            url: None,
            compat: true,
        }]
    );
}

#[test]
fn quarantine_value_shape() {
    let v = quarantine_value(SystemTime::UNIX_EPOCH + Duration::from_secs(0x1234_5678));
    assert_eq!(v, "0081;12345678;vibe-station;");
}

/// Serve a signed v1.2.3 manifest listing `listed` plus the asset bytes at
/// `/save/<name>`. Returns the ctx (downloads into `<tmp>/Downloads`).
fn fixture(
    t: &Path,
    listed: &[(&str, &[u8])],
    served: &[(&str, &[u8])],
) -> (InstallCtx, Vec<mockito::Mock>) {
    let kid = [3u8; 8];
    let (key, kp) = keypair_from_seed([9u8; 32], kid);
    let man = manifest_bytes("v1.2.3", listed);
    let sig = sign_minisig(&kp, kid, &man, "vibe-station v1.2.3");
    let mut mocks = vec![
        mockito::mock("GET", "/save/SHA256SUMS")
            .with_body(man)
            .create(),
        mockito::mock("GET", "/save/SHA256SUMS.minisig")
            .with_body(sig)
            .create(),
    ];
    for (name, body) in served {
        mocks.push(
            mockito::mock("GET", format!("/save/{name}").as_str())
                .with_body(body)
                .create(),
        );
    }
    let base = mockito::server_url();
    let mk = |name: &str| AssetRef {
        name: name.to_string(),
        url: format!("{base}/save/{name}"),
        size: 10,
    };
    let ctx = InstallCtx {
        vst_home: t.join("vst_home"),
        latest: "1.2.3".into(),
        current: "0.0.1".into(),
        trusted_keys: vec![key],
        assets: vec![mk("SHA256SUMS"), mk("SHA256SUMS.minisig")],
        targets: vec![],
        boot_exe: PathBuf::from("/bin/vst"),
        appimage_env: None,
        keep_prev: false,
        downloads_dir: t.join("Downloads"),
        reuse_download: None,
        package_platform: "other",
    };
    (ctx, mocks)
}

async fn manifest_for(ctx: &InstallCtx, client: &reqwest::Client) -> Manifest {
    download::fetch_verified_manifest(
        client,
        &ctx.assets,
        &ctx.latest,
        &ctx.current,
        &ctx.trusted_keys,
    )
    .await
    .unwrap()
}

fn deb_asset(body: &[u8]) -> AssetRef {
    AssetRef {
        name: "test-pkg.deb".into(),
        url: format!("{}/save/test-pkg.deb", mockito::server_url()),
        size: body.len() as u64,
    }
}

fn no_progress(_: InstallStage, _: u8) {}

#[tokio::test]
async fn save_package_publishes_versioned_0644_and_never_clobbers() {
    let _g = LOCK.lock().await;
    let t = tempdir().unwrap();
    let body: &[u8] = b"fake-deb-content";
    let (ctx, _m) = fixture(
        t.path(),
        &[("test-pkg.deb", body)],
        &[("test-pkg.deb", body)],
    );
    let client = reqwest::Client::new();
    let manifest = manifest_for(&ctx, &client).await;
    let asset = deb_asset(body);

    let d = save_package(
        &ctx,
        &asset,
        DownloadKind::Deb,
        &manifest,
        &client,
        &no_progress,
        Arc::new(CancelToken::new()),
    )
    .await
    .unwrap();
    let dir = t.path().join("Downloads");
    let want = fs::canonicalize(&dir)
        .unwrap()
        .join("vibe-station-1.2.3-test-pkg.deb");
    assert_eq!(PathBuf::from(&d.path), want);
    assert_eq!(fs::read(&want).unwrap(), body);
    let mode = fs::metadata(&want).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o644);
    assert_eq!(d.sha256, manifest.sha256_of("test-pkg.deb").unwrap());
    assert_eq!(d.size, body.len() as u64);
    assert_eq!(d.version, "1.2.3");
    assert_eq!(d.kind, DownloadKind::Deb);
    let parts = fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".part"))
        .count();
    assert_eq!(parts, 0);

    // second save: the first file is left alone, the new one gets "-2"
    fs::write(&want, b"user edited").unwrap();
    let d2 = save_package(
        &ctx,
        &asset,
        DownloadKind::Deb,
        &manifest,
        &client,
        &no_progress,
        Arc::new(CancelToken::new()),
    )
    .await
    .unwrap();
    assert!(d2.path.ends_with("vibe-station-1.2.3-test-pkg-2.deb"));
    assert_eq!(fs::read(&want).unwrap(), b"user edited");
    assert_eq!(fs::read(&d2.path).unwrap(), body);
}

#[tokio::test]
async fn save_package_checksum_mismatch_leaves_nothing() {
    let _g = LOCK.lock().await;
    let t = tempdir().unwrap();
    let served: &[u8] = b"tampered-bytes";
    let (ctx, _m) = fixture(
        t.path(),
        &[("test-pkg.deb", b"the-real-bytes")],
        &[("test-pkg.deb", served)],
    );
    let client = reqwest::Client::new();
    let manifest = manifest_for(&ctx, &client).await;
    let err = save_package(
        &ctx,
        &deb_asset(served),
        DownloadKind::Deb,
        &manifest,
        &client,
        &no_progress,
        Arc::new(CancelToken::new()),
    )
    .await
    .unwrap_err();
    assert_eq!(err.reason, UpdateReason::ChecksumMismatch);
    let left: Vec<_> = fs::read_dir(t.path().join("Downloads"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert!(left.is_empty(), "{left:?}");
}

#[test]
fn part_name_carries_the_pid_and_is_swept() {
    let n = part_name("vibe-station-1.2.3-x.dmg", 4242);
    assert_eq!(n, ".vibe-station-1.2.3-x.dmg.4242.part");
    let t = tempfile::tempdir().unwrap();
    let p = t.path().join(&n);
    fs::write(&p, b"x").unwrap();
    age(&p, STALE_PART_AGE.as_secs() + 5);
    sweep_stale_parts(t.path());
    assert!(!p.exists());
}
