//! Local CPU inference using sherpa-onnx's Moonshine and Silero VAD APIs.
//! Paths must refer to artifacts verified by the model pack loader before use.
use crate::{tts::PiperEngine, EngineFuture, Health, Transcript, VoiceEngine, MAX_AUDIO_BYTES};
use sherpa_onnx::{
    OfflineRecognizer, OfflineRecognizerConfig, VadModelConfig, VoiceActivityDetector,
};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};

pub enum AsrModel {
    Parakeet {
        encoder: PathBuf,
        decoder: PathBuf,
        joiner: PathBuf,
    },
    MoonshineV1 {
        preprocessor: PathBuf,
        encoder: PathBuf,
        cached_decoder: PathBuf,
        uncached_decoder: PathBuf,
    },
    MoonshineV2 {
        encoder: PathBuf,
        merged_decoder: PathBuf,
    },
}

pub struct OnnxConfig {
    pub model: AsrModel,
    pub tokens: PathBuf,
    pub vad: PathBuf,
    pub model_id: String,
    pub manifest_id: String,
}
struct Models {
    recognizer: OfflineRecognizer,
    vad: VoiceActivityDetector,
}
pub struct OnnxEngine {
    models: Arc<Mutex<Models>>,
    model_id: String,
    manifest_id: String,
    gate: Arc<tokio::sync::Semaphore>,
    piper: Option<Arc<PiperEngine>>,
}
fn path(path: &std::path::Path) -> Result<String, String> {
    if !path.is_file() {
        return Err("model file missing".into());
    }
    let value = path.to_str().ok_or("model path is not UTF-8")?;
    if value.contains('\0') {
        return Err("invalid model path".into());
    }
    Ok(value.to_owned())
}
impl OnnxEngine {
    /// Initialise all models before reporting readiness. Call on a blocking thread.
    ///
    /// # Errors
    /// Returns an error when referenced files are missing or a model cannot be initialized.
    pub fn new(config: OnnxConfig) -> Result<Self, String> {
        let mut asr = OfflineRecognizerConfig::default();
        match &config.model {
            AsrModel::Parakeet {
                encoder,
                decoder,
                joiner,
            } => {
                asr.model_config.model_type = Some("nemo_transducer".into());
                asr.model_config.transducer.encoder = Some(path(encoder)?);
                asr.model_config.transducer.decoder = Some(path(decoder)?);
                asr.model_config.transducer.joiner = Some(path(joiner)?);
            }
            AsrModel::MoonshineV1 {
                preprocessor,
                encoder,
                cached_decoder,
                uncached_decoder,
            } => {
                asr.model_config.moonshine.preprocessor = Some(path(preprocessor)?);
                asr.model_config.moonshine.encoder = Some(path(encoder)?);
                asr.model_config.moonshine.cached_decoder = Some(path(cached_decoder)?);
                asr.model_config.moonshine.uncached_decoder = Some(path(uncached_decoder)?);
            }
            AsrModel::MoonshineV2 {
                encoder,
                merged_decoder,
            } => {
                asr.model_config.moonshine.encoder = Some(path(encoder)?);
                asr.model_config.moonshine.merged_decoder = Some(path(merged_decoder)?);
            }
        }
        asr.model_config.tokens = Some(path(&config.tokens)?);
        asr.model_config.num_threads = 2;
        asr.model_config.provider = Some("cpu".into());
        let mut vad_config = VadModelConfig::default();
        vad_config.silero_vad.model = Some(path(&config.vad)?);
        vad_config.silero_vad.threshold = 0.5;
        vad_config.silero_vad.min_silence_duration = 0.5;
        vad_config.silero_vad.min_speech_duration = 0.25;
        vad_config.silero_vad.max_speech_duration = 60.0;
        vad_config.silero_vad.window_size = 512;
        vad_config.sample_rate = 16000;
        vad_config.num_threads = 1;
        vad_config.provider = Some("cpu".into());
        let recognizer =
            OfflineRecognizer::create(&asr).ok_or("failed to initialise recognizer")?;
        let vad =
            VoiceActivityDetector::create(&vad_config, 70.0).ok_or("failed to initialise VAD")?;
        Ok(Self {
            models: Arc::new(Mutex::new(Models { recognizer, vad })),
            model_id: config.model_id,
            manifest_id: config.manifest_id,
            gate: Arc::new(tokio::sync::Semaphore::new(1)),
            piper: None,
        })
    }
    /// Enable short status synthesis with a validated Piper model.
    #[must_use]
    pub fn with_piper(mut self, piper: PiperEngine) -> Self {
        self.piper = Some(Arc::new(piper));
        self
    }
}
const SAMPLE_RATE: usize = 16_000;
const MIN_SPLIT_SAMPLES: usize = 5 * SAMPLE_RATE;
const MAX_CHUNK_SAMPLES: usize = 8 * SAMPLE_RATE;
const PAUSE_WINDOW: usize = 512;
// Sum-of-squares threshold for a 32 ms window at -40 dBFS RMS.
const QUIET_WINDOW_ENERGY: f32 = 0.0512;

// Moonshine often returns unpunctuated text. Only mark an apparently complete,
// multi-word English utterance; do not guess questions or alter short commands.
fn finish_punctuation(text: String) -> String {
    let trimmed = text.trim();
    if trimmed.split_whitespace().count() >= 4
        && trimmed
            .chars()
            .last()
            .is_some_and(|c| c.is_ascii_alphabetic())
        && !trimmed.chars().any(|c| matches!(c, '.' | '?' | '!' | '\n'))
    {
        format!("{trimmed}.")
    } else {
        text
    }
}

