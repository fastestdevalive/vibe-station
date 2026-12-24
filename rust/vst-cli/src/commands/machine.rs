//! `vst machine [name|kind]`

use vst_types::machine::{Machine, PatchMachineBody, ValueSource};
use vst_types::rest::auth::AuthCheckResponse;

use crate::client::{daemon_get, daemon_patch, DaemonResult};
use crate::output::print_json;
use crate::preflight::preflight;
use crate::program::MACHINE_USAGE;

const NAME_USAGE: &str = "Usage: vst machine name <name>|--clear [--json]";
const KIND_USAGE: &str = "Usage: vst machine kind <kind>|--clear [--json]";
const UNSUPPORTED: &str =
    "This daemon does not report a machine identity. Update and restart the daemon, then retry.";

fn unwrap_daemon<T>(res: DaemonResult<T>) -> Result<T, (String, i32)> {
    match res {
        DaemonResult::Ok { data, .. } => Ok(data),
        DaemonResult::Err {
            status,
            error,
            message,
            ..
        } => Err((message.unwrap_or(error), if status == 404 { 2 } else { 1 })),
    }
}

/// Reads the identity from `auth/check`; an older daemon omits it.
async fn fetch_machine() -> Result<Machine, (String, i32)> {
    let check: AuthCheckResponse = unwrap_daemon(
        daemon_get("/auth/check")
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    check.machine.ok_or_else(|| (UNSUPPORTED.to_string(), 1))
}

/// The snake_case wire form of an enum value.
fn wire<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn source_label(source: ValueSource) -> &'static str {
    match source {
        ValueSource::Detected => "detected",
        ValueSource::User => "set by you",
    }
}

fn print_machine(m: &Machine, json: bool) {
    if json {
        print_json(m);
    }
    println!("id:    {}", m.id);
    println!("name:  {} ({})", m.name, source_label(m.name_source));
    println!("kind:  {} ({})", wire(&m.kind), source_label(m.kind_source));
    if let Some(model) = &m.model {
        println!("model: {model}");
    }
    println!("os:    {} {} ({})", m.os, m.os_version, m.arch);
}

pub async fn run_machine_show(args: &[String]) -> Result<(), (String, i32)> {
    let mut json = false;
    for arg in args {
        match arg.as_str() {
            "--json" => json = true,
            other if other.starts_with('-') => {
                return Err((format!("Unknown option: {other}"), 1));
            }
            other => return Err((format!("Unexpected argument: {other}"), 1)),
        }
    }
    preflight().await;
    let machine = fetch_machine().await?;
    print_machine(&machine, json);
    Ok(())
}

/// Parses `<value>|--clear [--json]` into the override (`None` clears) and
/// the json flag.
fn parse_override(args: &[String], usage: &str) -> Result<(Option<String>, bool), (String, i32)> {
    let mut value: Option<String> = None;
    let mut clear = false;
    let mut json = false;
    for arg in args {
        match arg.as_str() {
            "--clear" => clear = true,
            "--json" => json = true,
            other if other.starts_with('-') => {
                return Err((format!("Unknown option: {other}"), 1));
            }
            other if value.is_none() => value = Some(other.to_string()),
            other => return Err((format!("Unexpected argument: {other}"), 1)),
        }
    }
    if clear == value.is_some() {
        return Err((usage.to_string(), 1));
    }
    Ok((value, json))
}

async fn patch_machine(body: PatchMachineBody, json: bool) -> Result<(), (String, i32)> {
    preflight().await;
    // Fails with a clear message on a daemon that has no `/machine` route.
    fetch_machine().await?;
    let updated: Machine = unwrap_daemon(
        daemon_patch("/machine", Some(&body))
            .await
            .map_err(|e| (e.to_string(), 1))?,
    )?;
    print_machine(&updated, json);
    Ok(())
}

pub async fn run_machine_name(args: &[String]) -> Result<(), (String, i32)> {
    let (name, json) = parse_override(args, NAME_USAGE)?;
    let body = PatchMachineBody {
        name: Some(name),
        kind: None,
    };
    patch_machine(body, json).await
}

pub async fn run_machine_kind(args: &[String]) -> Result<(), (String, i32)> {
    let (kind, json) = parse_override(args, KIND_USAGE)?;
    let body = PatchMachineBody {
        name: None,
        kind: Some(kind),
    };
    patch_machine(body, json).await
}

pub fn run_machine_help() {
    println!("{MACHINE_USAGE}");
}
