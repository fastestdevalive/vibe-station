//! Helper processes we start (idb_companion, scrcpy's adb clients). Each is
//! recorded with its start time and a marker from its command line, so that
//! after a crash only those exact processes are reaped.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rustix::process::{kill_process, Pid, Signal};
use serde::{Deserialize, Serialize};

use crate::tools;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Record {
    pid: u32,
    started: String,
    marker: String,
}

#[derive(Debug)]
pub struct Helpers {
    file: PathBuf,
    records: Mutex<Vec<Record>>,
}

/// `(start time, command line)` of a running process.
async fn inspect(pid: u32) -> Option<(String, String)> {
    let ask = |field: &'static str| async move {
        let out = tools::run(
            Path::new("/bin/ps"),
            &["-o", field, "-p", &pid.to_string()],
            tools::QUICK,
        )
        .await
        .ok()?;
        Some(String::from_utf8_lossy(&out).trim().to_string())
    };
    Some((ask("lstart=").await?, ask("command=").await?))
}

fn signal(pid: u32) {
    if let Some(pid) = i32::try_from(pid).ok().and_then(Pid::from_raw) {
        // Gone already is fine.
        let _ = kill_process(pid, Signal::TERM);
    }
}

impl Helpers {
    pub fn new(file: PathBuf) -> Self {
        Self {
            file,
            records: Mutex::new(Vec::new()),
        }
    }

    fn save(&self, records: &[Record]) {
        let Ok(json) = serde_json::to_vec(records) else {
            return;
        };
        let written = self
            .file
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(&self.file, json));
        if let Err(e) = written {
            tracing::warn!("[devices] could not record helper processes: {e}");
        }
    }

    fn edit(&self, f: impl FnOnce(&mut Vec<Record>)) {
        let mut records = self
            .records
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        f(&mut records);
        self.save(&records);
    }

    /// Records a child of ours until the returned value is dropped.
    pub async fn add(self: &Arc<Self>, pid: u32, marker: &str) -> Recorded {
        if let Some((started, _)) = inspect(pid).await {
            let marker = marker.to_string();
            self.edit(|r| {
                r.push(Record {
                    pid,
                    started,
                    marker,
                })
            });
        }
        Recorded {
            helpers: Arc::clone(self),
            pid,
        }
    }

    pub fn remove(&self, pid: u32) {
        self.edit(|r| r.retain(|x| x.pid != pid));
    }

    /// Ends the processes a previous daemon left behind: same pid, same start
    /// time and our marker in the command line.
    pub async fn reap(&self) {
        let old: Vec<Record> = std::fs::read(&self.file)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        for record in old {
            if inspect(record.pid).await.is_some_and(|(started, command)| {
                started == record.started && command.contains(&record.marker)
            }) {
                signal(record.pid);
            }
        }
        self.edit(|_| {});
    }

    /// Shutdown: ends everything still recorded that is still the process we
    /// started (a pid can be reused).
    pub async fn kill_all(&self) {
        let mut left = Vec::new();
        self.edit(|records| left = std::mem::take(records));
        for record in left {
            if inspect(record.pid)
                .await
                .is_some_and(|(started, _)| started == record.started)
            {
                signal(record.pid);
            }
        }
    }
}

/// Removes its record when dropped, which is when the child is dropped too.
#[derive(Debug)]
pub struct Recorded {
    helpers: Arc<Helpers>,
    pid: u32,
}

impl Drop for Recorded {
    fn drop(&mut self) {
        self.helpers.remove(self.pid);
    }
}
