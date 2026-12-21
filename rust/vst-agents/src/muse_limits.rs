//! Muse subscription-limit probe — reads plan usage through the user's OWN
//! `muse` binary (`muse usage --json`: one JSON object on stdout).
//!
//! Observed shape (schemaVersion 1, docker spike 2026-12-07):
//! `{"allowance":{"asOfMs","tier","weekly":{"resetsAtMs","usedPercent"},
//! "window":{"resetsAtMs","usedPercent"}},"hint","reason","schemaVersion"}`.
//! There is NO spend / pay-as-you-go field in this shape: the pay-as-you-go
//! window appears only if a future shape reports a positive cap (plan R14).
//! Unknown extra objects under `allowance` are ignored (tolerant parse).
//!
//! Boundaries (AGENTS.md § System Boundaries): never reads tokens, credential
//! files or user config; never panics; bounded by [`PROBE_TIMEOUT`]; every
//! failure folds into `LimitsResult.status` (never a fake `0`).

use std::process::Stdio;

use vst_types::{LimitStatus, LimitsResult};

/// This harness's plugin id / binary name.
pub const HARNESS: &str = "muse";
/// Per-probe wall-clock bound; a hung `muse` cannot wedge the scheduler.
pub const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
/// Plan windows, in display order. Cadence is `None`: both windows carry an
/// absolute provider reset time (`resetsAtMs`), so no cadence is inferred.
pub const WINDOWS: [(&str, Option<u32>); 2] = [("window", None), ("weekly", None)];

fn failure(status: LimitStatus, message: &str, as_of: &str) -> LimitsResult {
    let windows: Vec<(&str, Option<u32>)> = WINDOWS.to_vec();
    LimitsResult::failure(HARNESS, status, message, as_of, &windows)
}

/// Pure. `v` = parsed `muse usage --json` stdout. Tolerant `Value`
/// navigation only: missing `allowance` → `NoData`; a window whose
/// `usedPercent` is absent or non-finite becomes a `NoData` placeholder
/// (never a fake `0`); unknown extra fields are ignored.
pub fn interpret_muse_response(v: &serde_json::Value, as_of: &str) -> LimitsResult {
    let allowance = v.get("allowance").filter(|a| a.is_object());
    let Some(allowance) = allowance else {
        return failure(LimitStatus::NoData, "muse returned no usage windows", as_of);
    };

    let mut windows = Vec::with_capacity(WINDOWS.len());
    let mut any_data = false;
    for (id, cadence) in WINDOWS {
        match window_from_slot(allowance, id, cadence, as_of) {
            Some(w) => {
                any_data = true;
                windows.push(w);
            }
            None => windows.push(vst_types::LimitWindow::placeholder(
                HARNESS,
                id,
                cadence,
                LimitStatus::NoData,
                as_of,
            )),
        }
    }

    if any_data {
        LimitsResult {
            harness: HARNESS.into(),
            account_id: None,
            status: LimitStatus::Ok,
            message: None,
            as_of: as_of.into(),
            windows,
        }
    } else {
        failure(LimitStatus::NoData, "muse returned no usage windows", as_of)
    }
}

/// One window from `allowance.<id> = {usedPercent, resetsAtMs}`; `None`
/// unless `usedPercent` is a finite number.
fn window_from_slot(
    allowance: &serde_json::Value,
    id: &str,
    cadence: Option<u32>,
    as_of: &str,
) -> Option<vst_types::LimitWindow> {
    let slot = allowance.get(id).filter(|v| v.is_object())?;
    let used = slot
        .get("usedPercent")
        .and_then(|u| u.as_f64())
        .filter(|u| u.is_finite())?;
    let resets_at = slot
        .get("resetsAtMs")
        .and_then(|r| r.as_i64())
        .map(crate::util::ms_to_iso_8601);
    Some(vst_types::LimitWindow {
        harness: HARNESS.into(),
        window_id: id.into(),
        account_id: None,
        cadence_minutes: cadence,
        used_pct: Some(used),
        resets_at,
        as_of: as_of.into(),
        status: LimitStatus::Ok,
        label: None,
        dollars: None,
    })
}

