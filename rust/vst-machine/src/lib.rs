#![deny(unsafe_code)]
//! `vst-machine` — the daemon's machine identity (`~/.vibe-station/machine.json`).
//!
//! [`MachineHandle`] owns the file: user overrides (`name`, `kind`) sit beside
//! a cache of the last detection, and an override always wins.

mod detect;
mod kind;
mod store;

use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use vst_types::{clean_text, Machine, MachineKind, PatchMachineBody, ValueSource, MAX_TEXT_CHARS};

pub use detect::resolve_hostname;
use store::{DetectedCache, MachineFile, Store};

/// Longest percent-encoded `mname` put in the pairing URL, in bytes.
const MAX_QR_NAME_BYTES: usize = 120;

/// Everything but the RFC 3986 unreserved characters (a space becomes `%20`).
const QR_VALUE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// Why a machine identity change failed.
#[derive(Debug, thiserror::Error)]
pub enum MachineError {
    /// The request was rejected (HTTP 400).
    #[error("invalid machine value: {0}")]
    Invalid(String),
    /// `machine.json` could not be written.
    #[error("machine identity storage failure")]
    Io(#[from] std::io::Error),
}

/// What probing the host found.
#[derive(Clone)]
pub struct Detected {
    pub name: Option<String>,
    pub kind: MachineKind,
    pub model: Option<String>,
    pub os_version: String,
}

impl std::fmt::Debug for Detected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The detected name can hold a person's name.
        f.debug_struct("Detected")
            .field("kind", &self.kind)
            .field("model", &self.model)
            .field("os_version", &self.os_version)
            .finish_non_exhaustive()
    }
}

/// Shared handle owning `machine.json` and the cached [`Machine`].
#[derive(Clone)]
pub struct MachineHandle {
    inner: Arc<Inner>,
}

struct Inner {
    store: Store,
    /// Name shown before any detection or override.
    fallback_name: String,
    file: Mutex<MachineFile>,
    /// Serializes writers so disk writes and notifications keep one order.
    /// `on_change` runs under it, so the callback must not change the machine.
    update: Mutex<()>,
    on_change: Arc<dyn Fn(&Machine) + Send + Sync>,
}

impl std::fmt::Debug for MachineHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MachineHandle").finish_non_exhaustive()
    }
}

impl MachineHandle {
    /// Loads (or creates) the identity under `vst_home`. Starts no processes.
    pub fn load(vst_home: &Path, on_change: Arc<dyn Fn(&Machine) + Send + Sync>) -> Self {
        let (store, file) = Store::open(vst_home);
        Self {
            inner: Arc::new(Inner {
                store,
                fallback_name: detect::fallback_name(),
                file: Mutex::new(file),
                update: Mutex::new(()),
                on_change,
            }),
        }
    }

    pub fn get(&self) -> Machine {
        self.build(&self.file())
    }

    pub fn id(&self) -> String {
        self.file().id.clone()
    }

    /// Applies user overrides; [`MachineError::Invalid`] maps to HTTP 400.
    pub fn patch(&self, body: PatchMachineBody) -> Result<Machine, MachineError> {
        // Validate both fields before changing either.
        let name = body.name.map(parse_name).transpose()?;
        let kind = body.kind.map(parse_kind).transpose()?;

        let _order = self.update_lock();
        let before = self.file().clone();
        let mut next = before.clone();
        if let Some(name) = name {
            next.name = name;
        }
        if let Some(kind) = kind {
            next.kind = kind;
        }
        if next != before {
            self.inner.store.write(&next)?;
        }
        Ok(self.commit(&before, next))
    }

    /// Persists the detection cache and notifies if the [`Machine`] changed.
    ///
    /// A value the probes could not find keeps the cached one, so a timed-out
    /// probe never turns a known machine back into `unknown`.
    pub fn apply_detected(&self, d: Detected) {
        let _order = self.update_lock();
        let before = self.file().clone();
        let mut next = before.clone();
        let cache = next.detected.get_or_insert_with(DetectedCache::default);
        if let Some(name) = d.name.as_deref().and_then(non_empty) {
            cache.name = Some(name);
        }
        if d.kind != MachineKind::Unknown {
            cache.kind = d.kind;
        }
        if let Some(model) = d.model.as_deref().and_then(non_empty) {
            cache.model = Some(model);
        }
        if let Some(version) = non_empty(&d.os_version) {
            cache.os_version = Some(version);
        }
        if next != before {
            if let Err(err) = self.inner.store.write(&next) {
                tracing::warn!(error = %err, "could not cache the detected machine identity");
            }
        }
        self.commit(&before, next);
    }

