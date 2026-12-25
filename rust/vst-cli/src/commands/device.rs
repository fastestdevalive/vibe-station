//! `vst device …`: list, start, drive and install on the daemon machine's
//! emulators and simulators. Coordinates are fractions (0-1) of the upright
//! picture. Typed text is sent to the daemon only and never printed.

use std::path::PathBuf;

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use vst_types::devices::{
    Device, DeviceAction, DeviceButton, DeviceHolder, DeviceInputRequest, DeviceInstallRequest,
    DeviceInstallResponse, DeviceList, DeviceStopRequest, DeviceUiResponse, UiElement,
};

use crate::client::{daemon_get, daemon_get_bytes, daemon_post, DaemonResult};
use crate::env::get_vst_session;
use crate::output::success;
use crate::preflight::preflight;
use crate::send_message::encode_component;

pub const DEVICE_USAGE: &str = "\
Usage: vst device <command> [args] [--json]

  ls                                list devices and who is using them
  start <device>                    boot an emulator or simulator
  stop <device> [--force]           shut it down (agents: only ones they started)
  screenshot <device> [-o <file>]   save a PNG of the screen
  ui <device>                       list the elements on screen (id, name, centre)
  tap <device> <x> <y>              x and y are fractions 0-1 of the screen
  tap <device> --element <id>       tap the middle of an element listed by `ui`
  swipe <device> <x1> <y1> <x2> <y2> [--ms <n>]
  type <device> <text>              `-` reads the text from stdin
  press <device> <button>           back | home | recents | power | volume-up | volume-down
  take <device>                     claim the device (any action claims it too)
  release <device>                  let others use it
  install <device> <path> [--no-source-lines]
                                    install an .apk (Android) or .app (simulator)

<device> is an id from `vst device ls` or a unique name.";

type Outcome<T = ()> = Result<T, (String, i32)>;

#[derive(Clone, Debug, PartialEq)]
pub enum DeviceVerb {
    Start,
    Stop {
        force: bool,
    },
    Screenshot {
        out: Option<PathBuf>,
    },
    Ui,
    /// Tap, swipe, type and press.
    Act(DeviceAction),
    /// `type <device> -`.
    TypeStdin,
    Take,
    Release,
    Install {
        path: PathBuf,
        no_source_lines: bool,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub enum DeviceCommand {
    Help,
    Ls {
        json: bool,
    },
    On {
        device: String,
        verb: DeviceVerb,
        json: bool,
    },
}

fn fraction(text: &str) -> Result<f32, String> {
    match text.parse::<f32>() {
        Ok(v) if (0.0..=1.0).contains(&v) => Ok(v),
        _ => Err(format!("Expected a number from 0 to 1, got {text}")),
    }
}

fn button(name: &str) -> Result<DeviceButton, String> {
    use DeviceButton as B;
    Ok(match name {
        "back" => B::Back,
        "home" => B::Home,
        "recents" => B::Recents,
        "power" => B::Power,
        "volume-up" => B::VolumeUp,
        "volume-down" => B::VolumeDown,
        _ => return Err(format!("Unknown button: {name}")),
    })
}

/// Options and positionals. `--` ends the options.
struct Parsed {
    words: Vec<String>,
    json: bool,
    force: bool,
    no_source_lines: bool,
    out: Option<PathBuf>,
    ms: Option<u32>,
    element: Option<String>,
}

fn split(args: &[String]) -> Result<Parsed, String> {
    let mut parsed = Parsed {
        words: Vec::new(),
        json: false,
        force: false,
        no_source_lines: false,
        out: None,
        ms: None,
        element: None,
    };
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let mut value = || {
            iter.next()
                .cloned()
                .ok_or_else(|| format!("{arg} needs a value"))
        };
        match arg.as_str() {
            "--json" => parsed.json = true,
            "--force" => parsed.force = true,
            "--no-source-lines" => parsed.no_source_lines = true,
            "--element" => parsed.element = Some(value()?),
            "-o" | "--out" => parsed.out = Some(value()?.into()),
            "--ms" => {
                parsed.ms = Some(value()?.parse().map_err(|_| "--ms takes a number")?);
            }
            "--" => parsed.words.extend(iter.by_ref().cloned()),
            "-" => parsed.words.push(arg.clone()),
            _ if arg.starts_with('-') => return Err(format!("Unknown option: {arg}")),
            _ => parsed.words.push(arg.clone()),
        }
    }
    Ok(parsed)
}

pub fn parse_device_command(args: &[String]) -> Result<DeviceCommand, String> {
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        return Ok(DeviceCommand::Help);
    }
    let p = split(args)?;
    let words: Vec<&str> = p.words.iter().map(String::as_str).collect();
    let usage = || format!("Wrong arguments.\n{DEVICE_USAGE}");
    if p.element.is_some() && !matches!(words.as_slice(), ["tap", _]) {
        return Err(usage());
    }
    if p.no_source_lines && !matches!(words.as_slice(), ["install", ..]) {
        return Err(usage());
    }
    let (device, verb) = match words.as_slice() {
        ["ls" | "list"] => return Ok(DeviceCommand::Ls { json: p.json }),
        ["start", d] => (*d, DeviceVerb::Start),
        ["stop", d] => (*d, DeviceVerb::Stop { force: p.force }),
        ["screenshot", d] => (*d, DeviceVerb::Screenshot { out: p.out.clone() }),
        ["ui", d] => (*d, DeviceVerb::Ui),
        ["tap", d] => {
            let element = p.element.clone().ok_or_else(usage)?;
            (*d, DeviceVerb::Act(DeviceAction::TapElement { element }))
        }
        ["tap", d, x, y] => {
            let (x, y) = (fraction(x)?, fraction(y)?);
            (*d, DeviceVerb::Act(DeviceAction::Tap { x, y }))
        }
        ["swipe", d, x1, y1, x2, y2] => {
            let swipe = DeviceAction::Swipe {
                x1: fraction(x1)?,
                y1: fraction(y1)?,
                x2: fraction(x2)?,
                y2: fraction(y2)?,
                ms: p.ms.unwrap_or(300),
            };
            (*d, DeviceVerb::Act(swipe))
        }
        ["type", d, "-"] => (*d, DeviceVerb::TypeStdin),
        ["type", d, text @ ..] if !text.is_empty() => {
            let text = text.join(" ");
            (*d, DeviceVerb::Act(DeviceAction::Type { text }))
        }
        ["press", d, name] => {
            let button = button(name)?;
            (*d, DeviceVerb::Act(DeviceAction::Press { button }))
        }
        ["take", d] => (*d, DeviceVerb::Take),
        ["release", d] => (*d, DeviceVerb::Release),
        ["install", d, path] => {
            let verb = DeviceVerb::Install {
                path: path.into(),
                no_source_lines: p.no_source_lines,
            };
            (*d, verb)
        }
        _ => return Err(usage()),
    };
    Ok(DeviceCommand::On {
        device: device.to_string(),
        verb,
        json: p.json,
    })
}

