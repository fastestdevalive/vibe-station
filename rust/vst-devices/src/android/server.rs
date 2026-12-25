//! One scrcpy server process on a device and our connection to it through an
//! adb forward. Ported from zoes-device `android/session.go` (MIT).

use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::task::JoinHandle;

use super::protocol::{self, CODEC_H264, DEVICE_NAME_LEN, SERVER_VERSION};
use super::Adb;
use crate::error::{DeviceError, Result};
use crate::helpers::{Helpers, Recorded};
use crate::tools;

const START_LOG_LINES: usize = 3;
const START_TIMEOUT: Duration = Duration::from_secs(15);
const GRACE: Duration = Duration::from_millis(300);
const EXIT_TIMEOUT: Duration = Duration::from_secs(3);

/// Puts the server jar on the device as `remote`.
pub(super) async fn push(adb: &Adb, serial: &str, remote: &str) -> Result<()> {
    adb.push_bytes(serial, protocol::SERVER, remote).await
}

/// An adb port forward, removed when dropped.
pub(super) struct Forward {
    adb: Adb,
    serial: String,
    port: Option<u16>,
}

impl Forward {
    pub fn new(adb: &Adb, serial: &str, port: u16) -> Self {
        Self {
            adb: adb.clone(),
            serial: serial.into(),
            port: Some(port),
        }
    }

    /// A failure means the device is gone, and the forward with it.
    async fn remove(adb: Adb, serial: String, port: u16) {
        let forward = format!("tcp:{port}");
        let _ = adb
            .on(&serial, &["forward", "--remove", &forward], tools::QUICK)
            .await;
    }

    pub async fn close(mut self) {
        if let Some(port) = self.port.take() {
            Self::remove(self.adb.clone(), self.serial.clone(), port).await;
        }
    }
}

impl Drop for Forward {
    fn drop(&mut self) {
        let Some(port) = self.port.take() else { return };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(Self::remove(self.adb.clone(), self.serial.clone(), port));
        }
    }
}

/// The last error lines the server printed while starting. It can't have seen
/// typed text or the screen yet; nothing is kept once it is connected.
#[derive(Clone, Default)]
struct StartLog(Arc<Mutex<Option<VecDeque<String>>>>);

impl StartLog {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(Some(VecDeque::new()))))
    }

    fn lines(&self) -> MutexGuard<'_, Option<VecDeque<String>>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Reads `output` to its end, so the server never blocks on it.
    fn drain(&self, output: impl AsyncRead + Unpin + Send + 'static) -> JoinHandle<()> {
        let log = self.clone();
        tokio::spawn(async move {
            let mut output = BufReader::new(output);
            let mut line = Vec::new();
            while output
                .read_until(b'\n', &mut line)
                .await
                .is_ok_and(|n| n > 0)
            {
                log.keep(&String::from_utf8_lossy(&line));
                line.clear();
            }
        })
    }

    fn keep(&self, line: &str) {
        if let Some(lines) = self.lines().as_mut() {
            if line.contains("ERROR") || line.contains("Exception") {
                lines.push_back(line.trim().chars().take(200).collect());
                if lines.len() > START_LOG_LINES {
                    lines.pop_front();
                }
            }
        }
    }

    /// The reason kept so far; stops keeping.
    fn take(&self) -> String {
        let lines = self.lines().take().unwrap_or_default();
        Vec::from(lines).join(" / ")
    }
}

pub(super) struct Server {
    adb: Adb,
    serial: String,
    scid: String,
    port: u16,
    child: Child,
    forward: Forward,
    _record: Option<Recorded>,
}

