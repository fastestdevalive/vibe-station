//! Provider-name helpers for the JSON agent session.
//!
//! Split out of `mod.rs` (repo gate: no source file over 2000 lines).

use vst_types::NormalizedEventProvider;

/// Convert `NormalizedEventProvider` to its snake_case string representation
/// (matching the wire format). Used for `SessionMeta.cli` and
/// `NormalizedEvent.provider` string comparisons.
pub(crate) fn provider_str(p: NormalizedEventProvider) -> String {
    match p {
        NormalizedEventProvider::Claude => "claude".to_string(),
        NormalizedEventProvider::Cursor => "cursor".to_string(),
        NormalizedEventProvider::Opencode => "opencode".to_string(),
        NormalizedEventProvider::Agy => "agy".to_string(),
        NormalizedEventProvider::Codex => "codex".to_string(),
        NormalizedEventProvider::Pi => "pi".to_string(),
        NormalizedEventProvider::Omp => "omp".to_string(),
        NormalizedEventProvider::Grok => "grok".to_string(),
        NormalizedEventProvider::Muse => "muse".to_string(),
    }
}
