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

impl Manifest {
    /// # Errors
    /// Returns an error for an invalid manifest or invalid file pin.
    pub fn parse(input: &str) -> Result<Self, String> {
        let manifest: Self = toml::from_str(input).map_err(|e| format!("invalid manifest: {e}"))?;
        if manifest.format_version != 1 || manifest.files.is_empty() {
            return Err("unsupported manifest version or empty file list".into());
        }
        let mut names = HashSet::new();
        for file in &manifest.files {
            if file.name.is_empty()
                || file.name == "."
                || file.name == ".."
                || !file
                    .name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
                || !names.insert(&file.name)
            {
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
            if file.length == 0
                || file.sha256.len() != 64
                || !file
                    .sha256
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err("invalid model length or SHA256".into());
            }
        }
        Ok(manifest)
    }
}
