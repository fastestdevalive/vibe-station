//! `vst vibe ls|create|rename|icon|rm|edit`

use serde::Deserialize;
use vst_types::domain::CliId;
use vst_types::rest::vibes::{
    CreateVibeBody, PatchVibeBody, PutVibeAboutBody, Vibe, VibeAboutResponse, VibeDeletePreview,
};

use crate::client::{
    daemon_delete, daemon_get, daemon_patch, daemon_post, daemon_put, DaemonResult,
};
use crate::output::print_json;
use crate::preflight::preflight;

fn unwrap_daemon<T>(res: DaemonResult<T>) -> Result<T, (String, i32)> {
    match res {
        DaemonResult::Ok { data, .. } => Ok(data),
        DaemonResult::Err { status, error, .. } => Err((error, if status == 404 { 2 } else { 1 })),
    }
}

#[derive(Deserialize)]
struct OkResp {
    #[allow(dead_code)]
    ok: bool,
}

pub async fn run_vibe_ls(args: &[String]) -> Result<(), (String, i32)> {
    let json = args.iter().any(|a| a == "--json");
    preflight().await;
    let vibes: Vec<Vibe> =
        unwrap_daemon(daemon_get("/vibes").await.map_err(|e| (e.to_string(), 1))?)?;
    if json {
        print_json(&vibes);
    } else if vibes.is_empty() {
        println!("No vibes.");
    } else {
        for v in &vibes {
            println!(
                "{}  {}  icon={}  cli={}  chats={}  {}",
                v.id,
                v.name,
                v.icon,
                v.default_cli.as_str(),
                v.chat_count,
                v.folder
            );
        }
    }
    Ok(())
}

pub async fn run_vibe_create(args: &[String]) -> Result<(), (String, i32)> {
    let mut name: Option<String> = None;
    let mut cli: Option<String> = None;
    let mut mode_id: Option<String> = None;
    let mut model: Option<String> = None;
    let mut icon: Option<String> = None;
    let mut json = false;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--cli" => cli = it.next().cloned(),
            s if s.starts_with("--cli=") => cli = Some(s["--cli=".len()..].to_string()),
            "--mode" => mode_id = it.next().cloned(),
            s if s.starts_with("--mode=") => mode_id = Some(s["--mode=".len()..].to_string()),
            "--model" => model = it.next().cloned(),
            s if s.starts_with("--model=") => model = Some(s["--model=".len()..].to_string()),
            "--icon" => icon = it.next().cloned(),
            s if s.starts_with("--icon=") => icon = Some(s["--icon=".len()..].to_string()),
            "--json" => json = true,
            other if other.starts_with('-') => {
                return Err((format!("Unknown option: {other}"), 1));
            }
            other => {
                if name.is_none() {
                    name = Some(other.to_string());
                } else {
                    return Err((format!("Unexpected argument: {other}"), 1));
                }
            }
        }
    }
    let name = name.ok_or_else(|| ("Usage: vst vibe create <name> --cli=<cli>".to_string(), 1))?;
    let cli_str = cli.ok_or_else(|| ("--cli is required".to_string(), 1))?;
    let default_cli: CliId = cli_str
        .parse()
        .map_err(|_| (format!("Unknown --cli value: '{cli_str}'"), 1))?;

    preflight().await;
    let body = CreateVibeBody {
        name,
        icon,
        default_cli,
        default_mode_id: mode_id,
        default_model: model,
    };
    let created: Vibe = unwrap_daemon(
        daemon_post("/vibes", Some(&body))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    if json {
        print_json(&created);
    } else {
        println!("{}", created.id);
    }
    Ok(())
}

