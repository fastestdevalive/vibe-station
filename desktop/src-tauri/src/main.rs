// Prevents a console window from appearing on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod daemon;
mod tray;

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;

use tauri::webview::{DownloadEvent, NewWindowFeatures, NewWindowResponse};
use tauri::{Manager, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_shell::ShellExt;

/// Dev server port; must match `build.devUrl` in `tauri.conf.json`.
const DEV_SERVER_PORT: u16 = 5180;

/// localhost is internal only for the dev server origin; in-app links are intercepted in JS (web-ui/src/lib/links)
fn is_internal_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        // `data:` is for iframes inside a page; WebKit itself refuses a page's top-level
        // navigation to it, and the handler cannot tell the two apart.
        "tauri" | "about" | "blob" | "data" => true,
        "http" | "https" => {
            let host = url.host_str();
            host == Some("tauri.localhost")
                || (cfg!(debug_assertions) && url.scheme() == "http" && host == Some("localhost") && url.port() == Some(DEV_SERVER_PORT))
        }
        _ => false,
    }
}

fn is_allowed_external_scheme(s: &str) -> bool {
    matches!(s, "http" | "https" | "mailto" | "tel")
}

#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let parsed = tauri::Url::parse(&url).map_err(|e| e.to_string())?;
    if !is_allowed_external_scheme(parsed.scheme()) {
        return Err(format!("scheme not allowed: {}", parsed.scheme()));
    }
    #[allow(deprecated)]
    app.shell().open(parsed.to_string(), None).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .invoke_handler(tauri::generate_handler![
            open_project_window,
            open_space_window,
            open_external
        ])
        .setup(|app| {
            let app_handle = app.handle().clone();

            let vst_bin: PathBuf = app_handle
                .path()
                .resource_dir()
                .ok()
                .map(|dir| {
                    let name = if cfg!(target_os = "windows") { "vst.exe" } else { "vst" };
                    let p = dir.join(name);
                    if p.exists() { p } else { PathBuf::from("vst") }
                })
                .unwrap_or_else(|| PathBuf::from("vst"));

            // In dev mode the daemon starts via beforeDevCommand concurrently with
            // Vite; Tauri opens the window as soon as Vite is ready, which can race
            // the daemon's startup. Retry for up to 30s so the desktop self-heals
            // instead of immediately falling through to the (stub) sidecar path.
            #[cfg(debug_assertions)]
            let detect_result = {
                let mut found = daemon::detect_running_daemon();
                if found.is_none() {
                    println!("[vst] daemon not in config.json yet — waiting up to 30s...");
                    let deadline = std::time::Instant::now()
                        + std::time::Duration::from_secs(30);
                    while found.is_none() && std::time::Instant::now() < deadline {
                        std::thread::sleep(std::time::Duration::from_millis(500));
                        found = daemon::detect_running_daemon();
                    }
                }
                found
            };
            #[cfg(not(debug_assertions))]
            let detect_result = daemon::detect_running_daemon();

            let daemon_info = match detect_result {
                Some(info) => {
                    println!("[vst] found running daemon on port {}", info.port);
                    info
                }
                None => {
                    println!("[vst] no running daemon — spawning sidecar...");
                    match daemon::spawn_daemon(&app_handle, &vst_bin) {
                        Ok(info) => {
                            println!("[vst] daemon ready on port {}", info.port);
                            info
                        }
                        Err(e) => {
                            #[cfg(debug_assertions)]
                            panic!("[vst] daemon not found — is beforeDevCommand running? error: {e}");
                            #[cfg(not(debug_assertions))]
                            {
                                eprintln!("[vst] failed to start daemon: {e}");
                                let conf = app.config().app.windows.first().cloned()
                                    .ok_or("no window config found")?;
                                let escaped_err = e.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
                                let error_html = format!(
                                    r#"<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Vibe Station - Error</title>
<style>
body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background: #0f141c; color: #e6edf3; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; }}
.box {{ background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 28px; max-width: 520px; width: 100%; box-shadow: 0 8px 24px rgba(0,0,0,0.4); }}
h2 {{ color: #f85149; margin-top: 0; font-size: 18px; }}
p {{ font-size: 14px; color: #8b949e; line-height: 1.5; }}
pre {{ background: #0d1117; padding: 12px; border-radius: 6px; overflow-x: auto; color: #c9d1d9; font-size: 12px; border: 1px solid #21262d; }}
</style>
</head>
<body>
<div class="box">
<h2>Failed to start daemon</h2>
<p>Vibe Station could not start or connect to the daemon. Authentication token could not be established.</p>
<pre>{}</pre>
</div>
</body>
</html>"#,
                                    escaped_err
                                );
                                let encoded = percent_encoding::percent_encode(
                                    error_html.as_bytes(),
                                    percent_encoding::NON_ALPHANUMERIC,
                                );
                                let data_url = format!("data:text/html;charset=utf-8,{encoded}");
                                let parsed_url: url::Url = data_url.parse().map_err(|err| format!("invalid data url: {err}"))?;
                                WebviewWindowBuilder::new(app.handle(), "main", tauri::WebviewUrl::External(parsed_url))
                                    .title("Vibe Station - Error")
                                    .inner_size(conf.width, conf.height)
                                    .build()?;
                                tray::build_tray(&app_handle)?;
                                return Ok(());
                            }
                        }
                    }
                }
            };

            // Store daemon info in app state for future invoke commands.
            app.manage(daemon_info.clone());

            // Build the "main" window from its config entry and attach the
            // initialization script. The script runs after the JS global object
            // is created but before any page script — the only race-free way to
            // guarantee __VST_TOKEN__ is present when useAuth reads it.
            // "create": false in tauri.conf.json prevents the auto-creation that
            // would otherwise happen before setup() runs.
            // Loop-prevention guard 1 (Decision 4): the "main" window is the
            // ONLY one that ever spawns a new window on a navigate event, so it
            // injects its own label "main" (never the project-* label a spawned
            // window would carry).
            let script = build_init_script(daemon_info.port, &daemon_info.token, detect_os_name(), "main");
            let conf = app.config().app.windows.first().cloned()
                .ok_or("no window config found")?;
            WebviewWindowBuilder::from_config(app.handle(), &conf)?
                .initialization_script(&script)
                .on_navigation(external_nav_handler(app_handle.clone()))
                .on_new_window(external_new_window_handler(app_handle.clone()))
                .on_download(on_download)
                .build()?;

            tray::build_tray(&app_handle)?;

            Ok(())
        })
        .on_window_event(|win, event| {
            // Hide instead of close when the user clicks the ✕ button —
            // but only for the main window; secondary windows should close normally.
            if win.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = win.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running vibe-station desktop");
}

/// Returns the OS name string used to set `data-tauri-os` on the document.
///
/// Extracted from the inline block that setup() used to hold so that
/// `open_project_window()` computes the same value for spawned windows —
/// both the main window and every project-* window must set data-tauri-os
/// identically, or theme/CSS that keys off it breaks in the new window.
fn detect_os_name() -> &'static str {
    if cfg!(target_os = "macos") { "macos" }
    else if cfg!(target_os = "linux") { "linux" }
    else { "windows" }
}

/// Navigation handler shared by every window (main or project-*): internal
/// URLs navigate the webview; everything else opens in the OS shell so the
/// app doesn't effectively become a browser.
///
/// `+ Send + 'static` is required by `WebviewWindowBuilder::on_navigation`'s
/// bound — the webview may invoke the callback from a different thread.
fn external_nav_handler(handle: tauri::AppHandle) -> impl Fn(&tauri::Url) -> bool + Send + 'static {
    move |url: &tauri::Url| {
        if is_internal_url(url) {
            return true;
        }
        // wry calls on_navigation for subframes too and passes only the URL.
        // http(s) must navigate in place so embeds (maps, videos) and our
        // localhost listener iframes can load; frame-src still confines them.
        if matches!(url.scheme(), "http" | "https") {
            return true;
        }
        open_url_in_shell(&handle, url);
        false
    }
}

/// Opens allowed at once, and the refill rate, for shell opens started by page content.
const OPEN_BURST: f64 = 3.0;
const OPEN_REFILL_PER_SEC: f64 = 1.0;

/// Token bucket. wry gives no user-gesture flag, so this limits a flood; it cannot prove a click.
struct OpenLimiter {
    tokens: f64,
    last: Option<Instant>,
}

impl OpenLimiter {
    const fn new() -> Self {
        Self {
            tokens: OPEN_BURST,
            last: None,
        }
    }

    fn allow(&mut self, now: Instant) -> bool {
        if let Some(last) = self.last {
            let elapsed = now.saturating_duration_since(last).as_secs_f64();
            self.tokens = (self.tokens + elapsed * OPEN_REFILL_PER_SEC).min(OPEN_BURST);
        }
        self.last = Some(now);
        if self.tokens < 1.0 {
            return false;
        }
        self.tokens -= 1.0;
        true
    }
}

/// One limiter for every window.
static OPEN_LIMITER: Mutex<OpenLimiter> = Mutex::new(OpenLimiter::new());

/// Open an external URL in the OS shell on behalf of page content: allowlisted schemes,
/// only while an app window is focused, and rate limited.
#[allow(deprecated)]
fn open_url_in_shell(handle: &tauri::AppHandle, url: &tauri::Url) {
    if !is_allowed_external_scheme(url.scheme()) {
        return;
    }
    let focused = handle
        .webview_windows()
        .values()
        .any(|window| window.is_focused().unwrap_or(false));
    // A poisoned limiter only means a panic elsewhere; its counters stay usable.
    let allowed = focused
        && OPEN_LIMITER
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .allow(Instant::now());
    if !allowed {
        // No URL: it can carry page data.
        eprintln!("[vst] dropped an external open (window not focused, or too many at once)");
        return;
    }
    let url_str = url.to_string();
    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = handle.shell().open(url_str, None);
    });
}

/// `window.open` / `target="_blank"`: open the target externally and never
/// create a Tauri window for it.
fn external_new_window_handler(
    handle: tauri::AppHandle,
) -> impl Fn(tauri::Url, NewWindowFeatures) -> NewWindowResponse<tauri::Wry> + Send + 'static {
    move |url: tauri::Url, _features: NewWindowFeatures| {
        open_url_in_shell(&handle, &url);
        NewWindowResponse::Deny
    }
}

/// Derive a safe download file name from the URL path.
fn download_file_name(url: &tauri::Url) -> String {
    let raw = url
        .path_segments()
        .and_then(|segments| segments.rev().find(|s| !s.is_empty()))
        .unwrap_or("download");
    let decoded = percent_encoding::percent_decode_str(raw).decode_utf8_lossy();
    let name: String = decoded
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\') {
                '_'
            } else {
                c
            }
        })
        .collect();
    if name.is_empty() || name == "." || name == ".." {
        "download".to_string()
    } else {
        name
    }
}

