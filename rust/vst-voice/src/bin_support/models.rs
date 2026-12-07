use fs2::FileExt;
use reqwest::{
    blocking::{Client, Response as HttpResponse},
    header::{CONTENT_RANGE, RANGE},
    StatusCode,
};
use std::{
    fs::{self, File, OpenOptions},
    io,
    path::{Path, PathBuf},
    time::Duration,
};
use vst_voice::{
    loader::{self, Response, Transport},
    model::{AsrType, Manifest},
    onnx::{AsrModel, OnnxConfig, OnnxEngine},
    tts::{PiperConfig, PiperEngine},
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

struct CachedPack<'a> {
    manifest: Manifest,
    cache: &'a Path,
    transport: Https,
    _lock: File,
}

impl<'a> CachedPack<'a> {
    fn open(manifest_path: &Path, cache: &'a Path) -> Result<Self, Box<dyn std::error::Error>> {
        let manifest = Manifest::parse(&fs::read_to_string(manifest_path)?)?;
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
        Ok(Self {
            manifest,
            cache,
            transport,
            _lock: lock,
        })
    }

    fn file(&self, name: &str) -> io::Result<PathBuf> {
        let file = self
            .manifest
            .files
            .iter()
            .find(|file| file.name == name)
            .ok_or_else(|| io::Error::other(format!("missing model file {name}")))?;
        loader::load(self.cache, file, &self.transport)
    }
}

fn validate_asr_manifest(manifest: &Manifest) -> Result<AsrType, Box<dyn std::error::Error>> {
    let kind = match (manifest.asr_type, manifest.moonshine_version) {
        (Some(AsrType::ParakeetTdt), None) => AsrType::ParakeetTdt,
        (None | Some(AsrType::Moonshine), Some(1 | 2)) => AsrType::Moonshine,
        _ => return Err("unsupported ASR type or moonshine_version".into()),
    };
    let roles: &[&str] = match (kind, manifest.moonshine_version) {
        (AsrType::ParakeetTdt, _) => &[
            "encoder.onnx",
            "decoder.onnx",
            "joiner.onnx",
            "tokens.txt",
            "vad.onnx",
        ],
        (AsrType::Moonshine, Some(1)) => &[
            "preprocessor.onnx",
            "encoder.onnx",
            "cached_decoder.onnx",
            "uncached_decoder.onnx",
            "tokens.txt",
            "vad.onnx",
        ],
        (AsrType::Moonshine, _) => &["encoder.onnx", "decoder.onnx", "tokens.txt", "vad.onnx"],
    };
    for role in roles {
        if !manifest.files.iter().any(|file| file.name == *role) {
            return Err(format!("missing model file {role}").into());
        }
    }
    Ok(kind)
}

pub fn load(manifest_path: &Path, cache: &Path) -> Result<OnnxEngine, Box<dyn std::error::Error>> {
    let pack = CachedPack::open(manifest_path, cache)?;
    let manifest_id = pack
        .manifest
        .manifest_id
        .clone()
        .ok_or("model manifest requires manifest_id")?;
    let model_id = pack
        .manifest
        .model_id
        .clone()
        .ok_or("model manifest requires model_id")?;
    let kind = validate_asr_manifest(&pack.manifest)?;
    let model = match (kind, pack.manifest.moonshine_version) {
        (AsrType::ParakeetTdt, _) => AsrModel::Parakeet {
            encoder: pack.file("encoder.onnx")?,
            decoder: pack.file("decoder.onnx")?,
            joiner: pack.file("joiner.onnx")?,
        },
        (AsrType::Moonshine, Some(1)) => AsrModel::MoonshineV1 {
            preprocessor: pack.file("preprocessor.onnx")?,
            encoder: pack.file("encoder.onnx")?,
            cached_decoder: pack.file("cached_decoder.onnx")?,
            uncached_decoder: pack.file("uncached_decoder.onnx")?,
        },
        (AsrType::Moonshine, Some(2)) => AsrModel::MoonshineV2 {
            encoder: pack.file("encoder.onnx")?,
            merged_decoder: pack.file("decoder.onnx")?,
        },
        _ => return Err("unsupported ASR type or moonshine_version".into()),
    };
    let config = OnnxConfig {
        model,
        tokens: pack.file("tokens.txt")?,
        vad: pack.file("vad.onnx")?,
        model_id,
        manifest_id,
    };
    drop(pack);
    Ok(OnnxEngine::new(config)?)
}

pub fn load_piper(
    manifest_path: &Path,
    cache: &Path,
) -> Result<PiperEngine, Box<dyn std::error::Error>> {
    let pack = CachedPack::open(manifest_path, cache)?;
    let config = PiperConfig {
        model: pack.file("model.onnx")?,
        tokens: pack.file("tokens.txt")?,
        lexicon: pack.file("lexicon-en-us.txt")?,
    };
    drop(pack);
    Ok(PiperEngine::new(&config)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asr_manifest_roles_are_checked_before_loading() {
        let manifest = Manifest::parse(include_str!("../../data/models-parakeet.toml")).unwrap();
        assert_eq!(
            validate_asr_manifest(&manifest).unwrap(),
            AsrType::ParakeetTdt
        );
        let mut missing = manifest;
        missing.files.retain(|file| file.name != "joiner.onnx");
        assert!(validate_asr_manifest(&missing)
            .unwrap_err()
            .to_string()
            .contains("joiner.onnx"));
        let moonshine = Manifest::parse(include_str!("../../data/models.toml")).unwrap();
        assert_eq!(
            validate_asr_manifest(&moonshine).unwrap(),
            AsrType::Moonshine
        );
    }
}
