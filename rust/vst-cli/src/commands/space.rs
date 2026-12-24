//! `vst space ls|create|rename|icon|rm|add|remove|open`

use std::path::Path;

use serde::Deserialize;
use vst_types::rest::shared::{Project, Worktree};
use vst_types::rest::spaces::{
    AddSpaceMemberResponse, CreateSpaceBody, NewSpaceMember, PatchSpaceBody, Space, SpaceBaseKind,
};

use crate::client::{daemon_delete, daemon_get, daemon_patch, daemon_post, DaemonResult};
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

pub async fn run_space_ls(args: &[String]) -> Result<(), (String, i32)> {
    let json = args.iter().any(|a| a == "--json");
    preflight().await;
    let spaces: Vec<Space> = unwrap_daemon(
        daemon_get("/spaces")
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    if json {
        print_json(&spaces);
    } else if spaces.is_empty() {
        println!("No spaces.");
    } else {
        for sp in &spaces {
            println!(
                "{}  {}  members={}  needsYou={}  rev={}",
                sp.id,
                sp.name,
                sp.members.len(),
                sp.needs_you,
                sp.rev
            );
        }
    }
    Ok(())
}

pub async fn run_space_create(args: &[String]) -> Result<(), (String, i32)> {
    let mut name: Option<String> = None;
    let mut icon: Option<String> = None;
    let mut json = false;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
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
    let name = name.ok_or_else(|| {
        (
            "Usage: vst space create <name> [--icon=<icon>]".to_string(),
            1,
        )
    })?;
    preflight().await;
    let body = CreateSpaceBody {
        name,
        icon,
        members: None,
        layout: None,
        import_key: None,
    };
    let created: Space = unwrap_daemon(
        daemon_post("/spaces", Some(&body))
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

pub async fn run_space_rename(args: &[String]) -> Result<(), (String, i32)> {
    let id = args
        .first()
        .ok_or_else(|| ("Usage: vst space rename <id> <name>".to_string(), 1))?;
    let name = args
        .get(1)
        .ok_or_else(|| ("Usage: vst space rename <id> <name>".to_string(), 1))?;
    preflight().await;
    let body = PatchSpaceBody {
        name: Some(name.clone()),
        icon: None,
    };
    let updated: Space = unwrap_daemon(
        daemon_patch(&format!("/spaces/{id}"), Some(&body))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    println!("Renamed {} to {}", updated.id, updated.name);
    Ok(())
}

pub async fn run_space_icon(args: &[String]) -> Result<(), (String, i32)> {
    let id = args
        .first()
        .ok_or_else(|| ("Usage: vst space icon <id> <icon|--clear>".to_string(), 1))?;
    let arg2 = args
        .get(1)
        .ok_or_else(|| ("Usage: vst space icon <id> <icon|--clear>".to_string(), 1))?;
    let icon = if arg2 == "--clear" {
        Some(None)
    } else {
        Some(Some(arg2.clone()))
    };
    preflight().await;
    let body = PatchSpaceBody { name: None, icon };
    let updated: Space = unwrap_daemon(
        daemon_patch(&format!("/spaces/{id}"), Some(&body))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    println!(
        "Updated icon for {} to {}",
        updated.id,
        updated.icon.as_deref().unwrap_or("(none)")
    );
    Ok(())
}

pub async fn run_space_rm(args: &[String]) -> Result<(), (String, i32)> {
    let id = args
        .first()
        .ok_or_else(|| ("Usage: vst space rm <id>".to_string(), 1))?;
    preflight().await;
    let _: OkResp = unwrap_daemon(
        daemon_delete(&format!("/spaces/{id}"))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    println!("Deleted space {id}");
    Ok(())
}

pub async fn run_space_add(args: &[String]) -> Result<(), (String, i32)> {
    let space_id = args.first().ok_or_else(|| {
        (
            "Usage: vst space add <space> <agent|worktree|folder-path>".to_string(),
            1,
        )
    })?;
    let target = args.get(1).ok_or_else(|| {
        (
            "Usage: vst space add <space> <agent|worktree|folder-path>".to_string(),
            1,
        )
    })?;
    let json = args.iter().any(|a| a == "--json");
    preflight().await;

    let member = resolve_target_to_member(target).await?;
    let resp: AddSpaceMemberResponse = unwrap_daemon(
        daemon_post(&format!("/spaces/{space_id}/members"), Some(&member))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    if json {
        print_json(&resp);
    } else {
        println!("{}", resp.member.id);
    }
    Ok(())
}

pub async fn run_space_remove(args: &[String]) -> Result<(), (String, i32)> {
    let space_id = args.first().ok_or_else(|| {
        (
            "Usage: vst space remove <space> <member-or-session-id>".to_string(),
            1,
        )
    })?;
    let target = args.get(1).ok_or_else(|| {
        (
            "Usage: vst space remove <space> <member-or-session-id>".to_string(),
            1,
        )
    })?;
    preflight().await;

    let space: Space = unwrap_daemon(
        daemon_get(&format!("/spaces/{space_id}"))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    let member_id = space
        .members
        .iter()
        .find(|m| m.id == *target || m.session_id.as_deref() == Some(target.as_str()))
        .map(|m| m.id.clone())
        .unwrap_or_else(|| target.clone());

    let _: OkResp = unwrap_daemon(
        daemon_delete(&format!("/spaces/{space_id}/members/{member_id}"))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    println!("Removed {member_id} from {space_id}");
    Ok(())
}

pub async fn run_space_open(args: &[String]) -> Result<(), (String, i32)> {
    let mut id: Option<String> = None;
    let mut new_window = false;
    for arg in args {
        if arg == "--new-window" {
            new_window = true;
        } else if arg.starts_with('-') {
            return Err((format!("Unknown option: {arg}"), 1));
        } else if id.is_none() {
            id = Some(arg.clone());
        } else {
            return Err((format!("Unexpected argument: {arg}"), 1));
        }
    }
    let id = id.ok_or_else(|| {
        (
            "Usage: vst space open <space> [--new-window]".to_string(),
            1,
        )
    })?;
    preflight().await;
    let space: Space = unwrap_daemon(
        daemon_get(&format!("/spaces/{id}"))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    let _: serde_json::Value = unwrap_daemon(
        daemon_post(
            &format!("/spaces/{}/open", space.id),
            Some(&serde_json::json!({ "newWindow": new_window })),
        )
        .await
        .map_err(|e| (e.to_string(), 1))?,
    )?;
    if new_window {
        println!("Opened space {} in new window", space.id);
    } else {
        println!("Opened space {}", space.id);
    }
    Ok(())
}

async fn resolve_target_to_member(target: &str) -> Result<NewSpaceMember, (String, i32)> {
    let path_candidate = Path::new(target);
    if target == "." || target.contains('/') || target.contains('\\') || path_candidate.is_dir() {
        let abs = std::fs::canonicalize(path_candidate)
            .map_err(|e| (format!("Invalid folder path '{target}': {e}"), 1))?;
        let worktrees: Vec<Worktree> = unwrap_daemon(
            daemon_get("/worktrees")
                .await
                .map_err(|e| (e.to_string(), 1))?,
        )?;
        let vst_home = std::env::var_os("HOME")
            .map(|h| Path::new(&h).join(".vibe-station"))
            .unwrap_or_default();
        for wt in &worktrees {
            let wt_dir = vst_home
                .join("projects")
                .join(&wt.project_id)
                .join("worktrees")
                .join(&wt.id);
            if let Ok(wt_root) = std::fs::canonicalize(&wt_dir) {
                if let Ok(rel) = abs.strip_prefix(&wt_root) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    if rel_str.is_empty() {
                        return Ok(NewSpaceMember {
                            kind: "worktree".to_string(),
                            session_id: None,
                            base_kind: Some(SpaceBaseKind::Worktree),
                            base_id: Some(wt.id.clone()),
                            dir: None,
                        });
                    }
                    return Ok(NewSpaceMember {
                        kind: "folder".to_string(),
                        session_id: None,
                        base_kind: Some(SpaceBaseKind::Worktree),
                        base_id: Some(wt.id.clone()),
                        dir: Some(rel_str),
                    });
                }
            }
        }
        let projects: Vec<Project> = unwrap_daemon(
            daemon_get("/projects")
                .await
                .map_err(|e| (e.to_string(), 1))?,
        )?;
        for proj in &projects {
            if let Ok(proj_root) = std::fs::canonicalize(&proj.path) {
                if let Ok(rel) = abs.strip_prefix(&proj_root) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    return Ok(NewSpaceMember {
                        kind: "folder".to_string(),
                        session_id: None,
                        base_kind: Some(SpaceBaseKind::Project),
                        base_id: Some(proj.id.clone()),
                        dir: Some(rel_str),
                    });
                }
            }
        }
        return Err((
            format!("Path '{target}' is not inside any registered project or worktree"),
            1,
        ));
    }

    let worktrees: Vec<Worktree> = unwrap_daemon(
        daemon_get("/worktrees")
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    if worktrees.iter().any(|w| w.id == target) {
        return Ok(NewSpaceMember {
            kind: "worktree".to_string(),
            session_id: None,
            base_kind: Some(SpaceBaseKind::Worktree),
            base_id: Some(target.to_string()),
            dir: None,
        });
    }

    Ok(NewSpaceMember {
        kind: "session".to_string(),
        session_id: Some(target.to_string()),
        base_kind: None,
        base_id: None,
        dir: None,
    })
}
