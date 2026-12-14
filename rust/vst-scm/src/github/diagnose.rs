//! `vst doctor`'s two GitHub rows: the `gh` CLI and the sign-in.

use std::path::Path;
use std::time::Duration;

use super::auth::{AccountsOutcome, ENV_ACCOUNT_LOGIN};
use crate::cli;
use crate::provider::ToolCheck;

/// Budget for the doctor's credential resolution: `gh auth status`, one
/// `gh auth token`, and slack so their own timeouts report first.
pub(super) const RESOLVE_BUDGET: Duration = Duration::from_secs(11);
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
/// Oldest `gh` with `auth token --user`.
const MIN_VERSION: (u32, u32) = (2, 40);

fn pass(message: impl Into<String>) -> ToolCheck {
    ToolCheck {
        ok: true,
        message: message.into(),
    }
}

fn fail(message: impl Into<String>) -> ToolCheck {
    ToolCheck {
        ok: false,
        message: message.into(),
    }
}

/// Check that `gh` is installed and recent enough.
pub(super) async fn check_cli(gh_path: &Path) -> ToolCheck {
    let missing = || fail("gh CLI not installed (requires 2.40+)");
    let mut cmd = tokio::process::Command::new(gh_path);
    cmd.arg("--version");
    let Ok(output) = cli::run(cmd, "gh --version", VERSION_TIMEOUT).await else {
        return missing();
    };
    match parse_major_minor(&String::from_utf8_lossy(&output.stdout)) {
        Some((major, minor)) if (major, minor) >= MIN_VERSION => {
            pass(format!("gh {major}.{minor}"))
        }
        Some((major, minor)) => fail(format!("gh {major}.{minor} found, requires 2.40+")),
        None => missing(),
    }
}

/// The first `<digits>.<digits>` in `text`.
fn parse_major_minor(text: &str) -> Option<(u32, u32)> {
    let digits = |s: &str| s.len() - s.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let mut rest = text;
    loop {
        rest = &rest[rest.find(|c: char| c.is_ascii_digit())?..];
        let (major, after) = rest.split_at(digits(rest));
        if let Some(tail) = after.strip_prefix('.') {
            let minor = &tail[..digits(tail)];
            if !minor.is_empty() {
                return Some((major.parse().unwrap_or(0), minor.parse().unwrap_or(0)));
            }
        }
        rest = after;
    }
}

/// The sign-in row. An env token alone needs no `gh`; otherwise a failed CLI
/// check wins. A transient failure must never read as "Not logged in".
pub(super) fn auth_check(cli: &ToolCheck, outcome: &AccountsOutcome) -> ToolCheck {
    let not_logged_in = || fail("Not logged in — run gh auth login");
    if let AccountsOutcome::Accounts(accounts) = outcome {
        if matches!(accounts.as_slice(), [only] if only.login == ENV_ACCOUNT_LOGIN) {
            return pass("PR status active via GITHUB_TOKEN env var");
        }
    }
    if !cli.ok {
        return fail("requires gh CLI (see github-cli check)");
    }
    match outcome {
        AccountsOutcome::Accounts(accounts) => {
            if !accounts.iter().any(|a| a.token.is_some()) {
                return not_logged_in();
            }
            let logins: Vec<&str> = accounts.iter().map(|a| a.login.as_str()).collect();
            pass(format!("Logged in as {}", logins.join(", ")))
        }
        AccountsOutcome::NoCredentials => not_logged_in(),
        AccountsOutcome::Transient(message) => fail(format!("gh auth check failed: {message}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ForgeAccount;

    fn accounts(login: &str, token: Option<&str>) -> AccountsOutcome {
        AccountsOutcome::Accounts(vec![ForgeAccount {
            login: login.into(),
            token: token.map(Into::into),
        }])
    }

    #[test]
    fn version_parsing() {
        assert_eq!(
            parse_major_minor("gh version 2.62.0 (2024-11-14)"),
            Some((2, 62))
        );
        assert_eq!(parse_major_minor("build 7 of 10.3"), Some((10, 3)));
        assert_eq!(parse_major_minor("no digits. here 4."), None);
    }

    #[test]
    fn logged_in_account_is_ok() {
        let check = auth_check(&pass("gh"), &accounts("alice", Some("tok")));
        assert_eq!(check, pass("Logged in as alice"));
    }

    #[test]
    fn zero_logins_and_tokenless_accounts_are_not_logged_in() {
        for outcome in [AccountsOutcome::NoCredentials, accounts("alice", None)] {
            let check = auth_check(&pass("gh"), &outcome);
            assert!(!check.ok);
            assert!(check.message.contains("Not logged in"), "{}", check.message);
        }
    }

    #[test]
    fn a_transient_gh_is_not_not_logged_in() {
        let outcome = AccountsOutcome::Transient("`gh auth status` timed out after 5s".into());
        let check = auth_check(&pass("gh"), &outcome);
        assert!(!check.ok);
        assert!(check.message.contains("timed out"), "{}", check.message);
        assert!(
            !check.message.contains("Not logged in"),
            "{}",
            check.message
        );
    }
}
