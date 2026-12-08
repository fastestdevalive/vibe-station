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
    onnx::{AsrModel, HotwordsConfig, OnnxConfig, OnnxEngine},
    tts::{PiperConfig, PiperEngine},
};

struct Https(Option<Client>);

impl Transport for Https {
    type Body = HttpResponse;

    fn get(&self, url: &str, offset: u64) -> io::Result<Response<Self::Body>> {
        let client = self.0.as_ref().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "verified model is not cached; network disabled",
            )
        })?;
        let mut req = client.get(url);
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
    // Held for its file-lock side effect; never read directly.
    #[allow(dead_code)]
    lock: File,
}

impl<'a> CachedPack<'a> {
    fn open(
        manifest_path: &Path,
        cache: &'a Path,
        network: bool,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let manifest = Manifest::parse(&fs::read_to_string(manifest_path)?)?;
        fs::create_dir_all(cache)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(cache.join(".download.lock"))?;
        lock.try_lock_exclusive()
            .map_err(|error| io::Error::other(format!("model cache is busy: {error}")))?;
        let transport = Https(if network {
            Some(
                Client::builder()
                    .https_only(true)
                    .connect_timeout(Duration::from_secs(10))
                    .timeout(Duration::from_secs(600))
                    .build()?,
            )
        } else {
            None
        });
        Ok(Self {
            manifest,
            cache,
            transport,
            lock,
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

/// Required file roles per pack — the single match table.
const ASR_PARAKEET_ROLES: &[&str] = &[
    "encoder.onnx",
    "decoder.onnx",
    "joiner.onnx",
    "tokens.txt",
    "vad.onnx",
];
const ASR_MOONSHINE_V1_ROLES: &[&str] = &[
    "preprocessor.onnx",
    "encoder.onnx",
    "cached_decoder.onnx",
    "uncached_decoder.onnx",
    "tokens.txt",
    "vad.onnx",
];
const ASR_MOONSHINE_V2_ROLES: &[&str] = &["encoder.onnx", "decoder.onnx", "tokens.txt", "vad.onnx"];
const PIPER_ROLES: &[&str] = &["model.onnx", "tokens.txt", "lexicon-en-us.txt"];

fn asr_pack(
    manifest: &Manifest,
) -> Result<(AsrType, &'static [&'static str]), Box<dyn std::error::Error>> {
    let (kind, roles) = match (manifest.asr_type, manifest.moonshine_version) {
        (Some(AsrType::ParakeetTdt), None) => (AsrType::ParakeetTdt, ASR_PARAKEET_ROLES),
        (None | Some(AsrType::Moonshine), Some(1)) => (AsrType::Moonshine, ASR_MOONSHINE_V1_ROLES),
        (None | Some(AsrType::Moonshine), Some(2)) => (AsrType::Moonshine, ASR_MOONSHINE_V2_ROLES),
        _ => return Err("unsupported ASR type or moonshine_version".into()),
    };
    for role in roles {
        if !manifest.files.iter().any(|file| file.name == *role) {
            return Err(format!("missing model file {role}").into());
        }
    }
    Ok((kind, roles))
}

pub fn load(manifest_path: &Path, cache: &Path) -> Result<OnnxEngine, Box<dyn std::error::Error>> {
    load_inner(manifest_path, cache, true)
}

/// Load a verified cached ASR pack without making network requests.
pub fn load_cached(
    manifest_path: &Path,
    cache: &Path,
) -> Result<OnnxEngine, Box<dyn std::error::Error>> {
    load_inner(manifest_path, cache, false)
}

/// One pack load: lock + role-check + verified file paths for every role.
struct LoadedPack {
    manifest: Manifest,
    files: std::collections::HashMap<String, PathBuf>,
    // Held for its file-lock side effect; never read directly.
    #[allow(dead_code)]
    lock: File,
}

impl LoadedPack {
    fn open(pack: CachedPack<'_>, roles: &[&str]) -> Result<Self, Box<dyn std::error::Error>> {
        for role in roles {
            if !pack.manifest.files.iter().any(|file| file.name == *role) {
                return Err(format!("missing model file {role}").into());
            }
        }
        let mut files = std::collections::HashMap::new();
        for role in roles {
            files.insert((*role).to_string(), pack.file(role)?);
        }
        Ok(Self {
            manifest: pack.manifest,
            files,
            lock: pack.lock,
        })
    }

    fn file(&self, name: &str) -> PathBuf {
        files_lookup(&self.files, name)
    }
}

fn files_lookup(files: &std::collections::HashMap<String, PathBuf>, name: &str) -> PathBuf {
    files
        .get(name)
        .cloned()
        .expect("role was checked during pack load")
}

fn load_inner(
    manifest_path: &Path,
    cache: &Path,
    network: bool,
) -> Result<OnnxEngine, Box<dyn std::error::Error>> {
    let raw = CachedPack::open(manifest_path, cache, network)?;
    let (kind, roles) = asr_pack(&raw.manifest)?;
    let pack = LoadedPack::open(raw, roles)?;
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
    let model = match (kind, pack.manifest.moonshine_version) {
        (AsrType::ParakeetTdt, _) => AsrModel::Parakeet {
            encoder: pack.file("encoder.onnx"),
            decoder: pack.file("decoder.onnx"),
            joiner: pack.file("joiner.onnx"),
        },
        (AsrType::Moonshine, Some(1)) => AsrModel::MoonshineV1 {
            preprocessor: pack.file("preprocessor.onnx"),
            encoder: pack.file("encoder.onnx"),
            cached_decoder: pack.file("cached_decoder.onnx"),
            uncached_decoder: pack.file("uncached_decoder.onnx"),
        },
        (AsrType::Moonshine, Some(2)) => AsrModel::MoonshineV2 {
            encoder: pack.file("encoder.onnx"),
            merged_decoder: pack.file("decoder.onnx"),
        },
        _ => return Err("unsupported ASR type or moonshine_version".into()),
    };
    let hotwords = pack.manifest.hotwords_score.map(|score| HotwordsConfig {
        bpe_vocab: None,
        score,
    });
    // Absent field = greedy, unchanged. Non-Parakeet + opt-in is rejected by
    // OnnxEngine::new.
    let config = OnnxConfig {
        model,
        tokens: pack.file("tokens.txt"),
        vad: pack.file("vad.onnx"),
        model_id,
        manifest_id,
        hotwords,
    };
    Ok(OnnxEngine::new(config)?)
}

pub fn load_piper(
    manifest_path: &Path,
    cache: &Path,
) -> Result<PiperEngine, Box<dyn std::error::Error>> {
    let raw = CachedPack::open(manifest_path, cache, true)?;
    let pack = LoadedPack::open(raw, PIPER_ROLES)?;
    let config = PiperConfig {
        model: pack.file("model.onnx"),
        tokens: pack.file("tokens.txt"),
        lexicon: pack.file("lexicon-en-us.txt"),
    };
    Ok(PiperEngine::new(&config)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_only_verifies_and_never_downloads() {
        let manifest = Manifest::parse(include_str!("../../data/fixture.toml")).unwrap();
        let file = &manifest.files[0];
        let temp = tempfile::tempdir().unwrap();
        let transport = Https(None);
        assert_eq!(
            loader::load(temp.path(), file, &transport)
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotFound
        );
        let path = temp.path().join(format!("{}-{}", file.sha256, file.name));
        fs::write(&path, b"abc").unwrap();
        assert_eq!(loader::load(temp.path(), file, &transport).unwrap(), path);
        fs::write(&path, b"bad").unwrap();
        assert_eq!(
            loader::load(temp.path(), file, &transport)
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotFound
        );
    }

    #[test]
    fn asr_manifest_roles_are_checked_before_loading() {
        let manifest = Manifest::parse(include_str!("../../data/models-parakeet.toml")).unwrap();
        assert_eq!(
            asr_pack(&manifest).map(|(kind, _)| kind).unwrap(),
            AsrType::ParakeetTdt
        );
        let mut missing = manifest;
        missing.files.retain(|file| file.name != "joiner.onnx");
        assert!(asr_pack(&missing)
            .map(|(kind, _)| kind)
            .unwrap_err()
            .to_string()
            .contains("joiner.onnx"));
        let moonshine = Manifest::parse(include_str!("../../data/models.toml")).unwrap();
        assert_eq!(
            asr_pack(&moonshine).map(|(kind, _)| kind).unwrap(),
            AsrType::Moonshine
        );
    }
}
