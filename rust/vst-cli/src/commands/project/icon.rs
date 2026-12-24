//! `vst project icon <project> (<path> | --placeholder <glyph>) [--if-unset] [--json]`

use std::path::{Component, Path, PathBuf};
use std::process::Command;

use vst_types::rest::projects::{PatchProjectResult, PostProjectIconBody};
use vst_types::rest::shared::Project;

use crate::client::{daemon_get, daemon_post, DaemonResult};
use crate::output::print_json;
use crate::preflight::preflight;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProjectIconOptions {
    pub project: String,
    pub path: Option<String>,
    pub placeholder: Option<String>,
    pub if_unset: bool,
    pub json: bool,
}

pub fn parse_project_icon_options(args: &[String]) -> Result<ProjectIconOptions, String> {
    let mut opts = ProjectIconOptions::default();
    let mut positional = Vec::new();
    let mut i = 0;

    while i < args.len() {
        let arg = &args[i];
        match arg.as_str() {
            "--if-unset" => opts.if_unset = true,
            "--json" => opts.json = true,
            "--placeholder" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "--placeholder requires a glyph value".to_string())?;
                opts.placeholder = Some(val.clone());
            }
            s if s.starts_with("--placeholder=") => {
                let val = &s["--placeholder=".len()..];
                if val.is_empty() {
                    return Err("--placeholder requires a non-empty glyph value".to_string());
                }
                opts.placeholder = Some(val.to_string());
            }
            other if other.starts_with('-') => {
                return Err(format!("Unknown option: {other}"));
            }
            other => positional.push(other.to_string()),
        }
        i += 1;
    }

    if positional.is_empty() {
        return Err(
            "Usage: vst project icon <project> (<path> | --placeholder <glyph>) [--if-unset]"
                .to_string(),
        );
    }
    if positional.len() > 2 {
        return Err(format!("Unexpected argument: {}", positional[2]));
    }

    opts.project = positional[0].clone();
    opts.path = positional.get(1).cloned();

    match (&opts.path, &opts.placeholder) {
        (Some(_), Some(_)) => {
            return Err("Specify either <path> or --placeholder <glyph>, not both".to_string());
        }
        (None, None) => {
            return Err("Specify either <path> or --placeholder <glyph>".to_string());
        }
        _ => {}
    }

    Ok(opts)
}

fn to_forward_slash_rel(rel: &Path) -> String {
    rel.components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Convert `raw` (relative to `cwd`, or absolute) into a project-root-relative
/// path when possible: first checks `project_root`, then falls back to the
/// enclosing git worktree's `--show-toplevel` so an agent running inside a
/// worktree can pass a checkout-relative path.
pub fn resolve_project_relative_icon_path(
    raw: &str,
    cwd: &Path,
    project_root: Option<&Path>,
) -> String {
    let candidate = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        cwd.join(raw)
    };

    if let Ok(canon_file) = std::fs::canonicalize(&candidate) {
        if let Some(root) = project_root {
            if let Ok(canon_root) = std::fs::canonicalize(root) {
                if let Ok(rel) = canon_file.strip_prefix(&canon_root) {
                    let s = to_forward_slash_rel(rel);
                    if !s.is_empty() {
                        return s;
                    }
                }
            }
        }
        if let Some(parent) = canon_file.parent() {
            if let Ok(out) = Command::new("git")
                .args(["rev-parse", "--show-toplevel"])
                .current_dir(parent)
                .output()
            {
                if out.status.success() {
                    let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if let Ok(canon_top) = std::fs::canonicalize(top) {
                        if let Ok(rel) = canon_file.strip_prefix(&canon_top) {
                            let s = to_forward_slash_rel(rel);
                            if !s.is_empty() {
                                return s;
                            }
                        }
                    }
                }
            }
        }
    }

    raw.to_string()
}

pub async fn run_project_icon(opts: ProjectIconOptions) -> Result<(), (String, i32)> {
    preflight().await;

    let resolved_path = if let Some(raw) = opts.path {
        let project_res = daemon_get::<Project>(&format!("/projects/{}", opts.project))
            .await
            .map_err(|e| (e.to_string(), 1))?;
        let project = match project_res {
            DaemonResult::Ok { data, .. } => data,
            DaemonResult::Err { status, error, .. } => {
                let code = if status == 404 { 2 } else { 1 };
                return Err((error, code));
            }
        };
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from(&project.path));
        Some(resolve_project_relative_icon_path(
            &raw,
            &cwd,
            Some(Path::new(&project.path)),
        ))
    } else {
        None
    };

    let body = PostProjectIconBody {
        path: resolved_path,
        placeholder: opts.placeholder,
        if_unset: opts.if_unset,
    };

    let result = daemon_post::<PatchProjectResult, _>(
        &format!("/projects/{}/icon", opts.project),
        Some(&body),
    )
    .await
    .map_err(|e| (e.to_string(), 1))?;

    match result {
        DaemonResult::Ok { data, .. } => {
            if opts.json {
                print_json(&data);
            } else if let Some(icon) = data.project.icon.as_deref() {
                println!("Set {} icon to {}", data.project.id, icon);
            } else if let Some(ph) = data.project.icon_placeholder.as_deref() {
                println!("Set {} icon placeholder to {}", data.project.id, ph);
            }
            Ok(())
        }
        DaemonResult::Err { status, error, .. } => {
            let code = match status {
                404 => 2,
                409 => 3,
                _ => 1,
            };
            Err((error, code))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_project_relative_icon_path_handles_subfolder_cwd() {
        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("proj");
        let sub = proj.join("apps/web");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("favicon.svg"), b"<svg/>").unwrap();

        let rel = resolve_project_relative_icon_path("favicon.svg", &sub, Some(&proj));
        assert_eq!(rel, "apps/web/favicon.svg");

        let abs = resolve_project_relative_icon_path(
            sub.join("favicon.svg").to_str().unwrap(),
            &sub,
            Some(&proj),
        );
        assert_eq!(abs, "apps/web/favicon.svg");
    }
}
