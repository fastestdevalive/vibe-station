//! `vst browser ...` — drive the focused in-app browser pane.
//!
//! Every request path is root-relative (`/browser/targets`, `/browser/command`);
//! `client::api_path` adds `/api`. The scope defaults to `$VST_WORKTREE`, then
//! `$VST_PROJECT`, and may be overridden with `--worktree` / `--project`.
//! `--target <id>` addresses one pane explicitly.

use vst_types::artifacts::ScopeKind;
use vst_types::rest::browser::{
    BrowserCommandKind, BrowserCommandRequest, BrowserCommandResponse, BrowserOpenAck,
    BrowserTargetKind, CreateBrowserTargetRequest,
};

use crate::client::{daemon_post, DaemonResult};
use crate::commands::artifact::add::absolute_path;
use crate::env::{get_vst_project, get_vst_worktree};
use crate::preflight::preflight;

/// Flags common to every `vst browser` subcommand.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BrowserCommonOptions {
    pub worktree: Option<String>,
    pub project: Option<String>,
    pub target: Option<String>,
    pub json: bool,
}

/// Pull common flags out of `args`, leaving command-specific tokens.
fn split_common(args: &[String]) -> Result<(BrowserCommonOptions, Vec<String>), String> {
    let mut common = BrowserCommonOptions::default();
    let mut rest = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let take_value = |i: &mut usize, name: &str| -> Result<String, String> {
            *i += 1;
            args.get(*i)
                .cloned()
                .ok_or_else(|| format!("{name} needs a value"))
        };
        match arg.as_str() {
            "--worktree" => common.worktree = Some(take_value(&mut i, "--worktree")?),
            s if s.starts_with("--worktree=") => {
                common.worktree = Some(s["--worktree=".len()..].to_string())
            }
            "--project" => common.project = Some(take_value(&mut i, "--project")?),
            s if s.starts_with("--project=") => {
                common.project = Some(s["--project=".len()..].to_string())
            }
            "--target" => common.target = Some(take_value(&mut i, "--target")?),
            s if s.starts_with("--target=") => {
                common.target = Some(s["--target=".len()..].to_string())
            }
            "--json" => common.json = true,
            other => rest.push(other.to_string()),
        }
        i += 1;
    }
    Ok((common, rest))
}

fn reject_unknown(rest: &[String]) -> Result<(), String> {
    if let Some(bad) = rest
        .iter()
        .find(|a| a.starts_with('-') && a.as_str() != "-")
    {
        return Err(format!("Unknown option: {bad}"));
    }
    Ok(())
}

/// Split at `--`: everything after it is literal text for `fill` / `eval`.
fn split_literal(args: &[String]) -> (&[String], &[String]) {
    match args.iter().position(|a| a == "--") {
        Some(i) => (&args[..i], &args[i + 1..]),
        None => (args, &[]),
    }
}

/// Resolve the scope (explicit flags, else `$VST_WORKTREE`/`$VST_PROJECT`).
pub fn resolve_browser_scope(
    common: &BrowserCommonOptions,
    required: bool,
) -> Result<(Option<ScopeKind>, Option<String>), String> {
    match (&common.worktree, &common.project) {
        (Some(_), Some(_)) => Err("Use only one of --worktree or --project".into()),
        (Some(id), None) => Ok((Some(ScopeKind::Worktree), Some(id.clone()))),
        (None, Some(id)) => Ok((Some(ScopeKind::Project), Some(id.clone()))),
        (None, None) => {
            if let Some(id) = get_vst_worktree().filter(|v| !v.is_empty()) {
                Ok((Some(ScopeKind::Worktree), Some(id)))
            } else if let Some(id) = get_vst_project().filter(|v| !v.is_empty()) {
                Ok((Some(ScopeKind::Project), Some(id)))
            } else if required && std::env::var_os("VST_VIBE").is_some() {
                Err("The in-app browser is not available in Vibe chats".to_string())
            } else if required {
                Err(
                    "Pass --worktree <id> or --project <id> (or run inside a vst agent session)"
                        .to_string(),
                )
            } else {
                Ok((None, None))
            }
        }
    }
}

