//! Source file and line for the elements of a debuggable Compose app on an
//! emulator (never a phone), from our agent in `source-agent/`. An enrichment
//! only: any failure leaves the elements as they were, silently.
//!
//! An app has source information only when it was on before it composed. After
//! `vst device install` the agent is left in the app's `startup_agents`, so
//! every later start composes with it; nothing is ever launched or recreated.
//! Only apps installed that way are ever attached to.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use sha2::{Digest, Sha256};
use vst_types::devices::{DeviceUiResponse, UiRect};

use super::adb::is_emulator;
use super::Adb;
use crate::checkout::{built_from, BuiltFrom};
use crate::error::{DeviceError, Result};
use crate::shell;

const SUMS: &str = include_str!("../../source-agent/SHA256SUMS");
const DEX: &[u8] = include_bytes!("../../source-agent/vst-source.dex");
const ARM64: &[u8] = include_bytes!("../../source-agent/vst-source-arm64-v8a.so");
const X86_64: &[u8] = include_bytes!("../../source-agent/vst-source-x86_64.so");
/// Starts the name of each file the agent writes call sites to.
const OUTPUT: &str = "vst-source-out-";
/// A read that takes longer goes without source lines.
const READ_TIMEOUT: Duration = Duration::from_secs(4);
/// An element and a call site this much alike are the same thing.
const SAME: f32 = 0.6;