/// Ensure a requested download lands in the user's Downloads directory,
/// keeping wry's suggested file name when it already points there.
fn ensure_downloads_destination(url: &tauri::Url, destination: &mut std::path::PathBuf) {
    let Some(dir) =
        dirs_next::download_dir().or_else(|| dirs_next::home_dir().map(|h| h.join("Downloads")))
    else {
        return;
    };
    if destination.is_absolute() && destination.parent() == Some(dir.as_path()) {
        return;
    }
    let _ = std::fs::create_dir_all(&dir);
    let name = destination
        .file_name()
        .filter(|n| !n.is_empty())
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| std::ffi::OsString::from(download_file_name(url)));
    let mut candidate = dir.join(name);
    if candidate.exists() {
        let stem = candidate
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "download".to_string());
        let ext = candidate
            .extension()
            .map(|e| format!(".{}", e.to_string_lossy()))
            .unwrap_or_default();
        let mut counter = 1u32;
        loop {
            let next = dir.join(format!("{stem} ({counter}){ext}"));
            if !next.exists() {
                candidate = next;
                break;
            }
            counter += 1;
        }
    }
    *destination = candidate;
}

/// Download handler attached to every webview window: allow downloads and
/// save them under Downloads.
fn on_download(_webview: tauri::Webview<tauri::Wry>, event: DownloadEvent<'_>) -> bool {
    if let DownloadEvent::Requested { url, destination } = event {
        ensure_downloads_destination(&url, destination);
    }
    true
}

