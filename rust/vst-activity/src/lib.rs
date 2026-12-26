//! `vst-activity` — the single owner of per-session `lastActivityAt` / `lastTool`
//! / `lastLine` (never log the line: it is the agent's own reply text).
//!
//! Producers (`vst-agents` Rich Chat, `vst-lifecycle` terminal poller) call
//! [`ActivitySink::record`] on every sign of life; this crate coalesces those
//! calls with a leading + trailing throttle (at most one persisted write and one
//! `session:activity` broadcast per session per [`THROTTLE`], except for
//! `turn_ended` and `clear_line`, which flush at once) and is the only
//! writer of these columns. No poll loop: a trailing flush is one
//! `tokio::time::sleep` armed by the first record inside the window. Every write
//! goes through [`flush`], serialised per session.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::time::Instant;
use vst_store::StoreHandle;
use vst_types::activity::{ActivitySink, Cleared, ToolActivity};
use vst_types::{Broadcaster, HomeId, ServerEvent};

/// Minimum spacing between flushes for one session.
pub const THROTTLE: Duration = Duration::from_secs(5);

/// Entries with no record for this long (and nothing pending) are evicted so
/// the map cannot grow with every session ever seen.
pub const IDLE_EVICT: Duration = Duration::from_secs(10 * 60);

struct Entry {
    home: HomeId,
    /// ISO time of the most recent `record`.
    at: String,
    /// When the most recent `record` arrived (for idle eviction).
    last_seen: Instant,
    /// Most recent tool call.
    tool: Option<ToolActivity>,
    /// `tool` changed since the last snapshot (only then is it persisted and
    /// broadcast; an identical repeat is a no-op for this field).
    tool_pending: bool,
    /// Latest message line (`""` = cleared).
    line: Option<String>,
    /// `line` changed since the last snapshot.
    line_pending: bool,
    /// Turn-end stamp not yet written.
    turn_ended_at: Option<String>,
    /// Something arrived since the last snapshot.
    dirty: bool,
    last_flush: Option<Instant>,
    timer_armed: bool,
    /// Held by [`flush`] across its write, so writes land in order.
    gate: Arc<tokio::sync::Mutex<()>>,
}

struct Inner {
    store: StoreHandle,
    broadcaster: Broadcaster,
    entries: Mutex<HashMap<String, Entry>>,
}

/// Throttled writer + broadcaster of session activity.
#[derive(Clone)]
pub struct ActivityTracker {
    inner: Arc<Inner>,
}

impl ActivityTracker {
    pub fn new(store: StoreHandle, broadcaster: Broadcaster) -> Arc<Self> {
        Arc::new(Self {
            inner: Arc::new(Inner {
                store,
                broadcaster,
                entries: Mutex::new(HashMap::new()),
            }),
        })
    }

    /// Flush the session's pending changes in the background.
    fn spawn_flush(&self, session_id: String) -> tokio::task::JoinHandle<()> {
        let inner = self.inner.clone();
        tokio::spawn(async move { flush(&inner, session_id).await })
    }

    /// Arm the single trailing flush: sleep `due`, then flush whatever the
    /// entry holds by then (if anything changed).
    fn spawn_trailing(&self, session_id: String, due: Duration) {
        let inner = self.inner.clone();
        tokio::spawn(async move {
            tokio::time::sleep(due).await;
            {
                let mut map = inner.entries.lock().unwrap();
                let Some(e) = map.get_mut(&session_id) else {
                    return;
                };
                e.timer_armed = false;
                e.last_flush = Some(Instant::now());
                evict_idle(&mut map, Instant::now());
            }
            flush(&inner, session_id).await;
        });
    }
}

/// What one [`flush`] writes; `tool` and `line` are `Some` only when changed.
struct Snapshot {
    home: HomeId,
    at: String,
    tool: Option<ToolActivity>,
    line: Option<String>,
    turn_ended_at: Option<String>,
}

/// Drop entries idle past [`IDLE_EVICT`] with nothing pending.
fn evict_idle(map: &mut HashMap<String, Entry>, now: Instant) {
    map.retain(|_, e| e.timer_armed || e.dirty || now.duration_since(e.last_seen) <= IDLE_EVICT);
}

/// The session's entry, created empty if missing, stamped as seen now.
fn touch<'a>(
    map: &'a mut HashMap<String, Entry>,
    home: &HomeId,
    session_id: &str,
    now: Instant,
) -> &'a mut Entry {
    let e = map.entry(session_id.to_string()).or_insert_with(|| Entry {
        home: home.clone(),
        at: String::new(),
        last_seen: now,
        tool: None,
        tool_pending: false,
        line: None,
        line_pending: false,
        turn_ended_at: None,
        dirty: false,
        last_flush: None,
        timer_armed: false,
        gate: Arc::default(),
    });
    e.at = now_iso();
    e.dirty = true;
    e.last_seen = now;
    e
}