/// Spawns `muse usage --json`, bounded; never panics. System login only, so
/// no account env is applied (Decision 7).
pub async fn probe_muse_limits() -> LimitsResult {
    let as_of = crate::util::now_iso_8601();
    match tokio::time::timeout(PROBE_TIMEOUT, probe_muse_limits_inner(&as_of)).await {
        Ok(r) => r,
        Err(_) => failure(LimitStatus::Error, "timed out after 20s", &as_of),
    }
}

async fn probe_muse_limits_inner(as_of: &str) -> LimitsResult {
    let path = match crate::claude_limits::resolve_or_not_installed(
        HARNESS,
        HARNESS,
        &crate::context::effective_path(),
        &WINDOWS,
        as_of,
    ) {
        Ok(p) => p,
        Err(r) => return *r,
    };

    let out = match tokio::process::Command::new(&path)
        .arg("usage")
        .arg("--json")
        .stdin(Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
    {
        Ok(o) => o,
        Err(e) => {
            return failure(
                LimitStatus::Error,
                &format!("couldn't start muse: {e}"),
                as_of,
            )
        }
    };
    if !out.status.success() {
        return failure(
            LimitStatus::Error,
            &format!(
                "`muse usage --json` failed ({}). Check that muse is installed and you are logged in (`muse login`).",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
            as_of,
        );
    }
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else {
        return failure(
            LimitStatus::Error,
            "`muse usage --json` returned unparseable output",
            as_of,
        );
    };
    interpret_muse_response(&v, as_of)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AS_OF: &str = "2026-12-07T22:00:00.000Z";

    fn recorded_shape() -> serde_json::Value {
        serde_json::json!({
            "allowance": {
                "asOfMs": 1796680556894i64,
                "tier": "Muse Code Everyday Usage",
                "weekly": {"resetsAtMs": 1797206400000i64, "usedPercent": 22},
                "window": {"resetsAtMs": 1796690669000i64, "usedPercent": 58}
            },
            "hint": null,
            "reason": null,
            "schemaVersion": 1
        })
    }

    #[test]
    fn recorded_fixture_yields_plan_windows() {
        let res = interpret_muse_response(&recorded_shape(), AS_OF);
        assert_eq!(res.harness, "muse");
        assert_eq!(res.status, LimitStatus::Ok);
        assert_eq!(res.windows.len(), 2);
        let window = res
            .windows
            .iter()
            .find(|w| w.window_id == "window")
            .unwrap();
        assert_eq!(window.used_pct, Some(58.0));
        assert!(chrono::DateTime::parse_from_rfc3339(window.resets_at.as_deref().unwrap()).is_ok());
        let weekly = res
            .windows
            .iter()
            .find(|w| w.window_id == "weekly")
            .unwrap();
        assert_eq!(weekly.used_pct, Some(22.0));
        assert!(chrono::DateTime::parse_from_rfc3339(weekly.resets_at.as_deref().unwrap()).is_ok());
    }

    #[test]
    fn missing_allowance_is_nodata_never_zero() {
        for raw in ["{}", r#"{"allowance":null}"#, r#"{"schemaVersion":1}"#] {
            let v: serde_json::Value = serde_json::from_str(raw).unwrap();
            let res = interpret_muse_response(&v, AS_OF);
            assert_eq!(res.status, LimitStatus::NoData);
            assert!(res.windows.iter().all(|w| w.used_pct.is_none()));
        }
    }

    #[test]
    fn non_finite_or_missing_percent_becomes_placeholder() {
        let v = serde_json::json!({
            "allowance": {
                "weekly": {"resetsAtMs": 1797206400000i64},
                "window": {"resetsAtMs": 1796690669000i64, "usedPercent": "lots"}
            }
        });
        let res = interpret_muse_response(&v, AS_OF);
        assert_eq!(res.status, LimitStatus::NoData);
        assert!(res.windows.iter().all(|w| w.used_pct.is_none()));
        assert!(res.windows.iter().all(|w| w.status == LimitStatus::NoData));
    }
}
