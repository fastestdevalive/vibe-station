use fs2::FileExt;
use reqwest::{
    blocking::{Client, Response as HttpResponse},
    header::{CONTENT_RANGE, RANGE},
    StatusCode,
};
use std::{
    fs::{self, OpenOptions},
    io,
    path::{Path, PathBuf},
    time::Duration,
};
use vst_voice::{
    loader::{self, Response, Transport},
    model::Manifest,
    onnx::{Moonshine, OnnxConfig, OnnxEngine},
};

struct Https(Client);

impl Transport for Https {
    type Body = HttpResponse;

    fn get(&self, url: &str, offset: u64) -> io::Result<Response<Self::Body>> {
        let mut req = self.0.get(url);
        if offset != 0 {
            req = req.header(RANGE, format!("bytes={offset}-"));
        }
        let body = req.send().map_err(io::Error::other)?;
        let start = match body.status() {
            StatusCode::OK => 0,
            StatusCode::PARTIAL_CONTENT if offset != 0 => body
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|header| header.to_str().ok())
                .and_then(|range| range.strip_prefix("bytes "))
                .and_then(|range| range.split_once('-'))
                .and_then(|(start, _)| start.parse().ok())
                .filter(|&start| start == offset)
                .ok_or_else(|| io::Error::other("invalid model download range"))?,
            status => {
                return Err(io::Error::other(format!(
                    "model download returned {status}"
                )))
            }
        };
        Ok(Response { start, body })
    }
}

pub fn load(manifest_path: &Path, cache: &Path) -> Result<OnnxEngine, Box<dyn std::error::Error>> {
    let manifest = Manifest::parse(&fs::read_to_string(manifest_path)?)?;
    let manifest_id = manifest
        .manifest_id
        .ok_or("model manifest requires manifest_id")?;
    let model_id = manifest
        .model_id
        .ok_or("model manifest requires model_id")?;
    fs::create_dir_all(cache)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(cache.join(".download.lock"))?;
    lock.try_lock_exclusive()
        .map_err(|error| io::Error::other(format!("model cache is busy: {error}")))?;
    let transport = Https(
        Client::builder()
            .https_only(true)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(600))
            .build()?,
    );
    let path = |name| -> io::Result<PathBuf> {
        let file = manifest
            .files
            .iter()
            .find(|file| file.name == name)
            .ok_or_else(|| io::Error::other(format!("missing model file {name}")))?;
        loader::load(cache, file, &transport)
    };
    let moonshine = match manifest.moonshine_version {
        Some(1) => Moonshine::V1 {
            preprocessor: path("preprocessor.onnx")?,
            encoder: path("encoder.onnx")?,
            cached_decoder: path("cached_decoder.onnx")?,
            uncached_decoder: path("uncached_decoder.onnx")?,
        },
        Some(2) => Moonshine::V2 {
            encoder: path("encoder.onnx")?,
            merged_decoder: path("decoder.onnx")?,
        },
        _ => return Err("unsupported or missing moonshine_version".into()),
    };
    let config = OnnxConfig {
        moonshine,
        tokens: path("tokens.txt")?,
        vad: path("vad.onnx")?,
        model_id,
        manifest_id,
    };
    drop(lock);
    Ok(OnnxEngine::new(config)?)
}
