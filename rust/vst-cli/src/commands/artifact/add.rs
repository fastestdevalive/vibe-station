//! `vst artifact add <path>... [--json]`
//! `vst artifact add <file> --assets <dir> [--json]`
//!
//! ONE `POST /artifacts` for all paths (one rate-limit token). With `--assets`
//! the directory is listed locally, the document is added, and the listed
//! files are sent to `POST /artifacts/assets` (the daemon applies rules 2–4).
//! The scope comes from `$VST_SPAWN_TOKEN` on the daemon side; paths are made
//! absolute against the current directory here.

use std::path::{Path, PathBuf};

use vst_types::rest::artifacts::{
    AddArtifactAssetsRequest, AddArtifactAssetsResponse, AddArtifactResult, AddArtifactsRequest,
    AddArtifactsResponse, ArtifactErrorCode,
};

use super::{describe_error_with, exit_code_for, parse_flags};
use crate::client::{daemon_post, DaemonResult};
use crate::env::get_vst_spawn_token;
use crate::preflight::preflight;

/// Mirrors `vst_artifacts::ARTIFACT_ASSETS_CAP` (CLI does not depend on the crate).
const MAX_ASSETS: usize = 1000;

#[derive(Clone, Debug, PartialEq)]
pub struct ArtifactAddOptions {
    pub paths: Vec<String>,
    pub json: bool,
    pub assets: Option<String>,
}

/// Pull `--assets <dir>` / `--assets=<dir>` out before `parse_flags` (which
/// does not know this flag).
fn split_assets_flag(args: &[String]) -> Result<(Vec<String>, Option<String>), String> {
    let mut rest = Vec::new();
    let mut assets: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let value = if arg == "--assets" {
            let v = args
                .get(i + 1)
                .ok_or_else(|| "--assets needs a directory".to_string())?;
            i += 2;
            Some(v.clone())
        } else if let Some(v) = arg.strip_prefix("--assets=") {
            i += 1;
            Some(v.to_string())
        } else {
            rest.push(arg.clone());
            i += 1;
            None
        };
        if let Some(v) = value {
            if v.is_empty() {
                return Err("--assets needs a directory".to_string());
            }
            if assets.replace(v).is_some() {
                return Err("--assets may only be given once".to_string());
            }
        }
    }
    Ok((rest, assets))
}

pub fn parse_artifact_add_options(args: &[String]) -> Result<ArtifactAddOptions, String> {
    let (rest, assets) = split_assets_flag(args)?;
    let f = parse_flags(&rest)?;
    if f.worktree.is_some() || f.project.is_some() || f.unpin {
        return Err(
            "Usage: vst artifact add <path>... [--assets <dir>] [--json] (the scope comes from the agent session)"
                .to_string(),
        );
    }
    if f.positional.is_empty() {
        return Err("Usage: vst artifact add <path>... [--assets <dir>] [--json]".to_string());
    }
    if assets.is_some() && f.positional.len() != 1 {
        return Err(
            "Usage: vst artifact add <file> --assets <dir> [--json] (exactly one document)"
                .to_string(),
        );
    }
    if f.positional.len() > 50 {
        return Err("At most 50 paths per `vst artifact add`".to_string());
    }
    Ok(ArtifactAddOptions {
        paths: f.positional,
        json: f.json,
        assets,
    })
}

/// Recursively list regular files under `dir` (sorted, absolute via `cwd`).
fn list_asset_files(cwd: &Path, dir: &str) -> Result<Vec<String>, String> {
    let dir_path = if Path::new(dir).is_absolute() {
        PathBuf::from(dir)
    } else {
        cwd.join(dir)
    };
    let meta = std::fs::metadata(&dir_path).map_err(|e| format!("{}: {e}", dir_path.display()))?;
    if !meta.is_dir() {
        return Err(format!("{}: not a directory", dir_path.display()));
    }
    let mut out = Vec::new();
    let mut stack = vec![dir_path];
    while let Some(cur) = stack.pop() {
        let entries = std::fs::read_dir(&cur).map_err(|e| format!("{}: {e}", cur.display()))?;
        let mut entries: Vec<_> = entries
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("{}: {e}", cur.display()))?;
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let ft = entry
                .file_type()
                .map_err(|e| format!("{}: {e}", path.display()))?;
            if ft.is_dir() {
                stack.push(path);
            } else if ft.is_file() || ft.is_symlink() {
                out.push(absolute_path(cwd, &path.to_string_lossy()));
            }
        }
    }
    out.sort();
    if out.len() > MAX_ASSETS {
        return Err(format!(
            "At most {MAX_ASSETS} asset files per `vst artifact add --assets`"
        ));
    }
    Ok(out)
}

/// Make `p` absolute against `cwd` (canonical when it exists, so a symlinked
/// spelling is recorded as the file it is).
pub fn absolute_path(cwd: &Path, p: &str) -> String {
    let joined: PathBuf = if Path::new(p).is_absolute() {
        PathBuf::from(p)
    } else {
        cwd.join(p)
    };
    std::fs::canonicalize(&joined)
        .unwrap_or(joined)
        .to_string_lossy()
        .to_string()
}