/// Focus an existing window by label if open, otherwise spawn a new OS window
/// at `app_url` (e.g. `index.html?openProject=...`).
///
/// An existing window never reloads `app_url`, so `target` (if any) is handed to
/// that one window as a `vst:open-target` DOM event (handled in web-ui/src/App.tsx).
fn focus_or_spawn_window(
    app: &tauri::AppHandle,
    daemon: &daemon::DaemonInfo,
    label: String,
    app_url: String,
    target: Option<serde_json::Value>,
) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        existing.set_focus().map_err(|e| e.to_string())?;
        if let Some(target) = target {
            // `target` is serialized JSON, so its strings cannot break out of the script.
            existing
                .eval(format!(
                    "window.dispatchEvent(new CustomEvent('vst:open-target',{{detail:{target}}}))"
                ))
                .map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    let script = build_init_script(daemon.port, &daemon.token, detect_os_name(), &label);
    let nav_handle = app.clone();
    let new_window_handle = app.clone();
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        tauri::WebviewUrl::App(app_url.into()),
    )
    .initialization_script(&script)
    .title("vibe-station")
    .inner_size(1400.0, 900.0)
    .min_inner_size(700.0, 500.0)
    .on_navigation(external_nav_handler(nav_handle))
    .on_new_window(external_new_window_handler(new_window_handle))
    .on_download(on_download);
    // Mirror the "main" window's overlay title bar from tauri.conf.json —
    // without it the web content starts below a native title bar and the
    // traffic lights get their own strip instead of overlapping the top bar.
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(14.0, 16.0));
    builder.build().map_err(|e| e.to_string())?;
    Ok(())
}