#[derive(Default)]
pub(super) struct Sources {
    /// What each `vst device install` was built from, by the APK's path on the
    /// device: a new path for every install, so a record never outlives its
    /// build.
    records: Mutex<HashMap<String, BuiltFrom>>,
    /// By serial: our files on one device are touched by one caller at a time.
    devices: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

/// One app-code call site, its box as 0-1 of the picture.
struct Site {
    rect: UiRect,
    depth: u32,
    line: u32,
    file: String,
}

/// A name safe to put in a device shell script.
fn package_name(name: &str) -> Option<&str> {
    let safe = |c: char| c.is_ascii_alphanumeric() || c == '.' || c == '_';
    (!name.is_empty() && name.chars().all(safe)).then_some(name)
}

fn hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Names the files on the device after this build of them.
fn name() -> String {
    format!("vst-source-{}", &hex(SUMS.as_bytes())[..8])
}

/// Third-party packages as `pm list packages -f` prints them.
pub(super) async fn packages(adb: &Adb, serial: &str) -> Option<HashSet<String>> {
    if !is_emulator(serial) {
        return None;
    }
    let out = adb.shell(serial, "pm list packages -f -3").await.ok()?;
    Some(out.lines().map(|l| l.trim().to_string()).collect())
}

/// `package:<apk path>=<name>`; the path itself has `=` in it.
fn listed(line: &str) -> Option<(&str, &str)> {
    let (path, name) = line.strip_prefix("package:")?.rsplit_once('=')?;
    Some((path, package_name(name)?))
}

/// Puts the agent's files into the app's `code_cache` and gives that folder.
/// Fails for an app that isn't debuggable (`run-as` refuses it).
async fn place(adb: &Adb, serial: &str, package: &str, startup: bool) -> Result<String> {
    let abi = adb.shell(serial, "getprop ro.product.cpu.abi").await?;
    let so = match abi.trim() {
        "arm64-v8a" => ARM64,
        "x86_64" => X86_64,
        _ => return Err(DeviceError::Unsupported),
    };
    let name = name();
    let have = format!("run-as {package} true && ls /data/local/tmp");
    let have = adb.shell(serial, &have).await?;
    for (suffix, bytes) in [("so", so), ("dex", DEX)] {
        let file = format!("{name}.{suffix}");
        if !have.lines().any(|l| l.trim() == file) {
            push(adb, serial, bytes, &file).await?;
        }
    }
    // Each file appears whole. Android refuses to load a dex file that can be
    // written to. Output left by a read that was cut off goes too.
    let mut script = format!(
        "mkdir -p code_cache && cd code_cache && rm -f {OUTPUT}* && \
         {{ [ -f {name}.so ] || {{ cp /data/local/tmp/{name}.so {name}.so.tmp && \
         mv -f {name}.so.tmp {name}.so; }}; }} && \
         {{ [ -f {name}.dex ] || {{ rm -f {name}.dex.tmp && \
         cp /data/local/tmp/{name}.dex {name}.dex.tmp && chmod 400 {name}.dex.tmp && \
         mv -f {name}.dex.tmp {name}.dex; }}; }}"
    );
    if startup {
        script.push_str(&format!(
            " && mkdir -p startup_agents && cp {name}.so {name}.start.tmp \
              && rm -f startup_agents/vst-source-* \
              && mv -f {name}.start.tmp startup_agents/{name}.so"
        ));
    }
    script.push_str(" && pwd");
    let script = format!("run-as {package} sh -c {}", shell::quote(&script));
    let folder = adb.shell(serial, &script).await?.trim().to_string();
    let safe = |c: char| c.is_ascii_alphanumeric() || "/._-".contains(c);
    if folder.starts_with('/') && folder.chars().all(safe) {
        Ok(folder)
    } else {
        Err(DeviceError::Failed("no app folder".into()))
    }
}

/// Puts a file in the device's temporary folder, complete or not at all.
async fn push(adb: &Adb, serial: &str, bytes: &[u8], file: &str) -> Result<()> {
    let to = format!("/data/local/tmp/{file}");
    adb.push_bytes(serial, bytes, &format!("{to}.tmp")).await?;
    // The app copies it under its own user, whatever our umask was.
    let publish = format!("chmod 644 {to}.tmp && mv -f {to}.tmp {to}");
    adb.shell(serial, &publish).await.map(drop)
}

/// Takes the agent out of the app's later starts.
async fn remove_startup(adb: &Adb, serial: &str, package: &str) -> Result<()> {
    let script = "rm -f code_cache/startup_agents/vst-source-*";
    let script = format!("run-as {package} sh -c {}", shell::quote(script));
    adb.shell(serial, &script).await.map(drop)
}

/// `… u0 com.example/.MainActivity t12}`.
fn foreground(line: &str) -> Option<&str> {
    let component = line.split_whitespace().find(|word| word.contains('/'))?;
    package_name(component.split('/').next()?)
}

/// `left top right bottom depth line file`, tab separated, in screen pixels.
fn sites(out: &str, (width, height): (u32, u32)) -> Vec<Site> {
    let (width, height) = (width as f32, height as f32);
    let site = |line: &str| {
        let mut parts = line.trim_end().splitn(7, '\t');
        let mut number = || parts.next()?.parse::<i32>().ok();
        let (left, top) = (number()?, number()?);
        let (right, bottom) = (number()?, number()?);
        let (depth, line) = (number()?, number()?);
        let part = |v: i32, of: f32| (v as f32 / of).clamp(0.0, 1.0);
        let (x, y) = (part(left, width), part(top, height));
        Some(Site {
            rect: UiRect {
                x,
                y,
                w: part(right, width) - x,
                h: part(bottom, height) - y,
            },
            depth: u32::try_from(depth).ok()?,
            line: u32::try_from(line).ok()?,
            file: parts.next()?.to_string(),
        })
    };
    out.lines().filter_map(site).collect()
}

/// Intersection over union.
fn overlap(a: &UiRect, b: &UiRect) -> f32 {
    let w = (a.x + a.w).min(b.x + b.w) - a.x.max(b.x);
    let h = (a.y + a.h).min(b.y + b.h) - a.y.max(b.y);
    let both = w.max(0.0) * h.max(0.0);
    let either = a.w * a.h + b.w * b.h - both;
    if either > 0.0 {
        both / either
    } else {
        0.0
    }
}

/// Gives each element the call site that drew the same box; of equally good
/// ones the deepest, which is the most specific call. Whether any got one.
fn attach(tree: &mut DeviceUiResponse, sites: &[Site]) -> bool {
    let mut any = false;
    for element in &mut tree.elements {
        let scored = || sites.iter().map(|s| (overlap(&s.rect, &element.rect), s));
        let best = scored().map(|(score, _)| score).fold(0.0, f32::max);
        if best < SAME {
            continue;
        }
        let Some((_, site)) = scored()
            .filter(|(score, _)| *score >= best - 0.02)
            .max_by_key(|(_, s)| s.depth)
        else {
            continue;
        };
        element.file = Some(site.file.clone());
        element.line = Some(site.line);
        any = true;
    }
    any
}

/// Whether the build on the device may differ from the code as it is now:
/// built from uncommitted or unknown code, or its checkout has changed since.
async fn outdated(built: BuiltFrom) -> bool {
    let (Some(commit), Some(worktree)) = (&built.commit, &built.worktree) else {
        return true;
    };
    if built.dirty {
        return true;
    }
    let now = built_from(worktree.as_ref()).await;
    now.dirty || now.commit.as_ref() != Some(commit)
}

impl Sources {
    fn records(&self) -> MutexGuard<'_, HashMap<String, BuiltFrom>> {
        self.records.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn device(&self, serial: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut devices = self.devices.lock().unwrap_or_else(PoisonError::into_inner);
        Arc::clone(devices.entry(serial.to_string()).or_default())
    }