fn value_of(rest: &mut Vec<String>, name: &str) -> Result<Option<String>, String> {
    let mut found = None;
    let mut i = 0;
    while i < rest.len() {
        let arg = &rest[i];
        if arg == name {
            if found.is_some() {
                return Err(format!("{name} may only be given once"));
            }
            let Some(v) = rest.get(i + 1).cloned() else {
                return Err(format!("{name} needs a value"));
            };
            rest.drain(i..=i + 1);
            found = Some(v);
        } else if let Some(v) = arg.strip_prefix(&format!("{name}=")) {
            if found.is_some() {
                return Err(format!("{name} may only be given once"));
            }
            found = Some(v.to_string());
            rest.remove(i);
        } else {
            i += 1;
        }
    }
    Ok(found)
}

fn take_flag(rest: &mut Vec<String>, name: &str) -> bool {
    if let Some(i) = rest.iter().position(|a| a == name) {
        rest.remove(i);
        true
    } else {
        false
    }
}

fn parse_ms(raw: &str) -> Result<u64, String> {
    let raw = raw.trim();
    if let Some(v) = raw.strip_suffix("ms") {
        return v
            .parse::<u64>()
            .map_err(|_| format!("invalid duration: {raw}"));
    }
    if let Some(v) = raw.strip_suffix('s') {
        let secs = v
            .parse::<f64>()
            .map_err(|_| format!("invalid duration: {raw}"))?;
        if !secs.is_finite() || secs < 0.0 {
            return Err(format!("invalid duration: {raw}"));
        }
        return Ok((secs * 1000.0).round() as u64);
    }
    raw.parse::<u64>()
        .map_err(|_| format!("invalid duration: {raw}"))
}

/// Parsed options for every browser subcommand.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BrowserOptions {
    pub common: BrowserCommonOptions,
    pub positional: Vec<String>,
    pub selector: Option<String>,
    pub ref_id: Option<String>,
    pub full: bool,
    pub output: Option<String>,
    pub level: Option<String>,
    pub since: Option<u64>,
    pub dy: Option<f64>,
    pub text: Option<String>,
    pub url: Option<String>,
    pub timeout_ms: Option<u64>,
}

fn parse_no_positional(args: &[String]) -> Result<BrowserOptions, String> {
    let (common, rest) = split_common(args)?;
    reject_unknown(&rest)?;
    if !rest.is_empty() {
        return Err("Unexpected arguments".into());
    }
    Ok(BrowserOptions {
        common,
        ..Default::default()
    })
}

fn parse_open(args: &[String]) -> Result<BrowserOptions, String> {
    let (common, mut rest) = split_common(args)?;
    reject_unknown(&rest)?;
    if rest.len() != 1 {
        return Err("Usage: vst browser open <localhost-url | file.html>".into());
    }
    let positional = vec![rest.remove(0)];
    Ok(BrowserOptions {
        common,
        positional,
        ..Default::default()
    })
}

fn parse_snapshot(args: &[String]) -> Result<BrowserOptions, String> {
    let (common, mut rest) = split_common(args)?;
    let selector = value_of(&mut rest, "--selector")?;
    reject_unknown(&rest)?;
    if !rest.is_empty() {
        return Err("Usage: vst browser snapshot [--selector css]".into());
    }
    Ok(BrowserOptions {
        common,
        selector,
        ..Default::default()
    })
}

fn parse_screenshot(args: &[String]) -> Result<BrowserOptions, String> {
    let (common, mut rest) = split_common(args)?;
    let ref_id = value_of(&mut rest, "--ref")?;
    let output = value_of(&mut rest, "-o")?.or(value_of(&mut rest, "--output")?);
    let full = take_flag(&mut rest, "--full");
    reject_unknown(&rest)?;
    if rest.len() > 1 {
        return Err("Usage: vst browser screenshot [--ref e12] [--full] [-o path]".into());
    }
    let ref_id = ref_id.or_else(|| rest.pop());
    Ok(BrowserOptions {
        common,
        ref_id,
        full,
        output,
        ..Default::default()
    })
}

