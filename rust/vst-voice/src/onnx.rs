//! Local CPU inference using sherpa-onnx's Moonshine and Silero VAD APIs.
//! Paths must refer to artifacts verified by the model pack loader before use.
use crate::{
    checked_path as path, tts::PiperEngine, EngineFuture, Health, Transcript, VoiceEngine,
    MAX_AUDIO_BYTES,
};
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

/// Opt-in native hotwords for the Parakeet path (mirrors the upstream
/// sherpa-onnx example: `modified_beam_search` + `bpe_vocab`). Without this,
/// decoding stays greedy and [`VoiceEngine::transcribe_with_hotwords`] falls
/// back to plain transcription.
#[derive(Clone, Debug)]
pub struct HotwordsConfig {
    /// Optional pre-generated BPE vocab file. When `None`, one is derived
    /// from the verified `tokens.txt` (each `<token>\t-1.0`, longest-match).
    pub bpe_vocab: Option<PathBuf>,
    /// Per-phrase boosting score (upstream uses 2.0).
    pub score: f32,
}

pub struct OnnxConfig {
    pub model: AsrModel,
    pub tokens: PathBuf,
    pub vad: PathBuf,
    pub model_id: String,
    pub manifest_id: String,
    pub hotwords: Option<HotwordsConfig>,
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
    /// True only for the Parakeet path with opt-in hotwords config.
    supports_hotwords: bool,
}

/// Derive a BPE vocab from `tokens.txt` exactly as the upstream sherpa-onnx
/// hotwords example does: one `<token>\t-1.0` line per token (equal scores
/// make the encoder behave as longest-match).
fn bpe_vocab_lines(tokens_contents: &str) -> Vec<String> {
    tokens_contents
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| line.split(' ').next())
        .filter(|token| !token.is_empty())
        .map(|token| format!("{token}\t-1.0"))
        .collect()
}

/// Join hotword phrases with `/` for `create_stream_with_hotwords`.
/// Phrases must not contain the stream separator or the per-phrase score
/// marker, and must be non-empty.
fn join_hotwords(hotwords: &[String]) -> Result<String, String> {
    if hotwords.is_empty() {
        return Err("hotwords must not be empty".into());
    }
    for phrase in hotwords {
        let phrase = phrase.trim();
        if phrase.is_empty() || phrase.contains(['/', ':', '\0', '\n', '\r']) {
            return Err("invalid hotword phrase".into());
        }
    }
    Ok(hotwords
        .iter()
        .map(|phrase| phrase.trim())
        .collect::<Vec<_>>()
        .join("/"))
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
        let supports_hotwords = config.hotwords.is_some();
        if let Some(hotwords) = &config.hotwords {
            if !matches!(config.model, AsrModel::Parakeet { .. }) {
                return Err("hotwords require the Parakeet model".into());
            }
            if !(0.0..=20.0).contains(&hotwords.score) {
                return Err("invalid hotwords score".into());
            }
            let bpe_vocab = if let Some(vocab) = &hotwords.bpe_vocab {
                path(vocab)?
            } else {
                let tokens_contents = std::fs::read_to_string(&config.tokens)
                    .map_err(|_| "cannot read tokens for hotwords vocab")?;
                let lines = bpe_vocab_lines(&tokens_contents);
                if lines.is_empty() {
                    return Err("tokens file has no entries for hotwords".into());
                }
                let vocab_path = std::env::temp_dir().join("vst-voice-bpe.vocab");
                let contents = lines.join("\n") + "\n";
                std::fs::write(&vocab_path, contents)
                    .map_err(|_| "cannot write hotwords BPE vocab")?;
                path(&vocab_path)?
            };
            // Upstream requirement: hotwords need modified_beam_search + BPE.
            asr.model_config.modeling_unit = Some("bpe".into());
            asr.model_config.bpe_vocab = Some(bpe_vocab);
            asr.decoding_method = Some("modified_beam_search".into());
            asr.hotwords_score = hotwords.score;
        }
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
            supports_hotwords,
        })
    }
    /// Enable short status synthesis with a validated Piper model.
    #[must_use]
    pub fn with_piper(mut self, piper: PiperEngine) -> Self {
        self.piper = Some(Arc::new(piper));
        self
    }

    fn transcribe_inner(
        &self,
        pcm16: Vec<u8>,
        hotwords: Option<String>,
    ) -> EngineFuture<'_, Transcript> {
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
                let mut models = models.lock().map_err(|_| "model lock poisoned")?;
                transcribe_blocking(&mut models, &pcm16, hotwords.as_deref(), &model_id)
            })
            .await
            .map_err(|_| "inference task failed".to_owned())?
        })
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

fn transcribe_blocking(
    models: &mut Models,
    pcm16: &[u8],
    hotwords: Option<&str>,
    model_id: &str,
) -> Result<Transcript, String> {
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
            let stream = match hotwords {
                Some(hotwords) => models.recognizer.create_stream_with_hotwords(hotwords),
                None => models.recognizer.create_stream(),
            };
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
        model_id: model_id.to_owned(),
        is_draft: true,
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
        self.transcribe_inner(pcm16, None)
    }
    fn transcribe_with_hotwords(
        &self,
        pcm16: Vec<u8>,
        hotwords: Vec<String>,
    ) -> EngineFuture<'_, Transcript> {
        // Moonshine (or no opt-in config) keeps the plain-transcribe default.
        if !self.supports_hotwords || hotwords.is_empty() {
            return self.transcribe_inner(pcm16, None);
        }
        match join_hotwords(&hotwords) {
            Ok(joined) => self.transcribe_inner(pcm16, Some(joined)),
            Err(error) => Box::pin(async move { Err(error) }),
        }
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
    fn bpe_vocab_derives_from_tokens() {
        let lines = bpe_vocab_lines("tok1 12\n\n▁hello 3\nab  9\n");
        assert_eq!(lines, ["tok1\t-1.0", "▁hello\t-1.0", "ab\t-1.0"]);
        assert!(bpe_vocab_lines("").is_empty());
        assert!(bpe_vocab_lines("\n\n").is_empty());
    }

    #[test]
    fn hotword_phrases_are_validated_and_joined() {
        assert_eq!(
            join_hotwords(&["Phoebe".into(), "Don Quixote".into()]).unwrap(),
            "Phoebe/Don Quixote"
        );
        assert!(join_hotwords(&[]).is_err());
        for bad in ["a/b", "a:3.0", "  ", "has\nnewline", "x\0y"] {
            assert!(join_hotwords(&[bad.into()]).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn hotwords_rejected_for_moonshine() {
        let temp = tempfile::tempdir().unwrap();
        let file = |name: &str| {
            let path = temp.path().join(name);
            std::fs::write(&path, b"x").unwrap();
            path
        };
        let result = OnnxEngine::new(OnnxConfig {
            model: AsrModel::MoonshineV2 {
                encoder: file("encoder.onnx"),
                merged_decoder: file("decoder.onnx"),
            },
            tokens: file("tokens.txt"),
            vad: file("vad.onnx"),
            model_id: "test".into(),
            manifest_id: "test".into(),
            hotwords: Some(HotwordsConfig {
                bpe_vocab: None,
                score: 2.0,
            }),
        });
        assert!(result
            .err()
            .unwrap()
            .contains("hotwords require the Parakeet model"));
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
            hotwords: None,
        });
        assert!(result.is_err());
    }
}
