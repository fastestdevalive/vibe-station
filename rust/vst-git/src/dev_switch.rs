//! Dev-sandbox-only daemon switches. Never set in release paths, the Tauri app or the CLI default:
//! only `docker-compose.dev.yml` exports them, for the seeded demo dataset.
//!
//! `VST_DEV_KEEP_WORKING=1` keeps seeded `working` Rich Chat sessions `working` across boot
//! (`recover::recover_json_session` would otherwise reconcile them to `idle`), so the sandbox can show
//! Stop / queue / running-step UI that needs a live turn. It is read ONCE ([`init`], called from
//! `run.rs` before boot recovery) and logs a warning while active.
//!
//! Compile-time gated like `insecure-no-auth`: without the `dev-keep-working` cargo feature the env var is
//! never read and [`keep_working`] is a constant `false`, so a release build cannot enable it. Only the
//! dev-sandbox build (`scripts/dev-sandbox.sh`) turns the feature on; `scripts/prep-sidecar.sh` and the
//! release workflow assert the marker below is absent from the shipped binary.
//!
//! Why it lives in `vst-git`: its only consumer is `recover.rs` (boot recovery of json sessions), which
//! already lives here; keeping the switch beside it avoids a new crate or dependency edge. `run.rs` only calls
//! [`init`].

#[cfg(feature = "dev-keep-working")]
use std::sync::OnceLock;

/// Env var name; the single place that spells it.
pub const KEEP_WORKING_ENV: &str = "VST_DEV_KEEP_WORKING";

#[cfg(feature = "dev-keep-working")]
static KEEP_WORKING: OnceLock<bool> = OnceLock::new();

/// Marker text present in a binary ONLY when the `dev-keep-working` feature is compiled in.
#[cfg(feature = "dev-keep-working")]
pub const DEV_BUILD_MARKER: &str = "DEV-ONLY dev-keep-working feature";

/// Pure parse: only the exact value `1` enables the switch.
#[cfg_attr(not(feature = "dev-keep-working"), allow(dead_code))]
pub fn parse_switch(raw: Option<&str>) -> bool {
    raw.map(str::trim) == Some("1")
}

/// Without the `dev-keep-working` feature: always off, env never read.
#[cfg(not(feature = "dev-keep-working"))]
pub fn init() -> bool {
    false
}

/// Read the env once and warn when the switch is on. Idempotent.
#[cfg(feature = "dev-keep-working")]
pub fn init() -> bool {
    *KEEP_WORKING.get_or_init(|| {
        let on = parse_switch(std::env::var(KEEP_WORKING_ENV).ok().as_deref());
        if on {
            tracing::warn!(
                "[vst] {KEEP_WORKING_ENV}=1: {DEV_BUILD_MARKER} - seeded `working` Rich Chat sessions are NOT \
                 reconciled to idle at boot. Never set this outside the dev sandbox."
            );
        }
        on
    })
}

/// Whether the dev switch is active (reads the env on first use if [`init`] was not called).
pub fn keep_working() -> bool {
    init()
}

#[cfg(test)]
mod tests {
    use super::parse_switch;

    #[cfg(not(feature = "dev-keep-working"))]
    #[test]
    fn default_build_ignores_the_env() {
        // SAFETY-free: only reads; the feature is off so the env var must have no effect.
        assert!(!super::init());
        assert!(!super::keep_working());
    }

    #[test]
    fn only_exact_one_enables() {
        assert!(parse_switch(Some("1")));
        assert!(parse_switch(Some(" 1 ")));
        assert!(!parse_switch(None));
        assert!(!parse_switch(Some("0")));
        assert!(!parse_switch(Some("true")));
        assert!(!parse_switch(Some("")));
    }
}
