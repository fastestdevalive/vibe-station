//! Executes the MCP tools. Access levels are enforced by
//! [`vst_routes::sessions::mcp_gate`]; this module parses arguments, runs the
//! reads, keeps slow writes running past the request, and redacts the daemon's
//! own tokens from everything returned.

mod read;
mod replies;
mod write;

use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::sync::watch;
use tokio::time::Instant;
use vst_mcp::tools as names;
use vst_routes::sessions::mcp_gate::McpCaller;
use vst_types::rest::mcp::McpWaitingAgent;

use super::address::cf_named;
use super::contracts::{GrantCtx, Tools};
use super::supervisor::Markers;
use super::McpDeps;

/// A write still running after this is answered with a "still working" note.
/// Must stay below the public process's `CALL_TIMEOUT`
/// (`vst-mcp/src/daemon_client.rs`), or the note is never delivered.
const SLOW_WRITE: Duration = Duration::from_secs(45);
/// How long a successful create is returned again to an identical call.
const REPEAT_WINDOW: Duration = Duration::from_secs(120);
/// Queued turn ids remembered per app and agent.
const MAX_REMEMBERED_TURNS: usize = 100;

const SETTINGS_UNREADABLE: &str = "Couldn't read vibe-station's settings. Try again.";
const WRITE_FAILED: &str = "Something went wrong. Use list_agents to check.";

type Outcome = Result<Value, String>;

struct Flight {
    result: watch::Receiver<Option<Outcome>>,
    /// Set once a result that may be repeated is in.
    finished: Option<Instant>,
}

/// State shared with the tasks that outlive a request.
struct Ctx {
    deps: McpDeps,
    /// (app, digest of tool and arguments) → the call in flight.
    flights: Mutex<HashMap<(String, Vec<u8>), Flight>>,
    /// (app, agent) → turns that app queued, so stop can cancel only those.
    queued: Mutex<HashMap<(String, String), Vec<String>>>,
    /// One delivery at a time per agent, so a pane check stays true until the
    /// paste is submitted.
    delivery: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct ToolHost {
    ctx: Arc<Ctx>,
}

impl ToolHost {
    pub fn new(deps: &McpDeps) -> Self {
        Self {
            ctx: Arc::new(Ctx {
                deps: deps.clone(),
                flights: Mutex::default(),
                queued: Mutex::default(),
                delivery: Mutex::default(),
            }),
        }
    }
}

/// Removes a flight whose task died before finishing.
struct FlightGuard {
    ctx: Arc<Ctx>,
    key: Option<(String, Vec<u8>)>,
}

impl Drop for FlightGuard {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            lock(&self.ctx.flights).remove(&key);
        }
    }
}

/// Identifies a write call without keeping its text.
struct WriteKey {
    key: (String, Vec<u8>),
    /// Return a successful result again for [`REPEAT_WINDOW`].
    repeat: bool,
    late_note: &'static str,
}

/// Object keys sorted, so argument order doesn't matter.
fn canonical(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            Value::Array(
                keys.into_iter()
                    .map(|k| json!([k, canonical(&map[k])]))
                    .collect(),
            )
        }
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        other => other.clone(),
    }
}

impl WriteKey {
    fn new(caller: &McpCaller, tool: &str, args: &Value) -> Self {
        let text = json!([tool, canonical(args)]).to_string();
        let digest = ring::digest::digest(&ring::digest::SHA256, text.as_bytes());
        let create = tool == names::CREATE_WORKTREE || tool == names::START_AGENT;
        Self {
            key: (caller.client_id.clone(), digest.as_ref().to_vec()),
            repeat: create,
            late_note: if create {
                "Still creating. Use list_agents to check."
            } else {
                "Still working on it. Use list_agents to check."
            },
        }
    }
}

impl Ctx {
    /// The identical call in flight (or a repeatable result), if any.
    fn join(&self, key: &WriteKey) -> Option<watch::Receiver<Option<Outcome>>> {
        let mut flights = lock(&self.flights);
        flights.retain(|_, f| f.finished.map_or(true, |at| at.elapsed() < REPEAT_WINDOW));
        flights.get(&key.key).map(|f| f.result.clone())
    }

