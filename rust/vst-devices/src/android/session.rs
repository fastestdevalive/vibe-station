//! One open Android emulator: a long-lived control server for input, and a new
//! server per video stream. Ported from zoes-device `android/session.go` (MIT).

use super::adb::is_emulator;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::OwnedWriteHalf;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{DeviceAppearance, DeviceButton, DeviceUiResponse, TouchPhase};

use super::keymap::keycode;
use super::protocol::{self, Header};
use super::server::{self, Server};
use super::source::Sources;
use super::{helper, tree, verify, Adb};
use crate::backend::{Modifiers, Screen, Session, VideoPacket, VideoSource};
use crate::error::{DeviceError, Result};
use crate::helpers::Helpers;
use crate::{shell, tools};

const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
/// A helper just turned on takes a moment to connect.
const UI_TRIES: u32 = 6;
const UI_PAUSE: Duration = Duration::from_millis(500);
/// Wheel notches for a delta of one whole picture.
const TICKS_PER_PICTURE: f32 = 12.0;
const VIDEO_ARGS: &[&str] = &[
    "video=true",
    "control=false",
    "video_codec=h264",
    "video_bit_rate=8000000",
    "max_fps=60",
    "video_codec_options=i-frame-interval:float=2",
];

struct Control {
    server: Server,
    writer: OwnedWriteHalf,
    /// Drains what the device sends; finished once the connection is lost.
    reader: JoinHandle<()>,
}

pub(super) struct AndroidSession {
    adb: Adb,
    serial: String,
    /// The device id this session was opened for.
    id: String,
    remote: String,
    helpers: Arc<Helpers>,
    sources: Arc<Sources>,
    control: tokio::sync::Mutex<Option<Control>>,
    /// The natural screen and the turned pixel size; kept fresh by rotation and video.
    screen: Arc<Mutex<(Screen, (u32, u32))>>,
    streams: CancellationToken,
    /// One element read at a time: setting up the helper must not run twice.
    /// `true` once it has answered in this session.
    helper_ready: tokio::sync::Mutex<bool>,
}