    /// Starts host probing. Called only by the daemon's `run`.
    pub fn spawn_detection(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            tracing::warn!("machine detection skipped: no async runtime");
            return;
        };
        let handle = self.clone();
        // One-shot: every probe is bounded by a timeout, so the task ends.
        runtime.spawn(async move {
            let found = detect::detect().await;
            if tokio::task::spawn_blocking(move || handle.apply_detected(found))
                .await
                .is_err()
            {
                tracing::warn!("applying the detected machine identity failed");
            }
        });
    }

    /// `&mid=..[&mname=..&mkind=..]` for the pairing URL.
    pub fn pairing_params(&self) -> String {
        let (machine, known) = {
            let file = self.file();
            let known = file.detected.is_some() || file.name.is_some() || file.kind.is_some();
            (self.build(&file), known)
        };
        let mut out = format!("&mid={}", utf8_percent_encode(&machine.id, QR_VALUE));
        if known {
            out.push_str("&mname=");
            out.push_str(&encode_name(&machine.name));
            out.push_str("&mkind=");
            out.push_str(machine.kind.as_str());
        }
        out
    }

    fn file(&self) -> MutexGuard<'_, MachineFile> {
        // The file value is replaced whole, so a poisoned lock is still consistent.
        self.inner
            .file
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn update_lock(&self) -> MutexGuard<'_, ()> {
        self.inner
            .update
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Publishes `next` and notifies if the visible [`Machine`] changed.
    /// The caller holds the update lock.
    fn commit(&self, before: &MachineFile, next: MachineFile) -> Machine {
        let old = self.build(before);
        let new = self.build(&next);
        *self.file() = next;
        if old != new {
            (self.inner.on_change)(&new);
        }
        new
    }

    fn build(&self, file: &MachineFile) -> Machine {
        let cache = file.detected.as_ref();
        let user_name = file.name.as_deref().and_then(non_empty);
        let name_source = source_of(user_name.is_some());
        let name = user_name
            .or_else(|| cache.and_then(|c| c.name.as_deref()).and_then(non_empty))
            .unwrap_or_else(|| self.inner.fallback_name.clone());
        let user_kind = file.kind.as_deref().map(kind_from_str);
        let kind_source = source_of(user_kind.is_some());
        let kind = user_kind
            .map(Option::unwrap_or_default)
            .or_else(|| cache.map(|c| c.kind))
            .unwrap_or_default();
        Machine {
            id: file.id.clone(),
            name,
            name_source,
            kind,
            kind_source,
            model: cache.and_then(|c| c.model.as_deref()).and_then(non_empty),
            os: detect::os_name().to_string(),
            os_version: cache
                .and_then(|c| c.os_version.as_deref())
                .and_then(non_empty)
                .unwrap_or_default(),
            arch: std::env::consts::ARCH.to_string(),
        }
    }
}

fn source_of(user: bool) -> ValueSource {
    if user {
        ValueSource::User
    } else {
        ValueSource::Detected
    }
}

fn non_empty(value: &str) -> Option<String> {
    Some(clean_text(value)).filter(|v| !v.is_empty())
}

/// `null` or an empty string clears the override (`None`).
fn parse_name(value: Option<String>) -> Result<Option<String>, MachineError> {
    let Some(value) = value else { return Ok(None) };
    if value.trim().chars().count() > MAX_TEXT_CHARS {
        return Err(MachineError::Invalid(format!(
            "name is longer than {MAX_TEXT_CHARS} characters"
        )));
    }
    Ok(non_empty(&value))
}

/// `null` or an empty string clears the override; `unknown` is a real choice.
fn parse_kind(value: Option<String>) -> Result<Option<String>, MachineError> {
    let Some(value) = value else { return Ok(None) };
    let value = value.trim();
    if value.is_empty() {
        return Ok(None);
    }
    match kind_from_str(value) {
        Some(kind) => Ok(Some(kind.as_str().to_string())),
        None => Err(MachineError::Invalid("unknown machine kind".to_string())),
    }
}

fn kind_from_str(value: &str) -> Option<MachineKind> {
    MachineKind::ALL.into_iter().find(|k| k.as_str() == value)
}

/// Percent-encodes `name`, dropping whole characters past the byte budget.
fn encode_name(name: &str) -> String {
    let mut out = String::new();
    let mut buf = [0u8; 4];
    for c in name.chars() {
        let encoded = utf8_percent_encode(c.encode_utf8(&mut buf), QR_VALUE).to_string();
        if out.len() + encoded.len() > MAX_QR_NAME_BYTES {
            break;
        }
        out.push_str(&encoded);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use percent_encoding::percent_decode_str;

    #[test]
    fn pairing_name_round_trips_through_percent_encoding() {
        let home = tempfile::tempdir().unwrap();
        let machine = MachineHandle::load(home.path(), Arc::new(|_| {}));
        let name = "Zoë's Mac mini + ☕";
        machine
            .patch(PatchMachineBody {
                name: Some(Some(name.to_string())),
                kind: None,
            })
            .unwrap();

        let params = machine.pairing_params();
        let encoded = params
            .split('&')
            .find_map(|p| p.strip_prefix("mname="))
            .unwrap();
        assert!(encoded.contains("%20") && encoded.contains("%27"));
        assert!(!encoded.contains('+') && encoded.is_ascii());
        assert_eq!(percent_decode_str(encoded).decode_utf8().unwrap(), name);
    }
}