/// The daemon's message (it names the holder) and exit code 2 for "not found".
fn done<T>(result: anyhow::Result<DaemonResult<T>>) -> Outcome<T> {
    match result.map_err(|e| (e.to_string(), 1))? {
        DaemonResult::Ok { data, .. } => Ok(data),
        DaemonResult::Err {
            status,
            error,
            message,
            ..
        } => {
            let code = if status == 404 { 2 } else { 1 };
            Err((message.unwrap_or(error), code))
        }
    }
}

async fn post<T: DeserializeOwned, B: Serialize>(path: &str, body: &B) -> Outcome<T> {
    done(daemon_post::<T, B>(path, Some(body)).await)
}

/// The id named by `wanted`, which may be an id or a name.
fn resolve(list: &DeviceList, wanted: &str) -> Outcome<String> {
    if let Some(device) = list.devices.iter().find(|d| d.id == wanted) {
        return Ok(device.id.clone());
    }
    let named: Vec<&Device> = list
        .devices
        .iter()
        .filter(|d| d.name.eq_ignore_ascii_case(wanted))
        .collect();
    match named.as_slice() {
        [one] => Ok(one.id.clone()),
        [] => Err((format!("No such device: {wanted} (see `vst device ls`)"), 2)),
        _ => Err((
            format!("Several devices are called {wanted}: use the id"),
            1,
        )),
    }
}

fn print_json<T: Serialize>(value: &T) -> Outcome {
    let text = serde_json::to_string_pretty(value).map_err(|e| (e.to_string(), 1))?;
    println!("{text}");
    Ok(())
}

fn holder_label(device: &Device, me: Option<&str>) -> String {
    match &device.holder {
        None => "free".into(),
        Some(DeviceHolder::Agent { session_id, .. }) if me == Some(session_id) => {
            "you are driving".into()
        }
        Some(DeviceHolder::Agent { session_id, .. }) => format!("agent {session_id}"),
        Some(DeviceHolder::User { .. }) => "the user".into(),
    }
}

fn print_list(list: &DeviceList) {
    let me = get_vst_session();
    if list.devices.is_empty() {
        println!("No devices on {}", list.machine);
    }
    for d in &list.devices {
        let status = serde_json::to_value(d.status).unwrap_or(Value::Null);
        println!(
            "{}\t{}\t{}\t{}",
            d.id,
            d.name,
            status.as_str().unwrap_or("?"),
            holder_label(d, me.as_deref())
        );
    }
    for notice in &list.notices {
        println!("note: {}", notice.detail);
    }
}