/// The folder of `doc` when `dir` is not inside it: assets are read relative to
/// the report's folder, so anything else could never load.
fn assets_outside(cwd: &Path, doc: &str, dir: &str) -> Option<String> {
    let folder = Path::new(doc).parent()?;
    let dir = absolute_path(cwd, dir);
    (!Path::new(&dir).starts_with(folder)).then(|| folder.to_string_lossy().into_owned())
}

fn assets_error(folder: &str) -> (String, i32) {
    (
        format!(
            "Assets must be inside the report's folder: {folder} (the report itself was added)"
        ),
        1,
    )
}

/// `added 3 assets (1 already added, 2 skipped)`, without the zero parts.
fn assets_summary(assets: &AddArtifactAssetsResponse) -> String {
    let parts: Vec<String> = [
        (assets.already_added, "already added"),
        (assets.skipped_denied, "skipped"),
    ]
    .iter()
    .filter(|(n, _)| *n > 0)
    .map(|(n, what)| format!("{n} {what}"))
    .collect();
    let detail = if parts.is_empty() {
        String::new()
    } else {
        format!(" ({})", parts.join(", "))
    };
    let s = if assets.added == 1 { "" } else { "s" };
    format!("added {} asset{s}{detail}", assets.added)
}

/// Human lines (stdout, stderr) and the exit code for a daemon response.
pub fn render_results(results: &[AddArtifactResult]) -> (Vec<String>, Vec<String>, i32) {
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut failed = 0;
    let mut not_found = 0;
    for r in results {
        match (&r.error, &r.artifact) {
            (Some(e), _) => {
                failed += 1;
                if e.code == ArtifactErrorCode::NotFound {
                    not_found += 1;
                }
                err.push(format!("error: {}: {}", r.path, e.message));
            }
            (None, Some(a)) => {
                out.push(format!("added {}", a.display_path));
                if r.outside_worktree == Some(true) {
                    out.push(format!(
                        "note: {} is outside the repo; it appears in the Artifacts tab (use Remove there to hide it)",
                        r.path
                    ));
                }
            }
            (None, None) => {
                failed += 1;
                err.push(format!("error: {}: no result", r.path));
            }
        }
    }
    let code = if failed == 0 {
        0
    } else if failed == not_found && failed == results.len() {
        2
    } else {
        1
    };
    (out, err, code)
}