    /// After an install: `before` is [`packages`] from just before it. Without
    /// `built` the user wants no source lines: our startup file is removed.
    pub(super) async fn installed(
        &self,
        adb: &Adb,
        serial: &str,
        before: Option<HashSet<String>>,
        built: Option<&BuiltFrom>,
    ) {
        let (Some(before), Some(after)) = (before, packages(adb, serial).await) else {
            return;
        };
        let device = self.device(serial);
        let _one = device.lock().await;
        for (apk, package) in after.difference(&before).filter_map(|l| listed(l)) {
            let done = match built {
                Some(built) => {
                    self.records().insert(apk.to_string(), built.clone());
                    place(adb, serial, package, true).await.map(drop)
                }
                None => remove_startup(adb, serial, package).await,
            };
            if let Err(e) = done {
                tracing::debug!("[devices] source lines for this install: {e}");
            }
        }
    }

    /// Adds `file` and `line` to the elements of the app in front.
    pub(super) async fn enrich(
        &self,
        adb: &Adb,
        serial: &str,
        pixels: (u32, u32),
        tree: &mut DeviceUiResponse,
    ) {
        if !is_emulator(serial) {
            return;
        }
        let read = self.read(adb, serial, pixels);
        let Ok(Some((sites, built))) = tokio::time::timeout(READ_TIMEOUT, read).await else {
            return;
        };
        if attach(tree, &sites) {
            tree.source_outdated = outdated(built).await;
        }
    }

    /// The front app's call sites and what it was built from. Nothing is done
    /// to an app that `vst device install` didn't put there.
    async fn read(
        &self,
        adb: &Adb,
        serial: &str,
        pixels: (u32, u32),
    ) -> Option<(Vec<Site>, BuiltFrom)> {
        let front = "dumpsys activity activities | grep -m1 ResumedActivity";
        let front = adb.shell(serial, front).await.ok()?;
        let package = foreground(&front)?;
        let path = format!("pm path {package} | head -n 1");
        let path = adb.shell(serial, &path).await.ok()?;
        let apk = path.trim().strip_prefix("package:")?;
        let built = self.records().get(apk).cloned()?;
        let device = self.device(serial);
        let _one = device.lock().await;
        let folder = place(adb, serial, package, false).await.ok()?;
        let name = name();
        let out = format!("{OUTPUT}{}", uuid::Uuid::new_v4().simple());
        // The agent renames the file into place when it is complete.
        let wait = format!(
            "cd code_cache; i=0; while [ ! -f {out} ] && [ $i -lt 25 ]; do sleep 0.1; i=$((i+1)); done; \
             cat {out}; rm -f {out} {out}.tmp; true"
        );
        let script = format!(
            "cmd activity attach-agent {package} {folder}/{name}.so={folder}/{out} >/dev/null \
             && run-as {package} sh -c {}",
            shell::quote(&wait)
        );
        let lines = adb.shell(serial, &script).await.ok()?;
        Some((sites(&lines, pixels), built))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vst_types::devices::UiElement;

    #[test]
    fn the_committed_agent_matches_its_checksums() {
        let files = [
            ("vst-source.dex", DEX),
            ("vst-source-arm64-v8a.so", ARM64),
            ("vst-source-x86_64.so", X86_64),
        ];
        for (file, bytes) in files {
            let line = format!("{}  {file}", hex(bytes));
            assert!(SUMS.lines().any(|l| l == line), "{file}");
        }
    }

    #[test]
    fn reads_the_package_in_front_and_newly_listed_apks() {
        let line = "  topResumedActivity=ActivityRecord{1a u0 com.example.app/.MainActivity t9}";
        assert_eq!(foreground(line), Some("com.example.app"));
        assert_eq!(
            listed("package:/data/app/~~ab==/com.x-cd==/base.apk=com.x"),
            Some(("/data/app/~~ab==/com.x-cd==/base.apk", "com.x"))
        );
        assert_eq!(listed("package:/a.apk=x;rm"), None);
    }

    #[test]
    fn an_element_gets_the_deepest_call_site_with_its_box() {
        let sites = sites(
            "0\t0\t100\t200\t1\t10\tMain.kt\n10\t10\t60\t40\t3\t20\tMain.kt\n\
             10\t10\t60\t40\t5\t30\tButtons.kt\nbroken\n",
            (100, 200),
        );
        let at = |x, y, w, h| UiElement {
            id: None,
            name: String::new(),
            role: String::new(),
            rect: UiRect { x, y, w, h },
            depth: 0,
            clickable: false,
            file: None,
            line: None,
        };
        let mut tree = DeviceUiResponse {
            elements: vec![at(0.1, 0.05, 0.5, 0.15), at(0.8, 0.8, 0.1, 0.1)],
            source: "accessibility".into(),
            source_outdated: false,
        };
        assert!(attach(&mut tree, &sites));
        let found = &tree.elements[0];
        assert_eq!(
            (found.file.as_deref(), found.line),
            (Some("Buttons.kt"), Some(30))
        );
        assert_eq!(tree.elements[1].line, None);
    }
}
