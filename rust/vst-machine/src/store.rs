//! `machine.json` on disk. Unknown keys are preserved across rewrites.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use vst_types::MachineKind;

const FILE_NAME: &str = "machine.json";
const CORRUPT_NAME: &str = "machine.json.corrupt";

/// The file's contents: the id, the user's overrides and the detection cache.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct MachineFile {
    pub(crate) id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    /// Kept as written, so a kind from a newer daemon survives a rewrite.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) detected: Option<DetectedCache>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

/// The last detection, so a restart never shows `unknown` again.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DetectedCache {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    #[serde(default)]
    pub(crate) kind: MachineKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) os_version: Option<String>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

pub(crate) struct Store {
    path: PathBuf,
    /// False when an existing file could be neither read nor set aside, so it
    /// must not be overwritten.
    writable: bool,
}

impl Store {
    /// Reads the file, creating it with a fresh id when there is none.
    pub(crate) fn open(vst_home: &Path) -> (Self, MachineFile) {
        let path = vst_home.join(FILE_NAME);
        let mut store = Self {
            path,
            writable: true,
        };
        match std::fs::read(&store.path) {
            Ok(bytes) => {
                // The parse error is not logged: it can quote the names.
                match serde_json::from_slice::<MachineFile>(&bytes) {
                    Ok(file) if !file.id.is_empty() => return (store, file),
                    _ => {
                        tracing::warn!("machine.json is unreadable; starting a new identity");
                        if let Err(err) = std::fs::rename(&store.path, vst_home.join(CORRUPT_NAME))
                        {
                            tracing::warn!(error = %err, "could not set machine.json aside");
                            store.writable = false;
                        }
                    }
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => {
                tracing::warn!(error = %err, "could not read machine.json");
                store.writable = false;
            }
        }
        let file = MachineFile {
            id: uuid::Uuid::new_v4().to_string(),
            ..MachineFile::default()
        };
        if store.writable {
            if let Err(err) = store.write(&file) {
                tracing::warn!(error = %err, "could not create machine.json");
            }
        }
        (store, file)
    }

    /// Writes through a temp file and a rename.
    pub(crate) fn write(&self, file: &MachineFile) -> std::io::Result<()> {
        if !self.writable {
            return Err(std::io::Error::new(
                ErrorKind::PermissionDenied,
                "machine.json could not be read, so it is not overwritten",
            ));
        }
        let bytes = serde_json::to_vec_pretty(file)?;
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = self
            .path
            .with_extension(format!("json.tmp-{}", std::process::id()));
        // Owner-only: the file holds the machine name, often a person's.
        write_private(&tmp, &bytes)?;
        std::fs::rename(&tmp, &self.path).inspect_err(|_| {
            // Best effort: the rename error is the one worth reporting.
            let _ = std::fs::remove_file(&tmp);
        })
    }
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(path)?, bytes)
}
