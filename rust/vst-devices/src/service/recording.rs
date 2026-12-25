//! Screen recordings, one per device at a time.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use vst_types::artifacts::ScopeKind;
use vst_types::devices::{DeviceCaptureRequest, DeviceRecording};

use super::DeviceService;
use crate::error::{DeviceError, Result};
use crate::record::record;

pub(super) enum Recording {
    /// The video is being opened.
    Starting,
    Running {
        scope: DeviceCaptureRequest,
        stop: CancellationToken,
        /// Answers with what `saved` made of the file.
        task: JoinHandle<Result<String>>,
    },
}

/// Never held across an await.
pub(super) type Recordings = Mutex<HashMap<String, Recording>>;

impl DeviceService {
    fn recordings(&self) -> MutexGuard<'_, HashMap<String, Recording>> {
        self.0
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Records a live device into `path`, for `scope`. `saved` gets the
    /// finished file, however the recording ended.
    pub async fn start_recording<F, Fut>(
        &self,
        id: &str,
        scope: DeviceCaptureRequest,
        path: PathBuf,
        saved: F,
    ) -> Result<()>
    where
        F: FnOnce(PathBuf) -> Fut + Send + 'static,
        Fut: Future<Output = Result<String>> + Send,
    {
        {
            let mut recordings = self.recordings();
            // A finished one nobody asked about is already saved.
            match recordings.get(id) {
                Some(Recording::Starting) => return Err(DeviceError::AlreadyRecording),
                Some(Recording::Running { task, .. }) if !task.is_finished() => {
                    return Err(DeviceError::AlreadyRecording)
                }
                _ => recordings.insert(id.to_string(), Recording::Starting),
            };
        }
        let video = self.stream(id, None).await;
        {
            let mut recordings = self.recordings();
            // Shutdown took the marker meanwhile.
            if !matches!(recordings.get(id), Some(Recording::Starting)) {
                return Err(DeviceError::Failed("recording was called off".into()));
            }
            let video = match video {
                Ok(video) => video,
                Err(e) => {
                    recordings.remove(id);
                    return Err(e);
                }
            };
            let since = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            self.state().recording.insert(
                id.to_string(),
                DeviceRecording {
                    id: id.to_string(),
                    since,
                    scope: scope.clone(),
                },
            );
            let stop = CancellationToken::new();
            let stopped = stop.clone();
            let (service, device) = (self.clone(), id.to_string());
            let task = tokio::spawn(async move {
                let result = match record(video, &path, stopped).await {
                    Ok(()) => saved(path).await,
                    Err(e) => {
                        tracing::warn!("[devices] recording failed: {e}");
                        // Nothing playable to keep.
                        let _ = tokio::fs::remove_file(&path).await;
                        Err(DeviceError::Failed(format!("couldn't record: {e}")))
                    }
                };
                // Also when it stopped by itself, at a limit: clients then collect it.
                service.state().recording.remove(&device);
                service.publish();
                result
            });
            recordings.insert(id.to_string(), Recording::Running { scope, stop, task });
        }
        self.publish();
        Ok(())
    }

    /// Ends the recording and returns where it was saved.
    pub async fn stop_recording(&self, id: &str) -> Result<String> {
        let task = {
            let mut recordings = self.recordings();
            match recordings.remove(id) {
                Some(Recording::Running { stop, task, .. }) => {
                    stop.cancel();
                    task
                }
                Some(starting) => {
                    recordings.insert(id.to_string(), starting);
                    return Err(DeviceError::NotRecording);
                }
                None => return Err(DeviceError::NotRecording),
            }
        };
        task.await
            .map_err(|_| DeviceError::Failed("recording failed".into()))?
    }

    /// Ends the recordings saved to one worktree or project, which is gone.
    pub async fn stop_recordings_in(&self, kind: ScopeKind, scope_id: &str) {
        let ids: Vec<String> = self
            .recordings()
            .iter()
            .filter(|(_, r)| {
                matches!(r, Recording::Running { scope, .. }
                    if scope.scope_kind == kind && scope.scope_id == scope_id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            // Its scope is gone, so saving it is expected to fail.
            let _ = self.stop_recording(&id).await;
        }
    }

    /// Shutdown: finishes every file.
    pub async fn stop_recordings(&self) {
        let all: Vec<Recording> = self.recordings().drain().map(|r| r.1).collect();
        let finished = async {
            let mut tasks = Vec::new();
            for recording in all {
                if let Recording::Running { stop, task, .. } = recording {
                    stop.cancel();
                    tasks.push(task);
                }
            }
            for task in tasks {
                // A failed one has said so already.
                let _ = task.await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(5), finished)
            .await
            .is_err()
        {
            tracing::warn!("[devices] recordings were not saved in time");
        }
    }
}