const CONSOLE_LEVELS: [&str; 5] = ["log", "info", "warn", "error", "debug"];

fn parse_console(args: &[String]) -> Result<BrowserOptions, String> {
    let (common, mut rest) = split_common(args)?;
    let level = value_of(&mut rest, "--level")?;
    let since_raw = value_of(&mut rest, "--since")?;
    reject_unknown(&rest)?;
    if !rest.is_empty() {
        return Err("Usage: vst browser console [--level error] [--since seq]".into());
    }
    if let Some(bad) = level.as_deref().filter(|l| !CONSOLE_LEVELS.contains(l)) {
        return Err(format!(
            "Unknown --level \"{bad}\". Use one of: {}",
            CONSOLE_LEVELS.join(", ")
        ));
    }
    let since = match since_raw {
        Some(v) => Some(
            v.parse::<u64>()
                .map_err(|_| format!("invalid --since: {v}"))?,
        ),
        None => None,
    };
    Ok(BrowserOptions {
        common,
        level,
        since,
        ..Default::default()
    })
}

fn parse_ref_command(args: &[String], usage: &str) -> Result<BrowserOptions, String> {
    let (common, mut rest) = split_common(args)?;
    let ref_id = value_of(&mut rest, "--ref")?;
    reject_unknown(&rest)?;
    if rest.len() + ref_id.iter().count() != 1 {
        return Err(usage.to_string());
    }
    let ref_id = ref_id.or_else(|| rest.pop());
    Ok(BrowserOptions {
        common,
        ref_id,
        ..Default::default()
    })
}

fn parse_fill(args: &[String]) -> Result<BrowserOptions, String> {
    let (flags, literal) = split_literal(args);
    let (common, mut rest) = split_common(flags)?;
    reject_unknown(&rest)?;
    rest.extend_from_slice(literal);
    if rest.len() < 2 {
        return Err("Usage: vst browser fill <ref> <text>".into());
    }
    let ref_id = rest.remove(0);
    let text = rest.join(" ");
    Ok(BrowserOptions {
        common,
        ref_id: Some(ref_id),
        text: Some(text),
        ..Default::default()
    })
}

fn parse_press(args: &[String]) -> Result<BrowserOptions, String> {
    let (common, mut rest) = split_common(args)?;
    reject_unknown(&rest)?;
    if rest.len() != 1 {
        return Err("Usage: vst browser press <key>".into());
    }
    Ok(BrowserOptions {
        common,
        text: Some(rest.remove(0)),
        ..Default::default()
    })
}

fn parse_scroll(args: &[String]) -> Result<BrowserOptions, String> {
    let usage = || "Usage: vst browser scroll [<ref>] [<dy>]".to_string();
    let (common, mut rest) = split_common(args)?;
    let mut ref_id = value_of(&mut rest, "--ref")?;
    let mut dy = match value_of(&mut rest, "--dy")? {
        Some(v) => Some(v.parse::<f64>().map_err(|_| format!("invalid --dy: {v}"))?),
        None => None,
    };
    // A negative distance starts with `-` but is not an option.
    let options: Vec<String> = rest
        .iter()
        .filter(|a| a.parse::<f64>().is_err())
        .cloned()
        .collect();
    reject_unknown(&options)?;
    for arg in rest {
        match arg.parse::<f64>() {
            Ok(v) if dy.is_none() => dy = Some(v),
            Err(_) if ref_id.is_none() => ref_id = Some(arg),
            _ => return Err(usage()),
        }
    }
    if ref_id.is_none() && dy.is_none() {
        return Err(usage());
    }
    Ok(BrowserOptions {
        common,
        ref_id,
        dy,
        ..Default::default()
    })
}