/// Focus an existing `project-<id>` window or spawn a new one with the full target URL.
#[tauri::command]
async fn open_project_window(
    app: tauri::AppHandle,
    daemon: tauri::State<'_, daemon::DaemonInfo>,
    project_id: String,
    worktree_id: Option<String>,
    dir: Option<String>,
) -> Result<(), String> {
    let label = format!("project-{project_id}");
    let mut url = tauri::Url::parse("http://localhost/index.html").map_err(|e| e.to_string())?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("openProject", &project_id);
        if let Some(ref wt) = worktree_id {
            if !wt.is_empty() {
                q.append_pair("worktreeId", wt);
            }
        }
        if let Some(ref d) = dir {
            if !d.is_empty() {
                q.append_pair("dir", d);
            }
        }
    }
    let app_url = format!("index.html?{}", url.query().unwrap_or_default());
    let target = serde_json::json!({ "projectId": project_id, "worktreeId": worktree_id, "dir": dir });
    focus_or_spawn_window(&app, &daemon, label, app_url, Some(target))
}

/// Focus an existing `space-<id>` window or spawn a new one pointed at `?openSpace=<id>`.
#[tauri::command]
async fn open_space_window(
    app: tauri::AppHandle,
    daemon: tauri::State<'_, daemon::DaemonInfo>,
    space_id: String,
) -> Result<(), String> {
    let label = format!("space-{space_id}");
    let mut url = tauri::Url::parse("http://localhost/index.html").map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("openSpace", &space_id);
    let app_url = format!("index.html?{}", url.query().unwrap_or_default());
    focus_or_spawn_window(&app, &daemon, label, app_url, None)
}

