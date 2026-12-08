//! Backend-independent model pack manifest. Parsing does not imply readiness.
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub format_version: u32,
    pub production_ready: bool,
    pub manifest_id: Option<String>,
    pub model_id: Option<String>,
    pub moonshine_version: Option<u32>,
    pub asr_type: Option<AsrType>,
    /// Opt-in Parakeet hotwords boosting score (upstream uses 2.0). Absent =
    /// greedy decoding, unchanged behavior.
    #[serde(default)]
    pub hotwords_score: Option<f32>,
    pub files: Vec<ModelFile>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AsrType {
    Moonshine,
    ParakeetTdt,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelFile {
    pub name: String,
    pub url: String,
    pub sha256: String,
    pub length: u64,
}

/// Shared filename/SHA-256/length pin check. Used by manifest parsing and by
/// the loader's boundary defense; URL checks stay separate (different
/// strictness per site).
#[must_use]
pub fn validate_model_file(file: &ModelFile) -> bool {
    !file.name.is_empty()
        && file.name != "."
        && file.name != ".."
        && file
            .name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && file.sha256.len() == 64
        && file
            .sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && file.length != 0
}

impl Manifest {
    /// # Errors
    /// Returns an error for an invalid manifest or invalid file pin.
    pub fn parse(input: &str) -> Result<Self, String> {
        let manifest: Self = toml::from_str(input).map_err(|e| format!("invalid manifest: {e}"))?;
        if manifest.format_version != 1 || manifest.files.is_empty() {
            return Err("unsupported manifest version or empty file list".into());
        }
        if let Some(score) = manifest.hotwords_score {
            if !(0.0..=20.0).contains(&score) {
                return Err("invalid hotwords_score".into());
            }
        }
        let mut names = HashSet::new();
        for file in &manifest.files {
            if !validate_model_file(file) || !names.insert(&file.name) {
                return Err("invalid or duplicate file name".into());
            }
            // Reject URL credentials, fragments and non-HTTPS schemes before transport sees them.
            let Some(rest) = file.url.strip_prefix("https://") else {
                return Err("model URL must use HTTPS".into());
            };
            let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
            if authority.is_empty()
                || authority.contains('@')
                || file.url.contains('#')
                || file.url.chars().any(char::is_whitespace)
            {
                return Err("invalid model URL".into());
            }
            // filename/SHA/length already checked by validate_model_file above.
        }
        Ok(manifest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str) -> ModelFile {
        ModelFile {
            name: name.into(),
            url: "https://example.com/m.onnx".into(),
            sha256: "0".repeat(64),
            length: 1,
        }
    }

    #[test]
    fn validate_model_file_shared_check() {
        assert!(validate_model_file(&file("model.onnx")));
        assert!(!validate_model_file(&file("")));
        assert!(!validate_model_file(&file("../m.onnx")));
        assert!(!validate_model_file(&file("a b.onnx")));
        let mut bad = file("m.onnx");
        bad.sha256 = "zz".into();
        assert!(!validate_model_file(&bad));
        bad.sha256 = "0".repeat(64);
        bad.length = 0;
        assert!(!validate_model_file(&bad));
    }

    #[test]
    fn hotwords_score_defaults_to_none() {
        let manifest = Manifest::parse(
            "format_version=1\nproduction_ready=false\nfiles=[{name=\"m.onnx\",url=\"https://example.com/m.onnx\",sha256=\"0000000000000000000000000000000000000000000000000000000000000000\",length=1}]",
        )
        .unwrap();
        assert_eq!(manifest.hotwords_score, None);
    }

    #[test]
    fn hotwords_score_validated() {
        for (value, ok) in [
            ("2.0", true),
            ("0.0", true),
            ("20.0", true),
            ("21.0", false),
            ("-1.0", false),
        ] {
            let input = format!(
                "format_version=1\nproduction_ready=false\nhotwords_score={value}\nfiles=[{{name=\"m.onnx\",url=\"https://example.com/m.onnx\",sha256=\"0000000000000000000000000000000000000000000000000000000000000000\",length=1}}]"
            );
            assert_eq!(Manifest::parse(&input).is_ok(), ok, "{value}");
        }
    }
}