    /// Run `work` in its own task (unless the same call got there first) and
    /// wait for it, up to [`SLOW_WRITE`].
    async fn run_write<F>(self: &Arc<Self>, key: WriteKey, work: F) -> Outcome
    where
        F: Future<Output = Outcome> + Send + 'static,
    {
        let rx = {
            let mut flights = lock(&self.flights);
            match flights.get(&key.key) {
                Some(flight) => flight.result.clone(),
                None => {
                    let (tx, rx) = watch::channel(None);
                    flights.insert(
                        key.key.clone(),
                        Flight {
                            result: rx.clone(),
                            finished: None,
                        },
                    );
                    let mut guard = FlightGuard {
                        ctx: self.clone(),
                        key: Some(key.key.clone()),
                    };
                    let repeat = key.repeat;
                    tokio::spawn(async move {
                        let outcome = work.await;
                        if repeat && outcome.is_ok() {
                            if let Some(done) = guard.key.take() {
                                if let Some(f) = lock(&guard.ctx.flights).get_mut(&done) {
                                    f.finished = Some(Instant::now());
                                }
                            }
                        }
                        // A refusal or failure is never kept.
                        drop(guard);
                        let _ = tx.send(Some(outcome));
                    });
                    rx
                }
            }
        };
        wait_for(rx, key.late_note).await
    }

    fn delivery_lock(&self, session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        lock(&self.delivery)
            .entry(session_id.to_string())
            .or_default()
            .clone()
    }

    fn remember_turn(&self, client_id: &str, session_id: &str, turn_id: String) {
        let mut queued = lock(&self.queued);
        let turns = queued
            .entry((client_id.to_string(), session_id.to_string()))
            .or_default();
        turns.push(turn_id);
        if turns.len() > MAX_REMEMBERED_TURNS {
            turns.remove(0);
        }
    }

    fn take_turns(&self, client_id: &str, session_id: &str) -> Vec<String> {
        lock(&self.queued)
            .remove(&(client_id.to_string(), session_id.to_string()))
            .unwrap_or_default()
    }
}

async fn wait_for(mut rx: watch::Receiver<Option<Outcome>>, late_note: &str) -> Outcome {
    match tokio::time::timeout(SLOW_WRITE, rx.wait_for(Option::is_some)).await {
        Ok(Ok(done)) => done
            .clone()
            .unwrap_or_else(|| Err(WRITE_FAILED.to_string())),
        Ok(Err(_)) => Err(WRITE_FAILED.to_string()),
        Err(_) => Ok(json!({ "ok": true, "note": late_note })),
    }
}

// ── Redaction ───────────────────────────────────────────────────────────────

/// The daemon's own secrets, which never reach an app.
#[derive(Default)]
struct Secrets(Vec<String>);

impl Secrets {
    /// A file that doesn't exist holds no secret; one that can't be read or
    /// understood means nothing can be returned.
    fn load(deps: &McpDeps) -> Result<Self, String> {
        let mut out = Secrets::default();
        if let Some(text) = read_optional(&deps.config_path)? {
            let config: Value =
                serde_json::from_str(&text).map_err(|_| SETTINGS_UNREADABLE.to_string())?;
            for key in ["cliToken", "tauriToken"] {
                out.add(config.get(key).and_then(Value::as_str));
            }
        }
        let tunnel = cf_named::token_path(&Markers::new(&deps.vst_home).dir);
        out.add(read_optional(&tunnel)?.as_deref());
        Ok(out)
    }

    fn add(&mut self, secret: Option<&str>) {
        // Anything shorter isn't a token, and replacing it would wreck text.
        if let Some(s) = secret.map(str::trim).filter(|s| s.len() >= 8) {
            self.0.push(s.to_string());
        }
    }

    fn redact(&self, text: &str) -> String {
        let mut out = text.to_string();
        for secret in &self.0 {
            out = redact_one(&out, secret);
        }
        out
    }

    fn redact_value(&self, value: &mut Value) {
        match value {
            Value::String(s) => *s = self.redact(s),
            Value::Array(items) => items.iter_mut().for_each(|v| self.redact_value(v)),
            Value::Object(map) => map.values_mut().for_each(|v| self.redact_value(v)),
            _ => {}
        }
    }
}

fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(SETTINGS_UNREADABLE.to_string()),
    }
}