pub async fn run_artifact_add(opts: ArtifactAddOptions) -> Result<(), (String, i32)> {
    let token = get_vst_spawn_token().ok_or_else(|| {
        (
            "run inside a vst agent session ($VST_SPAWN_TOKEN is not set)".to_string(),
            1,
        )
    })?;
    preflight().await;

    let cwd = std::env::current_dir().map_err(|e| (e.to_string(), 1))?;
    let asset_files = match &opts.assets {
        Some(dir) => Some(list_asset_files(&cwd, dir).map_err(|e| (e, 1))?),
        None => None,
    };
    let body = AddArtifactsRequest {
        spawn_token: token.clone(),
        paths: opts.paths.iter().map(|p| absolute_path(&cwd, p)).collect(),
    };
    let result = daemon_post::<AddArtifactsResponse, _>("/artifacts", Some(&body))
        .await
        .map_err(|e| (e.to_string(), 1))?;

    match result {
        DaemonResult::Ok { data, .. } => {
            let (out, err, code) = render_results(&data.results);
            let mut assets_response = None;
            if code == 0 {
                if let Some(asset_files) = asset_files {
                    let doc_path = data
                        .results
                        .first()
                        .and_then(|r| r.artifact.as_ref())
                        .map(|a| a.path.clone())
                        .unwrap_or_else(|| body.paths[0].clone());
                    if let Some(folder) = opts
                        .assets
                        .as_deref()
                        .and_then(|dir| assets_outside(&cwd, &doc_path, dir))
                    {
                        out.iter().for_each(|l| println!("{l}"));
                        return Err(assets_error(&folder));
                    }
                    if asset_files.is_empty() {
                        out.iter().for_each(|l| println!("{l}"));
                        let dir = opts.assets.as_deref().unwrap_or_default();
                        return Err((format!("No files found in {dir}"), 1));
                    }
                    let assets_body = AddArtifactAssetsRequest {
                        spawn_token: token,
                        artifact_path: doc_path,
                        asset_paths: asset_files,
                    };
                    let assets_result = daemon_post::<AddArtifactAssetsResponse, _>(
                        "/artifacts/assets",
                        Some(&assets_body),
                    )
                    .await
                    .map_err(|e| (e.to_string(), 1))?;
                    match assets_result {
                        DaemonResult::Ok { data, .. } => {
                            let recorded = data.added + data.already_added > 0;
                            let over_limit = (data.over_limit > 0).then(|| {
                                format!(
                                    "{} files left out: a report can have {MAX_ASSETS} assets",
                                    data.over_limit
                                )
                            });
                            if !recorded {
                                out.iter().for_each(|l| println!("{l}"));
                                let message = over_limit.unwrap_or_else(|| {
                                    let dir = opts.assets.as_deref().unwrap_or_default();
                                    format!(
                                        "No files in {dir} can be added: hidden files, \
                                         credentials and file types a page cannot load are skipped"
                                    )
                                });
                                return Err((message, 1));
                            }
                            if let Some(line) = over_limit {
                                eprintln!("{line}");
                            }
                            assets_response = Some(data);
                        }
                        DaemonResult::Err {
                            status,
                            error,
                            message,
                            ..
                        } => {
                            err.iter().for_each(|l| eprintln!("{l}"));
                            return Err((
                                describe_error_with(&error, message.as_deref()),
                                exit_code_for(status),
                            ));
                        }
                    }
                }
            }
            if opts.json {
                match &assets_response {
                    Some(assets) => {
                        if let Ok(s) = serde_json::to_string_pretty(&serde_json::json!({
                            "results": data.results,
                            "assets": assets,
                        })) {
                            println!("{s}");
                        }
                    }
                    None => {
                        if let Ok(s) = serde_json::to_string_pretty(&data) {
                            println!("{s}");
                        }
                    }
                }
            } else {
                out.iter().for_each(|l| println!("{l}"));
                if let Some(assets) = &assets_response {
                    println!("{}", assets_summary(assets));
                }
            }
            err.iter().for_each(|l| eprintln!("{l}"));
            if code == 0 {
                Ok(())
            } else {
                // Per-path errors are already printed; exit without a 2nd line.
                Err((String::new(), code))
            }
        }
        DaemonResult::Err {
            status,
            error,
            message,
            ..
        } => Err((
            describe_error_with(&error, message.as_deref()),
            exit_code_for(status),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vst_types::rest::artifacts::ArtifactPathError;

    fn failure(path: &str, code: ArtifactErrorCode) -> AddArtifactResult {
        AddArtifactResult {
            path: path.into(),
            artifact: None,
            outside_worktree: None,
            error: Some(ArtifactPathError {
                code,
                message: "m".into(),
            }),
        }
    }

    #[test]
    fn parse_requires_paths_and_rejects_scope_flags() {
        assert!(parse_artifact_add_options(&[]).is_err());
        assert!(parse_artifact_add_options(&["--worktree=w".into(), "a".into()]).is_err());
        let o = parse_artifact_add_options(&["a".into(), "b".into(), "--json".into()]).unwrap();
        assert_eq!(o.paths, vec!["a", "b"]);
        assert!(o.json);
        assert_eq!(o.assets, None);
    }

    #[test]
    fn parse_assets_flag_forms_and_requires_one_document() {
        let o =
            parse_artifact_add_options(&["report.html".into(), "--assets".into(), "dir".into()])
                .unwrap();
        assert_eq!(o.paths, vec!["report.html"]);
        assert_eq!(o.assets.as_deref(), Some("dir"));
        let o = parse_artifact_add_options(&["--assets=dir".into(), "report.html".into()]).unwrap();
        assert_eq!(o.assets.as_deref(), Some("dir"));
        assert!(parse_artifact_add_options(&[
            "a.html".into(),
            "b.html".into(),
            "--assets".into(),
            "dir".into()
        ])
        .is_err());
        assert!(parse_artifact_add_options(&["a.html".into(), "--assets".into()]).is_err());
    }

    #[test]
    fn list_asset_files_walks_subdirectories_sorted() {
        let t = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(t.path().join("assets/img")).unwrap();
        std::fs::write(t.path().join("assets/b.css"), "b").unwrap();
        std::fs::write(t.path().join("assets/img/a.png"), "a").unwrap();
        let files = list_asset_files(t.path(), "assets").unwrap();
        assert_eq!(files.len(), 2);
        assert!(files[0].ends_with("assets/b.css"));
        assert!(files[1].ends_with("assets/img/a.png"));
        assert!(list_asset_files(t.path(), "missing").is_err());
    }

    #[test]
    fn relative_paths_become_absolute() {
        let t = tempfile::tempdir().unwrap();
        std::fs::write(t.path().join("a.md"), "x").unwrap();
        let abs = absolute_path(t.path(), "a.md");
        assert!(Path::new(&abs).is_absolute());
        assert!(abs.ends_with("a.md"));
        // a missing file keeps the joined absolute path (the daemon answers NOT_FOUND)
        let missing = absolute_path(t.path(), "nope.md");
        assert!(Path::new(&missing).is_absolute() && missing.ends_with("nope.md"));
    }

    #[test]
    fn exit_codes_follow_the_contract() {
        assert_eq!(render_results(&[]).2, 0);
        let all_missing = [failure("/a", ArtifactErrorCode::NotFound)];
        assert_eq!(render_results(&all_missing).2, 2);
        let denied = [failure("/a", ArtifactErrorCode::ArtifactDenied)];
        assert_eq!(render_results(&denied).2, 1);
        let ineligible = [failure("/a", ArtifactErrorCode::ArtifactIneligible)];
        assert_eq!(render_results(&ineligible).2, 1);
        let mixed = [
            failure("/a", ArtifactErrorCode::NotFound),
            failure("/b", ArtifactErrorCode::ArtifactDenied),
        ];
        assert_eq!(render_results(&mixed).2, 1);
    }
}
