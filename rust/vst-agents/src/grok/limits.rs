//! Grok account usage: sanitized, bounded System-login probe.
//!
//! `grok usage --json` outcomes, per grok's own guide (1.0.112, "The grok usage
//! Subcommand"), each a distinct state: plan JSON (`Ok`); not signed in, on
//! stderr, exit 1 (`SignedOut`); "Usage limits are managed by your team.",
//! exit 0 (`NoPlanLimits`); "Run /usage inside grok" when this route cannot
//! read the plan, exit 1 (`NoData`). Anything else, including a timeout, is an
//! outage (`Error`). Vendor text is matched, never echoed.
use std::{process::Stdio, time::Duration};
use tokio::io::AsyncReadExt;
use vst_types::{LimitDollars, LimitStatus, LimitWindow, LimitsResult};

const HARNESS: &str = "grok";
const MAX_OUTPUT: u64 = 64 * 1024;

fn failure(status: LimitStatus, as_of: &str) -> LimitsResult {
    LimitsResult::failure(HARNESS, status, "Grok usage unavailable", as_of, &[])
}

fn interpret(v: &serde_json::Value, as_of: &str) -> LimitsResult {
    if v.get("status").and_then(|v| v.as_str()) != Some("ok") {
        return failure(LimitStatus::Error, as_of);
    }
    let pct = v
        .get("usedPercent")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 0.0);
    let weekly = v.get("period").and_then(|v| v.as_str()) == Some("weekly");
    let reset = v
        .get("resetsAt")
        .and_then(|v| v.as_str())
        .filter(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
        .map(str::to_owned);
    let mut plan = LimitWindow::placeholder(
        HARNESS,
        "plan",
        weekly.then_some(10080),
        if pct.is_some() {
            LimitStatus::Ok
        } else {
            LimitStatus::NoData
        },
        as_of,
    );
    plan.used_pct = pct;
    plan.resets_at = reset;
    plan.label = Some(if weekly { "Weekly plan" } else { "Plan usage" }.into());
    let mut windows = vec![plan];
    let mut valid = pct.is_some();
    if let Some(spend) = v
        .get("payAsYouGo")
        .filter(|p| p.get("mode").and_then(|x| x.as_str()) == Some("limited"))
    {
        let amounts = spend.get("usedCents").and_then(|v| v.as_u64()).zip(
            spend
                .get("limitCents")
                .and_then(|v| v.as_u64())
                .filter(|n| *n > 0),
        );
        let mut window = LimitWindow::placeholder(
            HARNESS,
            "pay_as_you_go",
            None,
            if amounts.is_some() {
                LimitStatus::Ok
            } else {
                LimitStatus::NoData
            },
            as_of,
        );
        window.label = Some("Pay as you go".into());
        if let Some((used, limit)) = amounts {
            valid = true;
            window.used_pct = Some(used as f64 / limit as f64 * 100.0);
            window.dollars = Some(LimitDollars {
                used: Some(used as f64 / 100.0),
                limit: Some(limit as f64 / 100.0),
                remaining: None,
            });
        }
        windows.push(window);
    }
    if !valid {
        return failure(LimitStatus::Error, as_of);
    }
    LimitsResult {
        harness: HARNESS.into(),
        account_id: None,
        status: LimitStatus::Ok,
        message: None,
        as_of: as_of.into(),
        windows,
    }
}

pub async fn probe() -> LimitsResult {
    probe_with(
        "grok",
        &crate::context::effective_path(),
        Duration::from_secs(10),
    )
    .await
}