fn parse_wait(args: &[String]) -> Result<BrowserOptions, String> {
    let (common, mut rest) = split_common(args)?;
    let text = value_of(&mut rest, "--text")?;
    let selector = value_of(&mut rest, "--selector")?;
    let url = value_of(&mut rest, "--url")?;
    let timeout_raw = value_of(&mut rest, "--timeout")?;
    reject_unknown(&rest)?;
    if !rest.is_empty() {
        return Err(
            "Usage: vst browser wait --text T | --selector S | --url U [--timeout 10s]".into(),
        );
    }
    if text.is_none() && selector.is_none() && url.is_none() {
        return Err(
            "Usage: vst browser wait --text T | --selector S | --url U [--timeout 10s]".into(),
        );
    }
    let timeout_ms = match timeout_raw {
        Some(v) => Some(parse_ms(&v)?),
        None => None,
    };
    Ok(BrowserOptions {
        common,
        text,
        selector,
        url,
        timeout_ms,
        ..Default::default()
    })
}

fn parse_eval(args: &[String]) -> Result<BrowserOptions, String> {
    let (flags, literal) = split_literal(args);
    let (common, mut rest) = split_common(flags)?;
    reject_unknown(&rest)?;
    rest.extend_from_slice(literal);
    if rest.is_empty() {
        return Err("Usage: vst browser eval '<js>'".into());
    }
    Ok(BrowserOptions {
        common,
        text: Some(rest.join(" ")),
        ..Default::default()
    })
}

/// Parse options for a named browser subcommand.
pub fn parse_browser_options(subcommand: &str, args: &[String]) -> Result<BrowserOptions, String> {
    match subcommand {
        "open" => parse_open(args),
        "reload" | "back" | "forward" | "url" => parse_no_positional(args),
        "snapshot" => parse_snapshot(args),
        "screenshot" => parse_screenshot(args),
        "console" => parse_console(args),
        "click" => parse_ref_command(args, "Usage: vst browser click <ref>"),
        "fill" => parse_fill(args),
        "press" => parse_press(args),
        "scroll" => parse_scroll(args),
        "wait" => parse_wait(args),
        "eval" => parse_eval(args),
        other => Err(format!("Unknown browser command: {other}")),
    }
}

fn looks_like_url(s: &str) -> bool {
    s.starts_with("http://")
        || s.starts_with("https://")
        || s.starts_with("localhost")
        || s.starts_with("127.")
        || s.starts_with("[::1]")
}

fn describe_error(status: u16, error: &str, message: Option<&str>) -> String {
    if let Some(m) = message.filter(|m| !m.is_empty()) {
        return m.to_string();
    }
    match error {
        "NO_BROWSER_PANE" | "no_browser_pane" => {
            "No window is showing a page for this worktree or project. If you already ran \
             \"vst browser open\", it is queued until someone views it."
                .to_string()
        }
        "TIMEOUT" | "timeout" => {
            "Browser command timed out: check the page is visible in a vibe-station window, then retry"
                .to_string()
        }
        "INVALID_TARGET" => format!("invalid browser target ({status})"),
        other => other.to_string(),
    }
}

fn exit_code_for(status: u16) -> i32 {
    if status == 404 {
        2
    } else {
        1
    }
}

async fn post_target(body: CreateBrowserTargetRequest) -> Result<BrowserOpenAck, (String, i32)> {
    preflight().await;
    let result = daemon_post::<BrowserOpenAck, _>("/browser/targets", Some(&body))
        .await
        .map_err(|e| (e.to_string(), 1))?;
    match result {
        DaemonResult::Ok { data, .. } => Ok(data),
        DaemonResult::Err {
            status,
            error,
            message,
            ..
        } => Err((
            describe_error(status, &error, message.as_deref()),
            exit_code_for(status),
        )),
    }
}