fn get<T: Copy>(m: &Mutex<T>) -> T {
    *m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn set(m: &Mutex<(Screen, (u32, u32))>) -> MutexGuard<'_, (Screen, (u32, u32))> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The encoder's size turned after a rotation: follow it so touches still land.
fn follow(screen: &Mutex<(Screen, (u32, u32))>, (w, h): (u32, u32)) {
    let mut current = set(screen);
    let (_, pixels) = &mut *current;
    if (w > h) != (pixels.0 > pixels.1) {
        std::mem::swap(&mut pixels.0, &mut pixels.1);
    }
}

impl AndroidSession {
    pub async fn open(
        adb: Adb,
        serial: String,
        id: String,
        helpers: Arc<Helpers>,
        sources: Arc<Sources>,
    ) -> Result<Self> {
        let screen = adb.screen_pixels(&serial).await?;
        let remote = format!(
            "/data/local/tmp/vst-scrcpy-{}.jar",
            uuid::Uuid::new_v4().simple()
        );
        server::push(&adb, &serial, &remote).await?;
        let session = Self {
            adb,
            serial,
            id,
            remote,
            helpers,
            sources,
            control: tokio::sync::Mutex::new(None),
            screen: Arc::new(Mutex::new(screen)),
            streams: CancellationToken::new(),
            helper_ready: tokio::sync::Mutex::new(false),
        };
        match session.start_control().await {
            Ok(control) => *session.control.lock().await = Some(control),
            Err(e) => {
                session.remove_jar().await;
                return Err(e);
            }
        }
        Ok(session)
    }

    /// Our own jar; a failure means the device is gone.
    async fn remove_jar(&self) {
        let _ = self
            .adb
            .shell(&self.serial, &format!("rm -f {}", self.remote))
            .await;
    }

    /// The address may lead to another device by now: ask before touching it
    /// or reading its screen.
    async fn check_identity(&self) -> Result<()> {
        verify(&self.adb, &self.serial, &self.id).await
    }

    async fn start_control(&self) -> Result<Control> {
        self.check_identity().await?;
        let args = ["video=false", "control=true", "clipboard_autosync=false"].map(String::from);
        let (server, socket) = Server::start(
            &self.adb,
            &self.serial,
            &self.remote,
            &args,
            false,
            Arc::clone(&self.helpers),
        )
        .await?;
        let (mut read, writer) = socket.into_split();
        let reader = tokio::spawn(async move {
            // Device messages we don't use must not back up.
            let _ = tokio::io::copy(&mut read, &mut tokio::io::sink()).await;
        });
        Ok(Control {
            server,
            writer,
            reader,
        })
    }

    /// Writes one control message, restarting the server once if it is gone
    /// (an adb restart ends it while the device runs on).
    async fn send(&self, message: &[u8]) -> Result<()> {
        let mut control = self.control.lock().await;
        if self.streams.is_cancelled() {
            return Err(DeviceError::NotLive);
        }
        if control.as_ref().map_or(true, |c| c.reader.is_finished()) {
            if let Some(old) = control.take() {
                drop(old.writer);
                old.server.stop().await;
            }
            *control = Some(self.start_control().await?);
        }
        let Some(live) = control.as_mut() else {
            return Err(DeviceError::NotLive);
        };
        tokio::time::timeout(WRITE_TIMEOUT, live.writer.write_all(message))
            .await
            .map_err(|_| DeviceError::Failed("the device is not taking input".into()))?
            .map_err(|e| DeviceError::Failed(format!("input failed: {e}")))
    }

    fn pixels(&self) -> (u32, u32) {
        get(&self.screen).1
    }

    /// Setting up costs several adb calls: done once, and again only after the
    /// helper stops answering.
    async fn helper_tree(&self, pixels: (u32, u32), ready: &mut bool) -> Result<DeviceUiResponse> {
        if *ready {
            if let Some(tree) = self.ask_helper(pixels, 1).await {
                return Ok(tree);
            }
            *ready = false;
        }
        helper::set_up(&self.adb, &self.serial).await?;
        let mut tree = self.ask_helper(pixels, UI_TRIES).await;
        if tree.is_none() {
            helper::restart(&self.adb, &self.serial).await?;
            tree = self.ask_helper(pixels, UI_TRIES).await;
        }
        *ready = tree.is_some();
        tree.ok_or(DeviceError::ElementsUnavailable)
    }

    async fn ask_helper(&self, pixels: (u32, u32), tries: u32) -> Option<DeviceUiResponse> {
        for _ in 0..tries {
            // Just turned on, the connection may still be refused.
            let answer = helper::read(&self.adb, &self.serial)
                .await
                .unwrap_or_default();
            if let Some(elements) = tree::parse_helper(&answer, pixels) {
                return Some(DeviceUiResponse {
                    elements,
                    source: "accessibility".into(),
                    source_outdated: false,
                });
            }
            tokio::time::sleep(UI_PAUSE).await;
        }
        None
    }

    /// The fallback. It fails on screens that never stop moving.
    async fn uiautomator_tree(&self, pixels: (u32, u32)) -> Result<DeviceUiResponse> {
        let args = ["exec-out", "uiautomator", "dump", "/dev/stdout"];
        let out = self.adb.on(&self.serial, &args, tools::QUICK).await?;
        let elements = tree::parse_uiautomator(&String::from_utf8_lossy(&out), pixels)
            .ok_or(DeviceError::ElementsUnavailable)?;
        Ok(DeviceUiResponse {
            elements,
            source: "uiautomator".into(),
            source_outdated: false,
        })
    }
}

#[async_trait]
impl Session for AndroidSession {
    async fn screen(&self) -> Result<Screen> {
        let fresh = self.adb.screen_pixels(&self.serial).await?;
        *set(&self.screen) = fresh;
        Ok(fresh.0)
    }

    async fn touch(&self, phase: TouchPhase, x: f32, y: f32) -> Result<()> {
        self.send(&protocol::touch(phase, x, y, self.pixels()))
            .await
    }

    async fn scroll(&self, x: f32, y: f32, dx: f32, dy: f32) -> Result<()> {
        let (tx, ty) = (-dx * TICKS_PER_PICTURE, -dy * TICKS_PER_PICTURE);
        self.send(&protocol::scroll(x, y, self.pixels(), tx, ty))
            .await
    }

    async fn key(&self, code: &str, modifiers: Modifiers) -> Result<()> {
        match keycode(code) {
            Some(code) => {
                self.send(&protocol::key(code, protocol::meta_state(modifiers)))
                    .await
            }
            None => Ok(()),
        }
    }

    async fn type_text(&self, text: &str) -> Result<()> {
        // The key map can't produce most non-ASCII characters.
        if !text.is_ascii() {
            return self.send(&protocol::paste(text)).await;
        }
        for chunk in text.as_bytes().chunks(protocol::TEXT_CHUNK) {
            // ASCII, so every chunk is valid UTF-8.
            self.send(&protocol::text(&String::from_utf8_lossy(chunk)))
                .await?;
        }
        Ok(())
    }

    async fn press(&self, button: DeviceButton) -> Result<()> {
        self.send(&protocol::key(protocol::button_keycode(button), 0))
            .await
    }

    async fn rotate(&self) -> Result<()> {
        let before = self.screen().await?;
        // Android's `user_rotation` counts quarter turns; flip between upright and landscape.
        let next = u8::from(before.rotation % 180 == 0);
        self.check_identity().await?;
        self.adb
            .shell(
                &self.serial,
                &format!("settings put system accelerometer_rotation 0; settings put system user_rotation {next}"),
            )
            .await?;
        // The display turns a moment later, and an app holding its orientation never does.
        for _ in 0..20 {
            if self.screen().await?.rotation != before.rotation {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Ok(())
    }

    async fn appearance(&self, mode: DeviceAppearance) -> Result<()> {
        let night = match mode {
            DeviceAppearance::Dark => "yes",
            DeviceAppearance::Light => "no",
        };
        self.check_identity().await?;
        self.adb
            .shell(&self.serial, &format!("cmd uimode night {night}"))
            .await
            .map(|_| ())
    }

    async fn open_link(&self, url: &str) -> Result<()> {
        shell::check_url(url)?;
        self.check_identity().await?;
        let script = format!(
            "am start -a android.intent.action.VIEW -d {}",
            shell::quote(url)
        );
        self.adb.shell(&self.serial, &script).await.map(|_| ())
    }

    async fn video(&self, max_long: Option<u32>) -> Result<VideoSource> {
        self.check_identity().await?;
        let mut args: Vec<String> = VIDEO_ARGS.iter().map(ToString::to_string).collect();
        let (w, h) = self.pixels();
        if let Some(long) = max_long.filter(|l| *l < w.max(h)) {
            args.push(format!("max_size={}", long.next_multiple_of(8)));
        }
        let (server, mut socket) = Server::start(
            &self.adb,
            &self.serial,
            &self.remote,
            &args,
            true,
            Arc::clone(&self.helpers),
        )
        .await?;
        let (tx, packets) = mpsc::channel(16);
        let cancel = self.streams.child_token();
        let (stop, screen) = (cancel.clone(), Arc::clone(&self.screen));
        let task = tokio::spawn(async move {
            let mut size = (0, 0);
            loop {
                let packet = tokio::select! {
                    () = stop.cancelled() => break,
                    p = read_packet(&mut socket) => p,
                };
                match packet {
                    Some(Packet::Size(w, h)) => {
                        size = (w, h);
                        follow(&screen, size);
                    }
                    Some(Packet::Media(data)) => {
                        if tx.send(VideoPacket { data, size }).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            drop(socket);
            server.stop().await;
        });
        Ok(VideoSource {
            packets,
            cancel,
            task,
        })
    }

    async fn screenshot(&self) -> Result<Vec<u8>> {
        self.check_identity().await?;
        self.adb
            .on(&self.serial, &["exec-out", "screencap", "-p"], tools::QUICK)
            .await
    }

    async fn ui(&self) -> Result<DeviceUiResponse> {
        let mut ready = self.helper_ready.lock().await;
        self.check_identity().await?;
        // Bounds are in the pixels of the picture as it is turned now.
        self.screen().await?;
        let pixels = self.pixels();
        // Our helper is signed with a public key: emulators only, never a phone.
        if !is_emulator(&self.serial) {
            return self.uiautomator_tree(pixels).await;
        }
        match self.helper_tree(pixels, &mut ready).await {
            Ok(tree) => Ok(tree),
            Err(e) => {
                tracing::debug!("[devices] no tree from the helper: {e}");
                self.uiautomator_tree(pixels)
                    .await
                    .map_err(|_| DeviceError::ElementsUnavailable)
            }
        }
    }

    async fn source_lines(&self, tree: &mut DeviceUiResponse) {
        let pixels = self.pixels();
        self.sources
            .enrich(&self.adb, &self.serial, pixels, tree)
            .await;
    }

    async fn close(&self) {
        // Ends every video task; each stops its own server.
        self.streams.cancel();
        if let Some(control) = self.control.lock().await.take() {
            drop(control.writer);
            control.reader.abort();
            control.server.stop().await;
        }
        // Also when a failed restart left no control server.
        self.remove_jar().await;
    }
}

enum Packet {
    Size(u32, u32),
    Media(Bytes),
}

/// The next video packet, or `None` once the stream ends or is unreadable.
async fn read_packet(socket: &mut (impl AsyncReadExt + Unpin)) -> Option<Packet> {
    let mut header = [0; protocol::HEADER_LEN];
    socket.read_exact(&mut header).await.ok()?;
    match protocol::parse_header(header)? {
        Header::Session { width, height } => Some(Packet::Size(width, height)),
        Header::Media { len } => {
            let mut data = vec![0; len];
            socket.read_exact(&mut data).await.ok()?;
            Some(Packet::Media(data.into()))
        }
    }
}