async fn screenshot(url: &str, id: &str, out: Option<PathBuf>, json: bool) -> Outcome {
    let png = done(daemon_get_bytes(&format!("{url}/screenshot")).await)?;
    let path = out.unwrap_or_else(|| {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        let name: String = id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        std::env::temp_dir().join(format!("vst-{name}-{stamp}.png"))
    });
    tokio::fs::write(&path, png)
        .await
        .map_err(|e| (format!("Couldn't write {}: {e}", path.display()), 1))?;
    if json {
        print_json(&serde_json::json!({ "path": path }))
    } else {
        println!("{}", path.display());
        Ok(())
    }
}

/// `Button "Go" id=app:id/go at 0.50 0.25`, indented by depth.
fn element_line(e: &UiElement) -> String {
    let mut line = "  ".repeat(e.depth.min(20) as usize);
    // Whatever an app chose is escaped: one line each.
    if e.role.is_empty() {
        line.push_str("Element");
    } else {
        line.extend(e.role.escape_debug());
    }
    if !e.name.is_empty() {
        line.push_str(&format!(" {:?}", e.name));
    }
    if let Some(id) = &e.id {
        line.push_str(&format!(" id={}", id.escape_debug()));
    }
    let (x, y) = (e.rect.x + e.rect.w / 2.0, e.rect.y + e.rect.h / 2.0);
    line.push_str(&format!(" at {x:.3} {y:.3}"));
    if let (Some(file), Some(number)) = (&e.file, e.line) {
        line.push_str(&format!(" ({}:{number})", file.escape_debug()));
    }
    line
}

async fn ui(url: &str, json: bool) -> Outcome {
    let tree: DeviceUiResponse = done(daemon_get(&format!("{url}/ui?source=1")).await)?;
    if json {
        return print_json(&tree);
    }
    for element in &tree.elements {
        println!("{}", element_line(element));
    }
    if tree.source_outdated {
        println!("Source lines may be out of date.");
    }
    Ok(())
}

async fn act(url: &str, action: DeviceAction, json: bool) -> Outcome {
    let body = DeviceInputRequest {
        action,
        mirrored: false,
    };
    let reply: Value = post(&format!("{url}/input"), &body).await?;
    if json {
        return print_json(&reply);
    }
    success("Done");
    Ok(())
}

fn print_device(device: &Device, json: bool, said: &str) -> Outcome {
    if json {
        return print_json(device);
    }
    success(&format!("{said}: {}", device.name));
    Ok(())
}

pub async fn run_device(command: DeviceCommand) -> Outcome {
    let (wanted, verb, json) = match command {
        DeviceCommand::Help => {
            println!("{DEVICE_USAGE}");
            return Ok(());
        }
        DeviceCommand::Ls { json } => {
            preflight().await;
            let list: DeviceList = done(daemon_get("/devices").await)?;
            if json {
                return print_json(&list);
            }
            print_list(&list);
            return Ok(());
        }
        DeviceCommand::On { device, verb, json } => (device, verb, json),
    };
    preflight().await;
    let list: DeviceList = done(daemon_get("/devices").await)?;
    let id = resolve(&list, &wanted)?;
    let url = format!("/devices/{}", encode_component(&id));
    let empty = serde_json::json!({});
    match verb {
        DeviceVerb::Start => {
            let device: Device = post(&format!("{url}/start"), &empty).await?;
            print_device(&device, json, "Starting (see `vst device ls`)")
        }
        DeviceVerb::Stop { force } => {
            let body = DeviceStopRequest {
                force: force.then_some(true),
            };
            let device: Device = post(&format!("{url}/stop"), &body).await?;
            print_device(&device, json, "Stopped")
        }
        DeviceVerb::Screenshot { out } => screenshot(&url, &id, out, json).await,
        DeviceVerb::Ui => ui(&url, json).await,
        DeviceVerb::Act(action) => act(&url, action, json).await,
        DeviceVerb::TypeStdin => {
            let mut text = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut text)
                .map_err(|e| (format!("Couldn't read stdin: {e}"), 1))?;
            act(&url, DeviceAction::Type { text }, json).await
        }
        DeviceVerb::Take => {
            let device: Device = post(&format!("{url}/take"), &empty).await?;
            print_device(&device, json, "You are driving")
        }
        DeviceVerb::Release => {
            let device: Device = post(&format!("{url}/release"), &empty).await?;
            print_device(&device, json, "Released")
        }
        DeviceVerb::Install {
            path,
            no_source_lines,
        } => {
            // Joining keeps a path that is already absolute.
            let path = std::env::current_dir()
                .map(|dir| dir.join(&path))
                .map_err(|e| (format!("Bad path {}: {e}", path.display()), 1))?;
            let body = DeviceInstallRequest {
                path: path.to_string_lossy().into_owned(),
                no_source_lines,
            };
            let installed: DeviceInstallResponse = post(&format!("{url}/install"), &body).await?;
            if json {
                return print_json(&installed);
            }
            success("Installed");
            Ok(())
        }
    }
}
