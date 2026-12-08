use std::{io, net::SocketAddr, sync::Arc};
use vst_voice::{EngineFuture, Health, Transcript, VoiceEngine};

#[cfg(feature = "onnx")]
#[path = "bin_support/models.rs"]
mod models;

struct Unconfigured;

impl VoiceEngine for Unconfigured {
    fn health(&self) -> Health {
        Health {
            ok: true,
            models_loaded: false,
            manifest_id: String::new(),
        }
    }

    fn transcribe(&self, _: Vec<u8>) -> EngineFuture<'_, Transcript> {
        Box::pin(async { Err("voice engine is not configured".into()) })
    }

    fn speak(&self, _: String) -> EngineFuture<'_, Vec<u8>> {
        Box::pin(async { Err("voice engine is not configured".into()) })
    }
}

#[cfg(feature = "onnx")]
struct DesktopRetry {
    primary: vst_voice::onnx::OnnxEngine,
    manifest: std::path::PathBuf,
    cache: std::path::PathBuf,
    desktop: Arc<std::sync::Mutex<Option<Arc<vst_voice::onnx::OnnxEngine>>>>,
}

#[cfg(feature = "onnx")]
impl VoiceEngine for DesktopRetry {
    fn health(&self) -> Health {
        self.primary.health()
    }

    fn transcribe(&self, pcm16: Vec<u8>) -> EngineFuture<'_, Transcript> {
        self.primary.transcribe(pcm16)
    }

    fn speak(&self, text: String) -> EngineFuture<'_, Vec<u8>> {
        self.primary.speak(text)
    }

    fn retry_available(&self) -> bool {
        true
    }

    fn retranscribe(&self, pcm16: Vec<u8>) -> EngineFuture<'_, Transcript> {
        Box::pin(async move {
            let engine = Arc::clone(&self.desktop);
            let manifest = self.manifest.clone();
            let cache = self.cache.clone();
            let desktop = tokio::task::spawn_blocking(move || {
                let mut desktop = engine
                    .try_lock()
                    .map_err(|_| "desktop voice model is loading")?;
                if let Some(engine) = desktop.as_ref() {
                    return Ok(Arc::clone(engine));
                }
                let loaded = Arc::new(
                    models::load_cached(&manifest, &cache).map_err(|err| err.to_string())?,
                );
                *desktop = Some(Arc::clone(&loaded));
                Ok::<_, String>(loaded)
            })
            .await
            .map_err(|err| err.to_string())??;
            desktop.transcribe(pcm16).await
        })
    }
}

fn configured_engine() -> Result<Arc<dyn VoiceEngine>, Box<dyn std::error::Error>> {
    let Some(manifest) = std::env::var_os("VST_VOICE_MANIFEST") else {
        return Ok(Arc::new(Unconfigured));
    };
    #[cfg(feature = "onnx")]
    {
        let cache = std::env::var_os("VST_VOICE_CACHE")
            .ok_or("VST_VOICE_CACHE must point to a dedicated model cache directory")?;
        let cache = std::path::Path::new(&cache);
        let mut engine = models::load(std::path::Path::new(&manifest), cache)?;
        if let Some(piper) = std::env::var_os("VST_VOICE_PIPER_MANIFEST") {
            engine = engine.with_piper(models::load_piper(std::path::Path::new(&piper), cache)?);
        }
        if let Some(desktop) = std::env::var_os("VST_VOICE_DESKTOP_MANIFEST") {
            let desktop = std::path::PathBuf::from(desktop);
            if desktop != std::path::Path::new(&manifest) {
                return Ok(Arc::new(DesktopRetry {
                    primary: engine,
                    manifest: desktop,
                    cache: cache.to_owned(),
                    desktop: Arc::default(),
                }));
            }
        }
        Ok(Arc::new(engine))
    }
    #[cfg(not(feature = "onnx"))]
    {
        drop(manifest);
        Err("VST_VOICE_MANIFEST requires a build with --features onnx".into())
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let bind_addr: Option<SocketAddr> = match (args.next().as_deref(), args.next(), args.next()) {
        (Some("--health"), None, None) => None,
        (Some("--listen"), Some(addr), None) => Some(addr.parse()?),
        (None, None, None) => Some(SocketAddr::from(([127, 0, 0, 1], 0))),
        _ => return Err(io::Error::other("usage: vst-voice [--health | --listen ADDRESS]").into()),
    };
    let engine = configured_engine()?;
    let Some(addr) = bind_addr else {
        println!("{}", serde_json::to_string(&engine.health())?);
        return Ok(());
    };
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let listener = vst_voice::bind(addr).await?;
            eprintln!("Voice sidecar listening on {}", listener.local_addr()?);
            axum::serve(listener, vst_voice::router(engine)).await
        })?;
    Ok(())
}