/// Replace `secret` wherever it appears, including where a Terminal screen
/// wrapped it over several lines.
fn redact_one(text: &str, secret: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let Some(first) = secret.chars().next() else {
        return text.to_string();
    };
    while let Some(at) = rest.find(first) {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        match wrapped_prefix_len(rest, secret) {
            Some(len) => {
                out.push_str("[redacted]");
                rest = &rest[len..];
            }
            None => {
                out.push(first);
                rest = &rest[first.len_utf8()..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Bytes of `text` that spell `secret`, skipping line breaks inside it.
fn wrapped_prefix_len(text: &str, secret: &str) -> Option<usize> {
    let mut want = secret.chars().peekable();
    for (i, c) in text.char_indices() {
        if want.peek() == Some(&c) {
            want.next();
            if want.peek().is_none() {
                return Some(i + c.len_utf8());
            }
        } else if c != '\n' && c != '\r' {
            return None;
        }
    }
    None
}

// ── Dispatch ────────────────────────────────────────────────────────────────

/// What each tool can't be called without.
fn required_fields(tool: &str) -> &'static str {
    match tool {
        names::CREATE_WORKTREE => "projectId, prompt, and either modeId or harness",
        names::START_AGENT => "prompt, one of projectId, worktreeId or vibeId, and either modeId or harness (optional in a Vibe)",
        names::SEND_MESSAGE => "agentId, text",
        names::READ_REPLIES | names::STOP_AGENT | names::RESUME_AGENT => "agentId",
        _ => "none",
    }
}

fn parse<T: DeserializeOwned>(tool: &str, args: &Value) -> Result<T, String> {
    let args = if args.is_null() {
        json!({})
    } else {
        args.clone()
    };
    // The serde error can quote an argument's value; don't pass it on.
    serde_json::from_value(args).map_err(|_| {
        format!(
            "Invalid arguments for {tool}. Required fields: {}.",
            required_fields(tool)
        )
    })
}

impl ToolHost {
    async fn dispatch(
        &self,
        caller: McpCaller,
        tool: &str,
        args: Value,
        secrets: &Secrets,
    ) -> Outcome {
        let ctx = &self.ctx;
        match tool {
            names::LIST_PROJECTS => read::list_projects(ctx).await,
            names::LIST_VIBES => read::list_vibes(ctx).await,
            names::LIST_WORKTREES => read::list_worktrees(ctx, parse(tool, &args)?).await,
            names::LIST_AGENTS => read::list_agents(ctx, &caller, parse(tool, &args)?).await,
            names::LIST_MODES => read::list_modes(ctx).await,
            names::READ_REPLIES => replies::read_replies(ctx, parse(tool, &args)?, secrets).await,
            names::CREATE_WORKTREE => write::create_worktree(ctx, caller, args).await,
            names::START_AGENT => write::start_agent(ctx, caller, args).await,
            names::SEND_MESSAGE => write::send_message(ctx, caller, args).await,
            names::STOP_AGENT => write::stop_agent(ctx, caller, args).await,
            names::RESUME_AGENT => write::resume_agent(ctx, caller, args).await,
            _ => Err("Unknown tool.".to_string()),
        }
    }
}

#[async_trait]
impl Tools for ToolHost {
    async fn call(&self, grant: GrantCtx, tool: &str, args: Value) -> Outcome {
        let mut secrets = Secrets::load(&self.ctx.deps)?;
        let caller = McpCaller {
            client_id: grant.client_id,
            client_name: grant.client_name,
            access: grant.access,
        };
        let outcome = self.dispatch(caller, tool, args, &secrets).await;
        // A long call can outlive a token; redact the old and the new.
        secrets.0.extend(Secrets::load(&self.ctx.deps)?.0);
        match outcome {
            Ok(mut value) => {
                secrets.redact_value(&mut value);
                Ok(value)
            }
            Err(message) => Err(secrets.redact(&message)),
        }
    }

    async fn waiting_agents(&self, client_id: &str) -> Vec<McpWaitingAgent> {
        read::waiting_agents(&self.ctx, client_id).await
    }
}

#[cfg(test)]
mod tests {
    use super::Secrets;
    use serde_json::json;

    #[test]
    fn redaction_removes_a_token_even_when_a_screen_wrapped_it() {
        let mut secrets = Secrets::default();
        secrets.add(Some("tok-abcdef123456"));
        let mut value = json!({"messages": [{"text": "a tok-abcdef123456 b tok-abc\ndef123456."}]});
        secrets.redact_value(&mut value);
        assert_eq!(value["messages"][0]["text"], "a [redacted] b [redacted].");
    }
}