pub async fn run_vibe_rename(args: &[String]) -> Result<(), (String, i32)> {
    let id = args
        .first()
        .ok_or_else(|| ("Usage: vst vibe rename <id> <name>".to_string(), 1))?;
    let name = args
        .get(1)
        .ok_or_else(|| ("Usage: vst vibe rename <id> <name>".to_string(), 1))?;
    preflight().await;
    let body = PatchVibeBody {
        name: Some(name.clone()),
        ..Default::default()
    };
    let updated: Vibe = unwrap_daemon(
        daemon_patch(&format!("/vibes/{id}"), Some(&body))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    println!("Renamed {} to {}", updated.id, updated.name);
    Ok(())
}

pub async fn run_vibe_icon(args: &[String]) -> Result<(), (String, i32)> {
    let id = args
        .first()
        .ok_or_else(|| ("Usage: vst vibe icon <id> <icon-key>".to_string(), 1))?;
    let icon = args
        .get(1)
        .ok_or_else(|| ("Usage: vst vibe icon <id> <icon-key>".to_string(), 1))?;
    preflight().await;
    let body = PatchVibeBody {
        icon: Some(icon.clone()),
        ..Default::default()
    };
    let updated: Vibe = unwrap_daemon(
        daemon_patch(&format!("/vibes/{id}"), Some(&body))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    println!("Updated {} icon to {}", updated.id, updated.icon);
    Ok(())
}

pub async fn run_vibe_edit(args: &[String]) -> Result<(), (String, i32)> {
    let mut id: Option<String> = None;
    let mut about: Option<String> = None;
    let mut about_file: Option<String> = None;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--about" => about = it.next().cloned(),
            s if s.starts_with("--about=") => about = Some(s["--about=".len()..].to_string()),
            "--about-file" => about_file = it.next().cloned(),
            s if s.starts_with("--about-file=") => {
                about_file = Some(s["--about-file=".len()..].to_string())
            }
            other if other.starts_with('-') => {
                return Err((format!("Unknown option: {other}"), 1));
            }
            other => {
                if id.is_none() {
                    id = Some(other.to_string());
                }
            }
        }
    }
    let id = id.ok_or_else(|| {
        (
            "Usage: vst vibe edit <id> (--about=<text> | --about-file=<path>)".to_string(),
            1,
        )
    })?;
    let text = match (about, about_file) {
        (Some(t), None) => t,
        (None, Some(path)) => std::fs::read_to_string(&path)
            .map_err(|e| (format!("Failed to read {path}: {e}"), 1))?,
        _ => return Err(("Pass either --about or --about-file".to_string(), 1)),
    };
    preflight().await;
    let res: VibeAboutResponse = unwrap_daemon(
        daemon_put(
            &format!("/vibes/{id}/about"),
            Some(&PutVibeAboutBody { text }),
        )
        .await
        .map_err(|e| (e.to_string(), 1))?,
    )?;
    println!(
        "Updated VIBE.md ({} bytes, hash {})",
        res.text.len(),
        res.hash
    );
    Ok(())
}

pub async fn run_vibe_rm(args: &[String]) -> Result<(), (String, i32)> {
    let mut id: Option<String> = None;
    let mut yes = false;
    for arg in args {
        if arg == "--yes" || arg == "-y" {
            yes = true;
        } else if !arg.starts_with('-') && id.is_none() {
            id = Some(arg.clone());
        }
    }
    let id = id.ok_or_else(|| ("Usage: vst vibe rm <id> [--yes]".to_string(), 1))?;
    preflight().await;
    let preview: VibeDeletePreview = unwrap_daemon(
        daemon_get(&format!("/vibes/{id}/delete-preview"))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    if !yes {
        eprintln!(
            "Will remove vibe {id}: {} chat(s), {} memory entry(s), folder {} ({} file(s)). Re-run with --yes to confirm.",
            preview.chat_count,
            preview.memory.entries,
            preview.folder.path,
            preview.folder.file_count
        );
        return Err(("Aborted (pass --yes to confirm)".to_string(), 1));
    }
    let _: OkResp = unwrap_daemon(
        daemon_delete(&format!("/vibes/{id}"))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    println!("Removed vibe {id}");
    Ok(())
}
