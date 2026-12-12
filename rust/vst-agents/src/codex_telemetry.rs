//! Codex diagnostic classification. Callers must supply trusted vendor output,
//! never user transcript text. Only the classification may be retained.
//!
//! Terminal sessions have no trusted live diagnostic source here. The pane
//! contains user and tool text as well as Codex output, so it is not observed.
//! The native rollout importer is an at-rest history importer, not a live feed.

pub use vst_store::transcript::CodexDiagnostic as Diagnostic;

/// Config lookup is fail-closed and scoped to the exact project id.
pub fn project_enabled(config: &serde_json::Value, project_id: &str) -> bool {
    config
        .get("cacheAwareHandoff")
        .and_then(|v| v.get("codex"))
        .and_then(|v| v.get(project_id))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

pub fn load_project_enabled(project_id: &str) -> bool {
    let path = crate::home::home_dir().join(".vibe-station/config.json");
    let config = std::fs::read(path)
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or(serde_json::Value::Null);
    project_enabled(&config, project_id)
}

/// A passive snapshot. Missing measurements stay unknown rather than becoming zero.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TokenLedger {
    pub input: Option<i64>,
    pub cached_read: Option<i64>,
    pub cached_write: Option<i64>,
    pub output: Option<i64>,
    pub context_window: Option<i64>,
    pub remaining: Option<i64>,
    pub burn: Option<i64>,
    pub projected_turns: Option<f64>,
    pub hit_rate: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pressure {
    Soft,
    Hard,
}

impl TokenLedger {
    /// Record a context snapshot. `used` must be a window measurement, not a
    /// cumulative turn total. Burn is known only after two window snapshots.
    pub fn observe(&mut self, usage: &vst_types::UsageInfo, used: Option<i64>) {
        self.input = Some(usage.input_tokens);
        self.cached_read = Some(usage.cache_read_tokens);
        self.cached_write = Some(usage.cache_create_tokens);
        self.output = Some(usage.output_tokens);
        if usage.context_window.is_none() && used.is_none() {
            let total = usage.input_tokens + usage.cache_read_tokens;
            self.hit_rate = (total > 0).then(|| usage.cache_read_tokens as f64 / total as f64);
            return;
        }
        self.context_window = usage.context_window.filter(|n| *n > 0);
        let previous = self.remaining;
        self.remaining = self
            .context_window
            .zip(used.filter(|n| *n >= 0))
            .map(|(window, used)| (window - used).max(0));
        self.burn = previous
            .zip(self.remaining)
            .and_then(|(old, new)| (old > new).then_some(old - new));
        self.projected_turns = self
            .remaining
            .zip(self.burn)
            .map(|(remaining, burn)| remaining as f64 / burn as f64);
        let total = usage.input_tokens + usage.cache_read_tokens;
        self.hit_rate = (total > 0).then(|| usage.cache_read_tokens as f64 / total as f64);
    }

    pub fn pressure(&self) -> Option<Pressure> {
        let window = self.context_window?;
        let reserve = 4000.max(window / 20 + i64::from(window % 20 != 0));
        if self.remaining.is_some_and(|remaining| remaining <= reserve) {
            Some(Pressure::Hard)
        } else if self
            .remaining
            .is_some_and(|remaining| remaining <= reserve.saturating_mul(2))
            || self.projected_turns.is_some_and(|turns| turns <= 2.0)
        {
            Some(Pressure::Soft)
        } else {
            None
        }
    }
}

/// Classify a single diagnostic without retaining its potentially sensitive text.
pub fn classify_diagnostic(text: &str) -> Option<Diagnostic> {
    let text = text.to_ascii_lowercase();
    if text.contains("compacting context") || text.contains("context compacted") {
        return Some(Diagnostic::Compaction);
    }
    if text.contains("insufficient_quota") || text.contains("hit your usage limit") {
        return Some(Diagnostic::UsageQuotaExhausted);
    }
    if text.contains("context window") || text.contains("prompt too long") {
        return Some(Diagnostic::ContextWindowFull);
    }
    if text.contains("server_is_overloaded")
        || text.contains("selected model is at capacity")
        || text.contains("503")
    {
        return Some(Diagnostic::TransientOverload);
    }
    if text.contains("exceeded retry limit last status 429")
        || text.contains("rate limit reached for requests")
        || text.contains("429 too many requests")
    {
        return Some(Diagnostic::RateLimit429);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gate_defaults_off_and_is_project_scoped() {
        assert!(!project_enabled(&serde_json::json!({}), "a"));
        let config = serde_json::json!({"cacheAwareHandoff": {"codex": {"a": true}}});
        assert!(project_enabled(&config, "a"));
        assert!(!project_enabled(&config, "b"));
    }

    #[test]
    fn classifies_codex_diagnostics_without_retaining_text() {
        for (text, expected) in [
            ("hit your usage limit", Diagnostic::UsageQuotaExhausted),
            ("insufficient_quota", Diagnostic::UsageQuotaExhausted),
            (
                "exceeded retry limit last status 429",
                Diagnostic::RateLimit429,
            ),
            ("rate limit reached for requests", Diagnostic::RateLimit429),
            ("429 Too Many Requests", Diagnostic::RateLimit429),
            (
                "selected model is at capacity",
                Diagnostic::TransientOverload,
            ),
            ("server_is_overloaded/503", Diagnostic::TransientOverload),
            ("context window exceeded", Diagnostic::ContextWindowFull),
            ("prompt too long", Diagnostic::ContextWindowFull),
            ("Compacting context", Diagnostic::Compaction),
            ("Context compacted", Diagnostic::Compaction),
        ] {
            assert_eq!(classify_diagnostic(text), Some(expected), "{text}");
        }
        assert_eq!(classify_diagnostic("unrelated error"), None);
    }

    #[test]
    fn ledger_keeps_unknowns_and_applies_reserve() {
        let mut ledger = TokenLedger::default();
        let usage = vst_types::UsageInfo {
            context_window: Some(100_001),
            input_tokens: 100,
            cache_read_tokens: 100,
            ..Default::default()
        };
        ledger.observe(&usage, None);
        assert_eq!(ledger.remaining, None);
        assert_eq!(ledger.hit_rate, Some(0.5));
        ledger.observe(&usage, Some(90_000));
        assert_eq!(ledger.pressure(), Some(Pressure::Soft));
        ledger.observe(&usage, Some(95_001));
        assert_eq!(ledger.pressure(), Some(Pressure::Hard));
    }

    #[test]
    fn partial_usage_preserves_rehydrated_context() {
        let mut ledger = TokenLedger {
            context_window: Some(100_000),
            remaining: Some(20_000),
            burn: Some(10_000),
            projected_turns: Some(2.0),
            ..Default::default()
        };
        ledger.observe(
            &vst_types::UsageInfo {
                input_tokens: 100,
                ..Default::default()
            },
            None,
        );
        assert_eq!(ledger.context_window, Some(100_000));
        assert_eq!(ledger.remaining, Some(20_000));
        assert_eq!(ledger.projected_turns, Some(2.0));
    }
}