async fn command_request(
    common: &BrowserCommonOptions,
    command: BrowserCommandKind,
) -> Result<BrowserCommandResponse, (String, i32)> {
    let (scope_kind, scope_id) = resolve_browser_scope(common, false).map_err(|e| (e, 1))?;
    if scope_kind.is_none() && common.target.is_none() {
        let message = if std::env::var_os("VST_VIBE").is_some() {
            "The in-app browser is not available in Vibe chats"
        } else {
            "Pass --worktree <id> or --project <id> (or run inside a vst agent session)"
        };
        return Err((message.to_string(), 1));
    }
    preflight().await;
    let body = BrowserCommandRequest {
        scope_kind,
        scope_id,
        target_id: common.target.clone(),
        command,
    };
    let result = daemon_post::<BrowserCommandResponse, _>("/browser/command", Some(&body))
        .await
        .map_err(|e| (e.to_string(), 1))?;
    match result {
        DaemonResult::Ok { data, .. } => Ok(data),
        DaemonResult::Err {
            status,
            error,
            message,
            ..
        } => Err((
            describe_error(status, &error, message.as_deref()),
            exit_code_for(status),
        )),
    }
}

fn render_response(
    resp: &BrowserCommandResponse,
    json: bool,
    output: Option<&str>,
) -> Result<(), (String, i32)> {
    if !resp.ok {
        return Err((
            resp.error
                .clone()
                .unwrap_or_else(|| "browser command failed".to_string()),
            1,
        ));
    }
    if json {
        if let Ok(s) = serde_json::to_string_pretty(resp) {
            println!("{s}");
        }
        return Ok(());
    }
    let Some(data) = &resp.data else {
        println!("ok");
        return Ok(());
    };
    let mut printed = false;
    if let Some(url) = &data.url {
        println!("{url}");
        printed = true;
    }
    if let Some(snapshot) = &data.snapshot {
        println!("{snapshot}");
        printed = true;
    }
    if let Some(path) = &data.screenshot_path {
        if let Some(out) = output {
            std::fs::copy(path, out).map_err(|e| (format!("could not write {out}: {e}"), 1))?;
            println!("{out}");
        } else {
            println!("{path}");
        }
        printed = true;
    }
    if let Some(logs) = &data.logs {
        for log in logs {
            println!("{:>4} {:<5} {}", log.seq, log.level, log.text);
        }
        printed = true;
    }
    if let Some(value) = &data.value {
        println!("{value}");
        printed = true;
    }
    if !printed {
        println!("ok");
    }
    Ok(())
}

/// `vst browser open`: a localhost URL, or a report file relative to the
/// current folder. Prints what was opened, never the listener URL or token.
async fn run_open(opts: &BrowserOptions) -> Result<(), (String, i32)> {
    let arg = opts.positional[0].clone();
    let (scope_kind, scope_id) = resolve_browser_scope(&opts.common, true).map_err(|e| (e, 1))?;
    let (Some(scope_kind), Some(scope_id)) = (scope_kind, scope_id) else {
        return Err(("Pass --worktree <id> or --project <id>".to_string(), 1));
    };
    let mut body = CreateBrowserTargetRequest {
        kind: BrowserTargetKind::Report,
        scope_kind,
        scope_id,
        path: None,
        path_kind: None,
        url: None,
        client_host: None,
        open: Some(true),
    };
    let opened = if looks_like_url(&arg) {
        let url = if arg.starts_with("http://") || arg.starts_with("https://") {
            arg
        } else {
            format!("http://{arg}")
        };
        body.kind = BrowserTargetKind::Dev;
        body.url = Some(url.clone());
        url
    } else {
        // The daemon makes a path inside the scope root relative to it.
        let cwd = std::env::current_dir().map_err(|e| (e.to_string(), 1))?;
        let path = absolute_path(&cwd, &arg);
        body.path = Some(path.clone());
        path
    };
    let info = post_target(body).await?;
    let queued = info.queued == Some(true);
    if opts.common.json {
        let mut summary = serde_json::json!({
            "kind": info.kind,
            "opened": opened,
            "queued": queued,
        });
        if let Some(id) = &info.target_id {
            summary["targetId"] = id.clone().into();
        }
        if let Some(warning) = &info.warning {
            summary["warning"] = warning.clone().into();
            eprintln!("Warning: {warning}");
        }
        if let Ok(s) = serde_json::to_string_pretty(&summary) {
            println!("{s}");
        }
        return Ok(());
    }
    println!("{opened}");
    if let Some(warning) = &info.warning {
        eprintln!("Warning: {warning}");
    }
    if queued {
        println!(
            "Queued: no vibe-station window is showing this worktree or project. \
             It opens when someone goes there."
        );
    }
    Ok(())
}