async fn probe_with(binary: &str, search_path: &str, timeout: Duration) -> LimitsResult {
    let as_of = crate::util::now_iso_8601();
    let path = match crate::claude_limits::resolve_or_not_installed(
        binary,
        HARNESS,
        search_path,
        &[],
        &as_of,
    ) {
        Ok(path) => path,
        Err(result) => return *result,
    };
    let mut command = tokio::process::Command::new(path);
    command
        .args(["usage", "--json"])
        .env("PATH", search_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let Ok(mut child) = command.spawn() else {
        return failure(LimitStatus::Error, &as_of);
    };
    #[cfg(unix)]
    let group = child.id();

    let run = async {
        let mut stdout = child.stdout.take()?;
        let mut stderr = child.stderr.take()?;
        let mut output = Vec::new();
        let mut errors = Vec::new();
        let mut capped = (&mut stdout).take(MAX_OUTPUT + 1);
        // Both at once, so a full stderr pipe cannot stall stdout.
        let (read, _) = tokio::join!(capped.read_to_end(&mut output), async {
            let mut head = (&mut stderr).take(MAX_OUTPUT);
            head.read_to_end(&mut errors).await?;
            tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await
        },);
        read.ok()?;
        if output.len() as u64 > MAX_OUTPUT {
            return None;
        }
        let status = child.wait().await.ok()?;
        Some((status, output, errors))
    };
    let Ok(Some((status, output, errors))) = tokio::time::timeout(timeout, run).await else {
        // An inherited stdout can outlive the CLI, so stop the group even if
        // the immediate child has already exited.
        #[cfg(unix)]
        if let Some(group) = group {
            let _ = tokio::process::Command::new("/bin/kill")
                .args(["-KILL", "--", &format!("-{group}")])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
        let _ = child.kill().await;
        let _ = child.wait().await;
        return failure(LimitStatus::Error, &as_of);
    };
    if !status.success() {
        let errors = String::from_utf8_lossy(&errors).to_lowercase();
        let (status, message) = if errors.contains("not signed in") {
            (
                LimitStatus::SignedOut,
                "Not signed in to Grok (run `grok login`)",
            )
        } else if errors.contains("/usage inside grok") {
            (
                LimitStatus::NoData,
                "Run /usage inside grok to see plan usage",
            )
        } else {
            return failure(LimitStatus::Error, &as_of);
        };
        return LimitsResult::failure(HARNESS, status, message, &as_of, &[]);
    }
    if String::from_utf8_lossy(&output).contains("managed by your team") {
        return LimitsResult::failure(
            HARNESS,
            LimitStatus::NoPlanLimits,
            "Usage limits are managed by your team",
            &as_of,
            &[],
        );
    }
    match serde_json::from_slice::<serde_json::Value>(&output) {
        Ok(value) => interpret(&value, &as_of),
        Err(_) => failure(LimitStatus::Error, &as_of),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[cfg(unix)]
    #[tokio::test]
    async fn probe_handles_missing_timeout_and_malformed_output() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_str().unwrap();
        let probe = dir.path().join("fake-grok");
        assert_eq!(
            probe_with("missing-grok", path, Duration::from_secs(1))
                .await
                .status,
            LimitStatus::NotInstalled
        );
        std::fs::write(&probe, "#!/bin/sh\nexec /bin/sleep 10\n").unwrap();
        std::fs::set_permissions(&probe, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            probe_with("fake-grok", path, Duration::from_millis(30))
                .await
                .status,
            LimitStatus::Error
        );
        std::fs::write(&probe, "#!/bin/sh\nprintf 'not json'\n").unwrap();
        assert_eq!(
            probe_with("fake-grok", path, Duration::from_secs(1))
                .await
                .status,
            LimitStatus::Error
        );
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn a_cli_that_cannot_report_usage_says_where_to_look() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let probe = dir.path().join("fake-grok");
        std::fs::write(
            &probe,
            "#!/bin/sh\necho \"can't show your plan's usage here yet. Run /usage inside grok instead.\" >&2\nexit 1\n",
        )
        .unwrap();
        std::fs::set_permissions(probe, std::fs::Permissions::from_mode(0o755)).unwrap();
        let result = probe_with(
            "fake-grok",
            dir.path().to_str().unwrap(),
            Duration::from_secs(10),
        )
        .await;
        assert_eq!(result.status, LimitStatus::NoData);
        assert_eq!(
            result.message.as_deref(),
            Some("Run /usage inside grok to see plan usage")
        );
    }

    /// Each documented `grok usage` outcome is its own visible state.
    #[cfg(unix)]
    #[tokio::test]
    async fn signed_out_team_managed_and_outage_are_distinct() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let probe = dir.path().join("fake-grok");
        let path = dir.path().to_str().unwrap();
        let cases = [
            (
                "echo 'Error: Not signed in. Run `grok login` to authenticate.' >&2; exit 1",
                LimitStatus::SignedOut,
                "Not signed in to Grok (run `grok login`)",
            ),
            (
                "echo 'Usage limits are managed by your team.'",
                LimitStatus::NoPlanLimits,
                "Usage limits are managed by your team",
            ),
            (
                "echo 'connection refused' >&2; exit 1",
                LimitStatus::Error,
                "Grok usage unavailable",
            ),
        ];
        for (body, status, message) in cases {
            std::fs::write(&probe, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&probe, std::fs::Permissions::from_mode(0o755)).unwrap();
            let result = probe_with("fake-grok", path, Duration::from_secs(10)).await;
            assert_eq!(result.status, status, "{body}");
            assert_eq!(result.message.as_deref(), Some(message), "{body}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_stops_descendants_holding_stdout() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let probe = dir.path().join("fake-grok");
        std::fs::write(
            &probe,
            "#!/bin/sh\n(/bin/sleep 4; : > \"${0%/*}/survived\") &\n: > \"${0%/*}/started\"\nwait\n",
        )
        .unwrap();
        std::fs::set_permissions(probe, std::fs::Permissions::from_mode(0o755)).unwrap();
        let result = probe_with(
            "fake-grok",
            dir.path().to_str().unwrap(),
            // Generous: the first exec of a new script can be slow on a loaded macOS host.
            Duration::from_secs(2),
        )
        .await;
        assert_eq!(result.status, LimitStatus::Error);
        assert!(dir.path().join("started").exists());
        tokio::time::sleep(Duration::from_secs(3)).await;
        assert!(!dir.path().join("survived").exists());
    }

    #[test]
    fn parses_partial_and_complete_reports() {
        let r = interpret(
            &json!({"status":"ok","period":"weekly","usedPercent":0,"resetsAt":"2026-01-01T00:00:00Z","payAsYouGo":{"mode":"limited","usedCents":125,"limitCents":500}}),
            "now",
        );
        assert_eq!(r.status, LimitStatus::Ok);
        assert_eq!(r.windows[0].used_pct, Some(0.0));
        assert_eq!(r.windows[0].cadence_minutes, Some(10080));
        assert_eq!(r.windows[1].used_pct, Some(25.0));
        assert_eq!(r.windows[1].dollars.as_ref().unwrap().used, Some(1.25));
        let r = interpret(
            &json!({"status":"ok","period":"other","usedPercent":3,"resetsAt":"bad","payAsYouGo":{"mode":"limited","usedCents":1,"limitCents":0}}),
            "now",
        );
        assert_eq!(r.windows[0].resets_at, None);
        assert_eq!(r.windows[0].cadence_minutes, None);
        assert_eq!(r.windows[1].status, LimitStatus::NoData);
        let r = interpret(
            &json!({"status":"ok","payAsYouGo":{"mode":"limited","usedCents":0,"limitCents":100}}),
            "now",
        );
        assert_eq!(r.windows[0].status, LimitStatus::NoData);
        assert_eq!(r.windows[1].used_pct, Some(0.0));
        assert_eq!(
            interpret(&json!({"status":"ok"}), "now").status,
            LimitStatus::Error
        );
        assert_eq!(
            interpret(&json!({"status":"unknown","usedPercent":1}), "now").status,
            LimitStatus::Error
        );
    }
}
