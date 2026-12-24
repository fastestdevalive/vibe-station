// Prevents a console window from appearing on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod daemon;
mod tray;

use std::path::PathBuf;

use tauri::{Manager, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_shell::ShellExt;

/// Dev server port; must match `build.devUrl` in `tauri.conf.json`.
const DEV_SERVER_PORT: u16 = 5180;

/// localhost is internal only for the dev server origin; in-app links are intercepted in JS (web-ui/src/lib/links)
fn is_internal_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "about" | "blob" => true,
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
        let url_str = url.to_string();
        let handle = handle.clone();
        tauri::async_runtime::spawn(async move {
            let _ = handle.shell().open(url_str, None);
        });
        false
    }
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
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        tauri::WebviewUrl::App(app_url.into()),
    )
    .initialization_script(&script)
    .title("vibe-station")
    .inner_size(1400.0, 900.0)
    .min_inner_size(700.0, 500.0)
    .on_navigation(external_nav_handler(nav_handle));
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
    format!(
        "window.__VST_PORT__ = {port};\
         window.__VST_TOKEN__ = {token_json};\
         window.__VST_WINDOW_LABEL__ = {label_json};\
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
    fn test_is_internal_url() {
        let internal = &[
            "tauri://localhost",
            "http://tauri.localhost/",
            "https://tauri.localhost/",
            "about:blank",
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