impl Server {
    /// Starts the server with `args` and returns it with its connected socket.
    pub async fn start(
        adb: &Adb,
        serial: &str,
        remote: &str,
        args: &[String],
        video: bool,
        helpers: Arc<Helpers>,
    ) -> Result<(Self, TcpStream)> {
        // A random 31-bit id names this server's socket.
        let scid = format!(
            "{:08x}",
            uuid::Uuid::new_v4().as_u128() as u32 & 0x7fff_ffff
        );
        let socket = format!("localabstract:scrcpy_{scid}");
        let out = adb
            .on(serial, &["forward", "tcp:0", &socket], tools::QUICK)
            .await?;
        let port = String::from_utf8_lossy(&out)
            .trim()
            .parse()
            .map_err(|_| DeviceError::Failed("adb forward gave no port".into()))?;
        let script = format!(
            "CLASSPATH={remote} app_process / com.genymobile.scrcpy.Server {SERVER_VERSION} scid={scid} \
             tunnel_forward=true audio=false cleanup=false {}",
            args.join(" ")
        );
        let forward = Forward::new(adb, serial, port);
        let mut child = Command::new(&adb.path)
            .args(["-s", serial, "shell", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| DeviceError::Failed(format!("couldn't start the helper: {e}")))?;
        let log = StartLog::new();
        let readers = [
            child.stdout.take().map(|out| log.drain(out)),
            child.stderr.take().map(|err| log.drain(err)),
        ];
        let record = match child.id() {
            Some(pid) => Some(helpers.add(pid, &format!("scid={scid}")).await),
            None => None,
        };
        let mut server = Self {
            adb: adb.clone(),
            serial: serial.into(),
            scid,
            port,
            child,
            forward,
            _record: record,
        };
        match server.connect(video).await {
            Ok(stream) => {
                log.take();
                Ok((server, stream))
            }
            Err(e) => {
                server.stop().await;
                // The child is gone, so its output ends.
                for reader in readers.into_iter().flatten() {
                    let _ = tokio::time::timeout(GRACE, reader).await;
                }
                let why = log.take();
                Err(if why.is_empty() {
                    e
                } else {
                    DeviceError::Failed(format!("{e}: {why}"))
                })
            }
        }
    }

    /// adb accepts the connection whether or not the server listens yet, so the
    /// server's dummy byte is the proof.
    async fn connect(&mut self, video: bool) -> Result<TcpStream> {
        let deadline = tokio::time::Instant::now() + START_TIMEOUT;
        let failed = |why: &str| DeviceError::Failed(format!("the screen helper {why}"));
        loop {
            if self.child.try_wait().is_ok_and(|s| s.is_some()) {
                return Err(failed("exited"));
            }
            if tokio::time::Instant::now() > deadline {
                return Err(failed("didn't start"));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            let Ok(mut stream) = TcpStream::connect(("127.0.0.1", self.port)).await else {
                continue;
            };
            let mut dummy = [0; 1];
            if !matches!(
                tokio::time::timeout(Duration::from_secs(1), stream.read_exact(&mut dummy)).await,
                Ok(Ok(_))
            ) {
                continue;
            }
            let mut meta = vec![0; DEVICE_NAME_LEN + if video { 4 } else { 0 }];
            tokio::time::timeout(START_TIMEOUT, stream.read_exact(&mut meta))
                .await
                .ok()
                .and_then(std::result::Result::ok)
                .ok_or_else(|| failed("sent no header"))?;
            if video && meta[DEVICE_NAME_LEN..] != CODEC_H264.to_be_bytes() {
                return Err(failed("answered with another codec"));
            }
            return Ok(stream);
        }
    }

    /// Ends the server. The caller has closed the socket, which a server with
    /// nothing to send does not notice; after a moment it is killed by its id.
    pub async fn stop(mut self) {
        if tokio::time::timeout(GRACE, self.child.wait())
            .await
            .is_err()
        {
            // Scoped to our own random id on the device.
            let _ = self
                .adb
                .shell(&self.serial, &format!("pkill -f scid={}", self.scid))
                .await;
            if tokio::time::timeout(EXIT_TIMEOUT, self.child.wait())
                .await
                .is_err()
            {
                // An error means it is already gone.
                let _ = self.child.kill().await;
            }
        }
        self.forward.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_the_last_errors_of_the_start() {
        let log = StartLog::new();
        for line in ["INFO: hi", "ERROR: a", "java.lang.IllegalStateException: b"] {
            log.keep(line);
        }
        assert_eq!(log.take(), "ERROR: a / java.lang.IllegalStateException: b");
        log.keep("ERROR: later");
        assert_eq!(log.take(), "");
    }
}