impl Entry {
    /// A snapshot if something changed since the last one.
    fn take_snapshot(&mut self) -> Option<Snapshot> {
        if !self.dirty {
            return None;
        }
        self.dirty = false;
        Some(Snapshot {
            home: self.home.clone(),
            at: self.at.clone(),
            tool: std::mem::take(&mut self.tool_pending)
                .then(|| self.tool.clone())
                .flatten(),
            line: std::mem::take(&mut self.line_pending)
                .then(|| self.line.clone())
                .flatten(),
            turn_ended_at: self.turn_ended_at.take(),
        })
    }
}

/// Persist + broadcast whatever the session has pending. The snapshot is taken
/// inside the session's gate, so whichever flush runs first carries the latest
/// state and an older one can never land after it.
async fn flush(inner: &Inner, session_id: String) {
    let gate = match inner.entries.lock().unwrap().get(&session_id) {
        Some(e) => e.gate.clone(),
        None => return,
    };
    let _ordered = gate.lock().await;
    let snap = inner
        .entries
        .lock()
        .unwrap()
        .get_mut(&session_id)
        .and_then(Entry::take_snapshot);
    let Some(snap) = snap else {
        return;
    };
    match inner
        .store
        .update_session_activity(
            &snap.home,
            &session_id,
            &snap.at,
            snap.tool.as_ref(),
            snap.line.as_deref(),
            snap.turn_ended_at.as_deref(),
        )
        .await
    {
        Ok(true) => inner.broadcaster.send(ServerEvent::SessionActivity {
            session_id,
            last_activity_at: snap.at,
            last_line: snap.line,
            last_tool: snap.tool,
            last_turn_ended_at: snap.turn_ended_at,
        }),
        Ok(false) => {
            inner.entries.lock().unwrap().remove(&session_id);
        }
        Err(e) => tracing::warn!(session = %session_id, error = %e, "activity write failed"),
    }
}

impl ActivitySink for ActivityTracker {
    fn record(&self, home: &HomeId, session_id: &str) {
        self.record_inner(home, session_id, None, None);
    }

    fn record_tool(&self, home: &HomeId, session_id: &str, tool: ToolActivity) {
        self.record_inner(home, session_id, Some(tool), None);
    }

    fn record_line(&self, home: &HomeId, session_id: &str, line: String) {
        self.record_inner(home, session_id, None, Some(line));
    }

    fn clear_line(&self, home: &HomeId, session_id: &str) -> Cleared {
        {
            let now = Instant::now();
            let mut map = self.inner.entries.lock().unwrap();
            let e = touch(&mut map, home, session_id, now);
            e.line = Some(String::new());
            e.line_pending = true;
            e.last_flush = Some(now);
            evict_idle(&mut map, now);
        }
        // Spawned, so the clear happens even if the caller drops the future.
        let flushed = self.spawn_flush(session_id.to_string());
        Box::pin(async move {
            if let Err(e) = flushed.await {
                tracing::warn!(error = %e, "activity flush task failed");
            }
        })
    }

    fn forget(&self, session_id: &str) {
        let mut map = self.inner.entries.lock().unwrap();
        // Pending changes keep the entry: their flush is already on its way.
        if map.get(session_id).is_some_and(|e| !e.dirty) {
            map.remove(session_id);
        }
    }

    fn turn_ended(&self, home: &HomeId, session_id: &str) {
        {
            let now = Instant::now();
            let mut map = self.inner.entries.lock().unwrap();
            let e = touch(&mut map, home, session_id, now);
            e.home = home.clone();
            e.turn_ended_at = Some(e.at.clone());
            e.last_flush = Some(now);
            evict_idle(&mut map, now);
        }
        self.spawn_flush(session_id.to_string());
    }
}

impl ActivityTracker {
    fn record_inner(
        &self,
        home: &HomeId,
        session_id: &str,
        tool: Option<ToolActivity>,
        line: Option<String>,
    ) {
        let now = Instant::now();
        let mut map = self.inner.entries.lock().unwrap();
        let e = touch(&mut map, home, session_id, now);
        if let Some(t) = tool {
            if e.tool.as_ref() != Some(&t) {
                e.tool = Some(t);
                e.tool_pending = true;
            }
        }
        if let Some(l) = line {
            if e.line.as_ref() != Some(&l) {
                e.line = Some(l);
                e.line_pending = true;
            }
        }
        if e.timer_armed {
            return; // a trailing flush is already pending and will pick this up
        }
        let due = e
            .last_flush
            .map_or(Duration::ZERO, |t| THROTTLE.saturating_sub(now - t));
        if due.is_zero() {
            // Leading edge: flush now. Does not touch `timer_armed`.
            e.last_flush = Some(now);
            evict_idle(&mut map, now);
            drop(map);
            self.spawn_flush(session_id.to_string());
        } else {
            e.timer_armed = true;
            drop(map);
            self.spawn_trailing(session_id.to_string(), due);
        }
    }
}

fn now_iso() -> String {
    let d = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = d.as_secs();
    let (sec, min, hour) = (secs % 60, (secs / 60) % 60, (secs / 3600) % 24);
    let (y, mo, day) = civil_from_days((secs / 86400) as i64);
    format!(
        "{y:04}-{mo:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{:03}Z",
        d.subsec_millis()
    )
}

/// Days since 1970-01-01 -> (year, month, day) (Howard Hinnant's algorithm).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests;