/// Run one `vst browser` subcommand.
pub async fn run_browser(subcommand: &str, args: &[String]) -> Result<(), (String, i32)> {
    let opts = parse_browser_options(subcommand, args).map_err(|e| (e, 1))?;
    match subcommand {
        "open" => run_open(&opts).await,
        "reload" => {
            let resp = command_request(&opts.common, BrowserCommandKind::Reload).await?;
            render_response(&resp, opts.common.json, None)
        }
        "back" => {
            let resp = command_request(&opts.common, BrowserCommandKind::Back).await?;
            render_response(&resp, opts.common.json, None)
        }
        "forward" => {
            let resp = command_request(&opts.common, BrowserCommandKind::Forward).await?;
            render_response(&resp, opts.common.json, None)
        }
        "url" => {
            let resp = command_request(&opts.common, BrowserCommandKind::Url).await?;
            render_response(&resp, opts.common.json, None)
        }
        "snapshot" => {
            let resp = command_request(
                &opts.common,
                BrowserCommandKind::Snapshot {
                    selector: opts.selector,
                },
            )
            .await?;
            render_response(&resp, opts.common.json, None)
        }
        "screenshot" => {
            let resp = command_request(
                &opts.common,
                BrowserCommandKind::Screenshot {
                    ref_id: opts.ref_id,
                    full: if opts.full { Some(true) } else { None },
                },
            )
            .await?;
            render_response(&resp, opts.common.json, opts.output.as_deref())
        }
        "console" => {
            let resp = command_request(
                &opts.common,
                BrowserCommandKind::Console {
                    level: opts.level,
                    since: opts.since,
                },
            )
            .await?;
            render_response(&resp, opts.common.json, None)
        }
        "click" => {
            let resp = command_request(
                &opts.common,
                BrowserCommandKind::Click {
                    ref_id: opts.ref_id.unwrap_or_default(),
                },
            )
            .await?;
            render_response(&resp, opts.common.json, None)
        }
        "fill" => {
            let resp = command_request(
                &opts.common,
                BrowserCommandKind::Fill {
                    ref_id: opts.ref_id.unwrap_or_default(),
                    text: opts.text.unwrap_or_default(),
                },
            )
            .await?;
            render_response(&resp, opts.common.json, None)
        }
        "press" => {
            let resp = command_request(
                &opts.common,
                BrowserCommandKind::Press {
                    key: opts.text.unwrap_or_default(),
                },
            )
            .await?;
            render_response(&resp, opts.common.json, None)
        }
        "scroll" => {
            let resp = command_request(
                &opts.common,
                BrowserCommandKind::Scroll {
                    ref_id: opts.ref_id,
                    dy: opts.dy,
                },
            )
            .await?;
            render_response(&resp, opts.common.json, None)
        }
        "wait" => {
            let resp = command_request(
                &opts.common,
                BrowserCommandKind::Wait {
                    text: opts.text,
                    selector: opts.selector,
                    url: opts.url,
                    timeout_ms: opts.timeout_ms,
                },
            )
            .await?;
            render_response(&resp, opts.common.json, None)
        }
        "eval" => {
            let resp = command_request(
                &opts.common,
                BrowserCommandKind::Eval {
                    js: opts.text.unwrap_or_default(),
                },
            )
            .await?;
            render_response(&resp, opts.common.json, None)
        }
        other => Err((format!("Unknown browser command: {other}"), 1)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn parses_click_with_scope_and_target_flags() {
        let o = parse_browser_options(
            "click",
            &s(&["e12", "--worktree=w1", "--target", "t1", "--json"]),
        )
        .unwrap();
        assert_eq!(o.ref_id.as_deref(), Some("e12"));
        assert_eq!(o.common.worktree.as_deref(), Some("w1"));
        assert_eq!(o.common.target.as_deref(), Some("t1"));
        assert!(o.common.json);
        assert!(parse_browser_options("click", &s(&[])).is_err());
    }

    #[test]
    fn parses_fill_press_scroll_wait_and_eval() {
        let fill = parse_browser_options("fill", &s(&["e2", "hello", "world"])).unwrap();
        assert_eq!(fill.ref_id.as_deref(), Some("e2"));
        assert_eq!(fill.text.as_deref(), Some("hello world"));

        let press = parse_browser_options("press", &s(&["Meta+A"])).unwrap();
        assert_eq!(press.text.as_deref(), Some("Meta+A"));

        let scroll = parse_browser_options("scroll", &s(&["250"])).unwrap();
        assert_eq!(scroll.dy, Some(250.0));
        assert_eq!(scroll.ref_id, None);
        let scroll_ref = parse_browser_options("scroll", &s(&["e4", "--dy", "-50"])).unwrap();
        assert_eq!(scroll_ref.ref_id.as_deref(), Some("e4"));
        assert_eq!(scroll_ref.dy, Some(-50.0));

        let wait = parse_browser_options(
            "wait",
            &s(&["--text", "Ready", "--timeout", "10s", "--selector", "#app"]),
        )
        .unwrap();
        assert_eq!(wait.text.as_deref(), Some("Ready"));
        assert_eq!(wait.selector.as_deref(), Some("#app"));
        assert_eq!(wait.timeout_ms, Some(10_000));
        assert!(parse_browser_options("wait", &s(&[])).is_err());

        let eval = parse_browser_options("eval", &s(&["document.title"])).unwrap();
        assert_eq!(eval.text.as_deref(), Some("document.title"));
    }

    #[test]
    fn negative_distances_and_literal_text_after_dashes() {
        let scroll = parse_browser_options("scroll", &s(&["-400"])).unwrap();
        assert_eq!((scroll.ref_id, scroll.dy), (None, Some(-400.0)));
        let scroll = parse_browser_options("scroll", &s(&["@e3", "-400"])).unwrap();
        assert_eq!(
            (scroll.ref_id.as_deref(), scroll.dy),
            (Some("@e3"), Some(-400.0))
        );
        let fill = parse_browser_options("fill", &s(&["@e3", "--", "-5", "--json"])).unwrap();
        assert_eq!(fill.text.as_deref(), Some("-5 --json"));
        assert!(!fill.common.json);
        let eval = parse_browser_options("eval", &s(&["--", "-1"])).unwrap();
        assert_eq!(eval.text.as_deref(), Some("-1"));
    }

    #[test]
    fn parses_screenshot_and_console_flags() {
        let shot =
            parse_browser_options("screenshot", &s(&["--ref", "e3", "--full", "-o", "x.png"]))
                .unwrap();
        assert_eq!(shot.ref_id.as_deref(), Some("e3"));
        assert!(shot.full);
        assert_eq!(shot.output.as_deref(), Some("x.png"));

        let con =
            parse_browser_options("console", &s(&["--level", "error", "--since", "7"])).unwrap();
        assert_eq!(con.level.as_deref(), Some("error"));
        assert_eq!(con.since, Some(7));
    }

    #[test]
    fn open_accepts_url_or_file_and_requires_one_path() {
        let o = parse_browser_options("open", &s(&["http://localhost:3000"])).unwrap();
        assert_eq!(o.positional, vec!["http://localhost:3000"]);
        assert!(looks_like_url("localhost:5173"));
        assert!(!looks_like_url("report.html"));
        assert!(parse_browser_options("open", &s(&[])).is_err());
    }

    #[test]
    fn url_takes_no_argument() {
        assert!(parse_browser_options("url", &s(&[])).is_ok());
        assert!(parse_browser_options("url", &s(&["http://localhost:3000/app"])).is_err());
    }

    #[test]
    fn duration_parser_handles_ms_s_and_plain_ms() {
        assert_eq!(parse_ms("10s").unwrap(), 10_000);
        assert_eq!(parse_ms("1500ms").unwrap(), 1500);
        assert_eq!(parse_ms("750").unwrap(), 750);
        assert!(parse_ms("soon").is_err());
    }
}
