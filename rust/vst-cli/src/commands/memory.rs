//! `vst memory add|replace|remove|read|list`

use serde::Deserialize;
use vst_types::rest::vibes::{
    CreateMemoryEntryBody, MemoryEntry, PatchMemoryEntryBody, VibeAboutResponse, VibeTopicResponse,
    VibeTopicSummary,
};

use crate::client::{daemon_delete, daemon_get, daemon_patch, daemon_post, DaemonResult};
use crate::env::get_vst_vibe;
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

fn parse_vibe_flag(args: &[String]) -> Result<(String, Vec<String>, bool), (String, i32)> {
    let mut vibe_id: Option<String> = None;
    let mut json = false;
    let mut pos = Vec::new();
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--vibe" => vibe_id = it.next().cloned(),
            s if s.starts_with("--vibe=") => vibe_id = Some(s["--vibe=".len()..].to_string()),
            "--json" => json = true,
            other if other.starts_with('-') => {
                return Err((format!("Unknown option: {other}"), 1));
            }
            other => pos.push(other.to_string()),
        }
    }
    let vid = vibe_id
        .or_else(get_vst_vibe)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| ("--vibe <id> is required (or set VST_VIBE)".to_string(), 1))?;
    Ok((vid, pos, json))
}

pub async fn run_memory_list(args: &[String]) -> Result<(), (String, i32)> {
    let (vibe_id, _, json) = parse_vibe_flag(args)?;
    preflight().await;
    let entries: Vec<MemoryEntry> = unwrap_daemon(
        daemon_get(&format!("/vibes/{vibe_id}/memory"))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    if json {
        print_json(&entries);
    } else if entries.is_empty() {
        println!("No memory entries.");
    } else {
        for e in &entries {
            println!("{}  {}", e.entry_id, e.text);
        }
    }
    Ok(())
}

pub async fn run_memory_add(args: &[String]) -> Result<(), (String, i32)> {
    let (vibe_id, pos, json) = parse_vibe_flag(args)?;
    let text = pos.join(" ");
    if text.trim().is_empty() {
        return Err(("Usage: vst memory add <text> [--vibe=<id>]".to_string(), 1));
    }
    preflight().await;
    let entry: MemoryEntry = unwrap_daemon(
        daemon_post(
            &format!("/vibes/{vibe_id}/memory"),
            Some(&CreateMemoryEntryBody { text }),
        )
        .await
        .map_err(|e| (e.to_string(), 1))?,
    )?;
    if json {
        print_json(&entry);
    } else {
        println!("{}", entry.entry_id);
    }
    Ok(())
}

pub async fn run_memory_replace(args: &[String]) -> Result<(), (String, i32)> {
    let (vibe_id, pos, json) = parse_vibe_flag(args)?;
    let entry_id = pos
        .first()
        .ok_or_else(|| ("Usage: vst memory replace <entry-id> <text>".to_string(), 1))?;
    let text = pos[1..].join(" ");
    if text.trim().is_empty() {
        return Err(("Usage: vst memory replace <entry-id> <text>".to_string(), 1));
    }
    preflight().await;
    let entry: MemoryEntry = unwrap_daemon(
        daemon_patch(
            &format!("/vibes/{vibe_id}/memory/{entry_id}"),
            Some(&PatchMemoryEntryBody { text }),
        )
        .await
        .map_err(|e| (e.to_string(), 1))?,
    )?;
    if json {
        print_json(&entry);
    } else {
        println!("{}  {}", entry.entry_id, entry.text);
    }
    Ok(())
}

pub async fn run_memory_remove(args: &[String]) -> Result<(), (String, i32)> {
    let (vibe_id, pos, _) = parse_vibe_flag(args)?;
    let entry_id = pos
        .first()
        .ok_or_else(|| ("Usage: vst memory remove <entry-id>".to_string(), 1))?;
    preflight().await;
    let _: OkResp = unwrap_daemon(
        daemon_delete(&format!("/vibes/{vibe_id}/memory/{entry_id}"))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    println!("Removed {entry_id}");
    Ok(())
}

pub async fn run_memory_read(args: &[String]) -> Result<(), (String, i32)> {
    let (vibe_id, pos, json) = parse_vibe_flag(args)?;
    preflight().await;
    if let Some(topic) = pos.first() {
        let res: VibeTopicResponse = unwrap_daemon(
            daemon_get(&format!("/vibes/{vibe_id}/topics/{topic}"))
                .await
                .map_err(|e| (e.to_string(), 1))?,
        )?;
        if json {
            print_json(&res);
        } else {
            println!("{}", res.text);
        }
    } else {
        let about: VibeAboutResponse = unwrap_daemon(
            daemon_get(&format!("/vibes/{vibe_id}/about"))
                .await
                .map_err(|e| (e.to_string(), 1))?,
        )?;
        let entries: Vec<MemoryEntry> = unwrap_daemon(
            daemon_get(&format!("/vibes/{vibe_id}/memory"))
                .await
                .map_err(|e| (e.to_string(), 1))?,
        )?;
        let topics: Vec<VibeTopicSummary> = unwrap_daemon(
            daemon_get(&format!("/vibes/{vibe_id}/topics"))
                .await
                .map_err(|e| (e.to_string(), 1))?,
        )?;
        if json {
            print_json(&serde_json::json!({
                "about": about,
                "memory": entries,
                "topics": topics,
            }));
        } else {
            if !about.text.trim().is_empty() {
                println!("# VIBE.md\n{}\n", about.text.trim());
            }
            if !entries.is_empty() {
                println!("# MEMORY.md");
                for e in &entries {
                    println!("- [{}] {}", e.entry_id, e.text);
                }
                println!();
            }
            if !topics.is_empty() {
                println!("# Topics");
                for t in &topics {
                    println!("- {}: {}", t.name, t.first_line);
                }
            }
        }
    }
    Ok(())
}