/// Returns the JS initialization script injected into every new window.
///
/// Uses serde_json::to_string for safe token quoting (handles any chars the
/// token might contain). The IIFE sets data-tauri-os after DOMContentLoaded
/// because the init script runs before document.body exists.
///
/// NOTE: __VST_PORT__ is read by baseUrl() in web-ui/src/api/client.ts to
/// build an absolute daemon URL when running inside the Tauri shell.
///
/// `label` is the Tauri window label, injected as `window.__VST_WINDOW_LABEL__`
/// (loop-prevention guard 1, Decision 4) — web-ui/src/App.tsx reads it to know
/// whether IT is the "main" window that may spawn a new window on a navigate
/// event.
///
/// External `target="_blank"` links are NOT intercepted here: tauri-plugin-shell
/// injects its own click handler that already calls `plugin:shell|open`. A second
/// handler here opened every link twice (a "Download .dmg" click downloaded the
/// file twice). Every window that shows links needs `shell:allow-open` in
/// `capabilities/` for the plugin's handler to work.
fn build_init_script(port: u16, token: &str, os_name: &str, label: &str) -> String {
    let token_json = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".to_string());
    let label_json = serde_json::to_string(label).unwrap_or_else(|_| "\"\"".to_string());
    // The token is only handed to the app's own origin (Tauri's custom
    // protocol or the Vite dev server in debug builds). Subframes on a
    // listener origin never receive it even if a webview ever runs the init
    // script there.
    let dev_origin = if cfg!(debug_assertions) {
        format!(
            " || (loc.protocol === 'http:' && loc.hostname === 'localhost' && loc.port === '{DEV_SERVER_PORT}')"
        )
    } else {
        String::new()
    };
    format!(
        "window.__VST_PORT__ = {port};\
         (function() {{\
           var loc = window.location;\
           var appOrigin = (loc.protocol === 'tauri:' && loc.hostname === 'localhost')\
             || loc.hostname === 'tauri.localhost'{dev_origin};\
           if (appOrigin) {{\
             window.__VST_TOKEN__ = {token_json};\
             window.__VST_WINDOW_LABEL__ = {label_json};\
           }}\
         }})();\
         (function() {{\
           function tag() {{ document.body && document.body.setAttribute('data-tauri-os', '{os_name}'); }}\
           if (document.readyState === 'loading') {{\
             document.addEventListener('DOMContentLoaded', tag);\
           }} else {{\
             tag();\
           }}\
         }})();"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_allowed_external_scheme() {
        for s in &["http", "https", "mailto", "tel"] {
            assert!(is_allowed_external_scheme(s), "expected {s} to be allowed");
        }
        for s in &["javascript", "file", "vst", "data", "ftp", ""] {
            assert!(!is_allowed_external_scheme(s), "expected {s} to be disallowed");
        }
    }

    #[test]
    fn open_limiter_allows_a_burst_then_one_per_second() {
        let start = Instant::now();
        let mut limiter = OpenLimiter::new();
        let allowed = (0..50).filter(|_| limiter.allow(start)).count();
        assert_eq!(allowed, 3);
        let later = start + std::time::Duration::from_millis(1100);
        assert!(limiter.allow(later));
        assert!(!limiter.allow(later));
        let idle = later + std::time::Duration::from_secs(60);
        assert_eq!((0..50).filter(|_| limiter.allow(idle)).count(), 3);
    }

    #[test]
    fn build_init_script_guards_token_to_app_origin() {
        let script = build_init_script(7421, "tok\"en", "macos", "main");
        assert!(script.contains("window.__VST_PORT__ = 7421;"));
        assert!(script.contains("window.__VST_TOKEN__ = \"tok\\\"en\";"));
        assert!(script.contains("window.__VST_WINDOW_LABEL__ = \"main\";"));
        assert!(script.contains("appOrigin"));
        let guard_pos = script.find("appOrigin =").unwrap();
        let token_pos = script.find("window.__VST_TOKEN__").unwrap();
        assert!(
            guard_pos < token_pos,
            "token assignment must be inside the origin guard"
        );
        assert!(script.contains("loc.protocol === 'tauri:'"));
        assert!(script.contains("loc.hostname === 'tauri.localhost'"));
        #[cfg(debug_assertions)]
        assert!(script.contains("localhost") && script.contains("5180"));
    }

    #[test]
    fn download_file_name_sanitizes_url_paths() {
        let url = tauri::Url::parse("http://127.0.0.1:7421/tok/report%20final.pdf?x=1").unwrap();
        assert_eq!(download_file_name(&url), "report final.pdf");
        let url = tauri::Url::parse("http://127.0.0.1:7421/").unwrap();
        assert_eq!(download_file_name(&url), "download");
    }

    #[test]
    fn test_is_internal_url() {
        let internal = &[
            "tauri://localhost",
            "http://tauri.localhost/",
            "https://tauri.localhost/",
            "about:blank",
            "data:text/html,hi",
        ];
        for u in internal {
            let parsed = tauri::Url::parse(u).unwrap();
            assert!(is_internal_url(&parsed), "expected {u} to be internal");
        }

        let external = &[
            "http://localhost:3000/",
            "http://127.0.0.1:5180/",
            "https://example.com/",
        ];
        for u in external {
            let parsed = tauri::Url::parse(u).unwrap();
            assert!(!is_internal_url(&parsed), "expected {u} to be external");
        }

        #[cfg(debug_assertions)]
        {
            let dev_url = tauri::Url::parse("http://localhost:5180/").unwrap();
            assert!(is_internal_url(&dev_url));
        }
    }
}