/// VAD supplies the outer speech boundaries. For an unusually long segment,
/// move the forced split to a quiet region if one occurs after five seconds.
fn speech_chunks(mut remaining: &[f32]) -> impl Iterator<Item = &[f32]> {
    std::iter::from_fn(move || {
        if remaining.is_empty() {
            return None;
        }
        let mut cut = remaining.len().min(MAX_CHUNK_SAMPLES);
        if remaining.len() > MAX_CHUNK_SAMPLES {
            let mut quietest = QUIET_WINDOW_ENERGY;
            for (index, window) in remaining[MIN_SPLIT_SAMPLES..MAX_CHUNK_SAMPLES]
                .chunks_exact(PAUSE_WINDOW)
                .enumerate()
            {
                let power = window.iter().map(|sample| sample * sample).sum::<f32>();
                if power <= quietest {
                    quietest = power;
                    cut = MIN_SPLIT_SAMPLES + index * PAUSE_WINDOW + PAUSE_WINDOW / 2;
                }
            }
        }
        let (chunk, tail) = remaining.split_at(cut);
        remaining = tail;
        Some(chunk)
    })
}

impl VoiceEngine for OnnxEngine {
    fn health(&self) -> Health {
        Health {
            ok: true,
            models_loaded: true,
            manifest_id: self.manifest_id.clone(),
        }
    }
    fn transcribe(&self, pcm16: Vec<u8>) -> EngineFuture<'_, Transcript> {
        let models = Arc::clone(&self.models);
        let model_id = self.model_id.clone();
        let permit = Arc::clone(&self.gate).try_acquire_owned();
        Box::pin(async move {
            if pcm16.is_empty() || pcm16.len() > MAX_AUDIO_BYTES || pcm16.len() % 2 != 0 {
                return Err("invalid PCM16 audio".into());
            }
            let permit = permit.map_err(|_| "voice engine busy")?;
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                let models = models.lock().map_err(|_| "model lock poisoned")?;
                let samples: Vec<f32> = pcm16
                    .chunks_exact(2)
                    .map(|p| f32::from(i16::from_le_bytes([p[0], p[1]])) / 32768.0)
                    .collect();
                models.vad.reset();
                models.vad.clear();
                for chunk in samples.chunks(512) {
                    if chunk.len() == 512 {
                        models.vad.accept_waveform(chunk);
                    } else {
                        let mut padded = [0.0; 512];
                        padded[..chunk.len()].copy_from_slice(chunk);
                        models.vad.accept_waveform(&padded);
                    }
                }
                models.vad.flush();
                let mut pieces = Vec::new();
                while let Some(segment) = models.vad.front() {
                    // Split all emitted samples without discarding the final short slice.
                    for samples in speech_chunks(segment.samples()) {
                        let stream = models.recognizer.create_stream();
                        stream.accept_waveform(16000, samples);
                        models.recognizer.decode(&stream);
                        let result = stream.get_result().ok_or("recognition failed")?;
                        if !result.text.trim().is_empty() {
                            pieces.push(result.text);
                        }
                    }
                    drop(segment);
                    models.vad.pop();
                }
                Ok(Transcript {
                    text: finish_punctuation(pieces.join(" ")),
                    confidence: None,
                    model_id,
                    is_draft: true,
                })
            })
            .await
            .map_err(|_| "inference task failed".to_owned())?
        })
    }
    fn speak(&self, text: String) -> EngineFuture<'_, Vec<u8>> {
        let piper = self.piper.clone();
        let permit = Arc::clone(&self.gate).try_acquire_owned();
        Box::pin(async move {
            let piper = piper.ok_or("speech synthesis is not configured")?;
            let permit = permit.map_err(|_| "voice engine busy")?;
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                piper.generate(&text)
            })
            .await
            .map_err(|_| "speech synthesis task failed".to_owned())?
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn punctuation_only_marks_long_unpunctuated_utterances() {
        assert_eq!(
            finish_punctuation("this is a longer sentence".into()),
            "this is a longer sentence."
        );
        for text in [
            "open the file",
            "is this a question?",
            "already done. next sentence",
            "version one two 42",
            "",
        ] {
            assert_eq!(finish_punctuation(text.into()), text);
        }
    }

    #[test]
    fn split_preserves_tail() {
        let samples = vec![1.0; 8 * 16_000 + 23];
        let parts: Vec<_> = speech_chunks(&samples).collect();
        assert_eq!(
            parts.iter().map(|p| p.len()).collect::<Vec<_>>(),
            [128_000, 23]
        );
        assert_eq!(parts.concat(), samples);
    }

    #[test]
    fn split_prefers_a_pause_without_dropping_samples() {
        let mut samples = vec![0.4; 11 * SAMPLE_RATE];
        let pause = MIN_SPLIT_SAMPLES + 24 * PAUSE_WINDOW;
        samples[pause..pause + PAUSE_WINDOW].fill(0.0);

        let parts: Vec<_> = speech_chunks(&samples).collect();
        assert_eq!(parts[0].len(), pause + PAUSE_WINDOW / 2);
        assert!(parts.iter().all(|part| part.len() <= MAX_CHUNK_SAMPLES));
        assert_eq!(parts.concat(), samples);
    }

    #[test]
    fn missing_models_do_not_report_ready() {
        let missing = PathBuf::from("/nonexistent-vst-voice-model");
        let result = OnnxEngine::new(OnnxConfig {
            model: AsrModel::MoonshineV2 {
                encoder: missing.clone(),
                merged_decoder: missing.clone(),
            },
            tokens: missing.clone(),
            vad: missing,
            model_id: "test".into(),
            manifest_id: "test".into(),
        });
        assert!(result.is_err());
    }
}
