//! Opt-in Piper synthesis. Asset paths must be verified by the caller's model loader.
use crate::MAX_SPEAK_BYTES;
use sherpa_onnx::{GenerationConfig, OfflineTts, OfflineTtsConfig};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

const MAX_SAMPLES: usize = 16_000 * 120;

pub struct PiperConfig {
    pub model: PathBuf,
    pub tokens: PathBuf,
    pub lexicon: PathBuf,
}

pub struct PiperEngine {
    inner: Mutex<OfflineTts>,
}

fn file_path(path: &Path) -> Result<String, String> {
    if !path.is_file() {
        return Err("TTS asset missing".into());
    }
    let value = path.to_str().ok_or("TTS asset path is not UTF-8")?;
    if value.contains('\0') {
        return Err("invalid TTS asset path".into());
    }
    Ok(value.to_owned())
}

impl PiperEngine {
    /// Initialise on a blocking thread after verifying all asset hashes and lengths.
    ///
    /// # Errors
    /// Returns an error when model files are missing or initialization fails.
    pub fn new(config: &PiperConfig) -> Result<Self, String> {
        let mut cfg = OfflineTtsConfig::default();
        cfg.model.vits.model = Some(file_path(&config.model)?);
        cfg.model.vits.tokens = Some(file_path(&config.tokens)?);
        cfg.model.vits.lexicon = Some(file_path(&config.lexicon)?);
        cfg.model.num_threads = 2;
        cfg.model.provider = Some("cpu".into());
        cfg.max_num_sentences = 1;
        let inner = OfflineTts::create(&cfg).ok_or("failed to initialise Piper")?;
        Ok(Self {
            inner: Mutex::new(inner),
        })
    }

    /// Generate mono PCM16 WAV. Run on a blocking thread.
    ///
    /// # Errors
    /// Returns an error for invalid text, model failure, or invalid output audio.
    pub fn generate(&self, text: &str) -> Result<Vec<u8>, String> {
        if text.trim().is_empty() || text.len() > MAX_SPEAK_BYTES || text.contains('\0') {
            return Err("invalid TTS text".into());
        }
        let engine = self.inner.lock().map_err(|_| "TTS engine lock poisoned")?;
        let audio = engine
            .generate_with_config(
                text,
                &GenerationConfig::default(),
                None::<fn(&[f32], f32) -> bool>,
            )
            .ok_or("Piper generation failed")?;
        encode_wav(audio.samples(), audio.sample_rate())
    }
}

fn encode_wav(samples: &[f32], sample_rate: i32) -> Result<Vec<u8>, String> {
    if samples.is_empty()
        || samples.len() > MAX_SAMPLES
        || !(8_000..=192_000).contains(&sample_rate)
        || samples.iter().any(|s| !s.is_finite())
    {
        return Err("invalid or oversized TTS audio".into());
    }
    let size = u32::try_from(samples.len() * 2).map_err(|_| "audio too large")?;
    let rate = u32::try_from(sample_rate).map_err(|_| "invalid sample rate")?;
    let mut wav = Vec::with_capacity(44 + size as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + size).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&rate.to_le_bytes());
    wav.extend_from_slice(&(rate * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&size.to_le_bytes());
    for &sample in samples {
        #[allow(clippy::cast_possible_truncation)]
        let pcm = (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        wav.extend_from_slice(&pcm.to_le_bytes());
    }
    Ok(wav)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wav_header_and_bounds() {
        let wav = encode_wav(&[0.0, 1.0, -1.0], 16000).unwrap();
        assert_eq!(&wav[..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(wav[4..8].try_into().unwrap()), 42);
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(&wav[44..], &[0, 0, 255, 127, 1, 128]);
        assert!(encode_wav(&[f32::NAN], 16000).is_err());
        assert!(encode_wav(&[], 16000).is_err());
        assert!(encode_wav(&[0.0], 0).is_err());
    }
    #[test]
    #[ignore = "requires locally verified Piper development model files"]
    fn real_piper_when_assets_provided() {
        let dir = std::env::var("VST_PIPER_TEST_DIR").expect("set VST_PIPER_TEST_DIR");
        let dir = PathBuf::from(dir);
        let engine = PiperEngine::new(&PiperConfig {
            model: dir.join("model.onnx"),
            tokens: dir.join("tokens.txt"),
            lexicon: dir.join("lexicon-en-us.txt"),
        })
        .unwrap();
        let wav = engine.generate("Hello world.").unwrap();
        assert!(wav.len() > 44);
    }
}
