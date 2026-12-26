//! WS broadcaster — connection registry + `ServerEvent` receiver-side fan-out.
//!
//! Ports `daemon/src/broadcaster.ts` (receiver side). Connections register /
//! unregister themselves on open/close. `broadcast_all` sends to every live
//! connection; `notify_session` sends to subscribers of a session;
//! `broadcast_worktree` sends to connections watching a worktree tree.
//!
//! The `ServerEvent`/`Broadcaster` sender-side types live in
//! `vst_types::events` (part 00). This module owns the **receiver** side:
//! [`spawn_event_fanout`] subscribes to the `Broadcaster`, converts each
//! `ServerEvent` to a `ServerMessage` (via [`From`]), and routes it to the
//! connections that care.

use std::collections::HashSet;
use std::sync::{Arc, RwLock};

use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::ws::ServerMessage;

use crate::connection::WsConnection;

/// The WS close code the daemon uses to signal "auth expired / revoked" to the
/// client. The web-ui maps exactly this code (4401) to its login gate
/// (`web-ui/src/api/client.ts`); every other close code is treated as a normal
/// disconnect that triggers reconnect. Only auth-caused closes (revoke,
/// expiry) may ever use it — server restarts, normal client-initiated closes,
/// and network errors must keep whatever code/behaviour they use today.
pub const AUTH_EXPIRED_CLOSE_CODE: u16 = 4401;
/// Human-readable reason sent alongside [`AUTH_EXPIRED_CLOSE_CODE`].
pub const AUTH_EXPIRED_CLOSE_REASON: &str = "Session expired or revoked";

/// Close a connection's socket with the auth-expired close code. Shared by the
/// revoke routes (`revoke_session` / `revoke_browser` in `vst-routes`) and the
/// periodic expiry sweep so both emit the exact code the client maps to its
/// login screen, without duplicating the close logic.
pub fn close_auth_expired(conn: &WsConnection) {
    conn.sink()
        .close(AUTH_EXPIRED_CLOSE_CODE, AUTH_EXPIRED_CLOSE_REASON);
}

/// An observer called whenever the number of connected WS clients changes
/// (on connect and disconnect, with the new count).
pub type ConnectionObserver = Arc<dyn Fn(usize) + Send + Sync>;

/// A hook called when a file watcher observes a tree change for a worktree.
pub type TreeChangeHook = Arc<dyn Fn(&str) + Send + Sync>;

/// The connection registry (broadcaster receiver side).
///
/// (Token-level remote-session tracking — `TokenSession`, `remote:connected`/
/// `remote:disconnected` — is a separate concern wired in `vst-daemon` via
/// auth-state; this crate's broadcaster owns the connection set and the
/// `ServerEvent` → `ServerMessage` fan-out.)
#[derive(Default)]
pub struct WsHub {
    connections: RwLock<HashSet<WsConnection>>,
    /// Sockets that revoke and expiry must be able to close but that get no
    /// broadcasts and don't count as clients (device video).
    cut_only: RwLock<HashSet<WsConnection>>,
    connection_observers: RwLock<Vec<ConnectionObserver>>,
}

impl WsHub {
    pub fn new() -> Self {
        Self::default()
    }

    /// Bind an observer called on every connect and disconnect with the new count.
    pub fn bind_connection_observer(&self, observer: ConnectionObserver) {
        self.connection_observers.write().unwrap().push(observer);
    }

    fn notify_connection_observers(&self, count: usize) {
        let observers = self.connection_observers.read().unwrap().clone();
        for obs in observers {
            obs(count);
        }
    }

    /// Register a connection for broadcasts.
    pub fn register_connection(&self, conn: &WsConnection) {
        let count = {
            let mut conns = self.connections.write().unwrap();
            conns.insert(conn.clone());
            conns.len()
        };
        self.notify_connection_observers(count);
    }

    /// Unregister a connection from broadcasts.
    pub fn unregister_connection(&self, conn: &WsConnection) {
        let count = {
            let mut conns = self.connections.write().unwrap();
            conns.remove(conn);
            conns.len()
        };
        self.notify_connection_observers(count);
    }

    pub fn register_cut_only(&self, conn: &WsConnection) {
        self.cut_only.write().unwrap().insert(conn.clone());
    }

    pub fn unregister_cut_only(&self, conn: &WsConnection) {
        self.cut_only.write().unwrap().remove(conn);
    }

    /// Invoke `f` for every socket an auth change may have to close: broadcast
    /// connections and cut-only ones.
    pub fn for_each_auth_connection(&self, f: impl Fn(&WsConnection)) {
        self.for_each_connection(&f);
        for conn in self.cut_only.read().unwrap().iter() {
            f(conn);
        }
    }

    /// Number of live WS connections (used by the harness-limits scheduler's
    /// "any client?" gate).
    pub fn connection_count(&self) -> usize {
        self.connections.read().unwrap().len()
    }

    /// Invoke `f` for every live connection.
    pub fn for_each_connection(&self, f: impl Fn(&WsConnection)) {
        for conn in self.connections.read().unwrap().iter() {
            f(conn);
        }
    }

    /// Send to the one connection with this id; a gone connection gets nothing.
    pub fn send_to(&self, conn_id: &str, msg: &ServerMessage) {
        self.for_each_connection(|conn| {
            if conn.id() == conn_id {
                conn.send(msg);
            }
        });
    }

    /// Broadcast an event to all connected clients.
    pub fn broadcast_all(&self, msg: &ServerMessage) {
        for conn in self.connections.read().unwrap().iter() {
            conn.send(msg);
        }
    }

    /// Broadcast an event to all connections watching a specific worktree.
    pub fn broadcast_worktree(&self, worktree_id: &str, msg: &ServerMessage) {
        let prefix = format!(
            "tree:{}:",
            crate::services::file_search::index_key(
                vst_types::ws::WatchScope::Worktree,
                worktree_id
            )
        );
        for conn in self.connections.read().unwrap().iter() {
            if conn
                .tree_watch_keys()
                .iter()
                .any(|k| k.starts_with(&prefix))
            {
                conn.send(msg);
            }
        }
    }

    /// Send an event to subscribers of a specific session.
    pub fn notify_session(&self, session_id: &str, msg: &ServerMessage) {
        for conn in self.connections.read().unwrap().iter() {
            if conn.is_subscribed_to(session_id) {
                conn.send(msg);
            }
        }
    }

    /// Close every live connection whose token has passed `token_expires_at`,
    /// using the auth-expired close code (`close_auth_expired`). Sockets without
    /// an expiry (cli / tauri, or no token at all) are left untouched. Returns
    /// how many connections were closed. The periodic sweep in `vst-daemon`
    /// calls this so a socket opened before expiry cannot outlive its token.
    pub fn close_expired_auth(&self, now_ms: i64) -> usize {
        let closed = std::cell::Cell::new(0);
        self.for_each_auth_connection(|conn| {
            // Skip sockets we've already asked to close (they may still be in
            // the registry until the read loop tears them down) — otherwise the
            // sweep would re-report them every tick.
            if conn.closed().is_some() {
                return;
            }
            let expired = conn.token_expires_at().is_some_and(|exp| exp <= now_ms);
            if expired {
                close_auth_expired(conn);
                closed.set(closed.get() + 1);
            }
        });
        closed.get()
    }

    /// Force-detach every connection's open stream on `session_id`, each under
    /// its own session lock (mirrors `sessionClose`).
    pub async fn force_close_session_streams(&self, session_id: &str) {
        let conns: Vec<WsConnection> = self.connections.read().unwrap().iter().cloned().collect();
        for conn in conns {
            let sid = session_id.to_string();
            let c = conn.clone();
            let lock_conn = c.clone();
            let sid_arg = sid.clone();
            lock_conn
                .with_session_lock(&sid_arg, move || {
                    let c = c.clone();
                    let sid = sid.clone();
                    async move {
                        let entry = c.open_stream_entry(&sid);
                        if let Some(entry) = entry {
                            let _ = entry.stream.detach(&entry.subscriber_id).await;
                            if let Some(current) = c.open_stream_entry(&sid) {
                                if current.subscriber_id == entry.subscriber_id {
                                    c.unregister_open_stream(&sid);
                                }
                            }
                        }
                    }
                })
                .await;
        }
    }
}

/// Convert a broadcast `ServerEvent` into the wire `ServerMessage` it fans out
/// to connections.
///
/// Not a `From` impl because both `ServerEvent` and `ServerMessage` are foreign
/// types (orphan rule) — a free function avoids the impl conflict.
pub fn server_event_to_message(e: ServerEvent) -> ServerMessage {
    match e {
        ServerEvent::DevicesChanged { list } => ServerMessage::DevicesChanged { list },
        ServerEvent::SessionCreated {
            session_id,
            worktree_id,
            project_id,
            vibe_id,
            session_type,
            mode,
            snapshot,
            parent_session_id,
        } => ServerMessage::SessionCreated {
            session_id,
            worktree_id,
            project_id,
            vibe_id,
            session_type,
            mode,
            snapshot,
            parent_session_id,
        },
        ServerEvent::SessionActivity {
            session_id,
            last_activity_at,
            last_line,
            last_tool,
            last_turn_ended_at,
        } => ServerMessage::SessionActivity {
            session_id,
            last_activity_at,
            last_line,
            last_tool,
            last_turn_ended_at,
        },
        ServerEvent::SessionViewed {
            session_id,
            last_viewed_at,
        } => ServerMessage::SessionViewed {
            session_id,
            last_viewed_at,
        },
        ServerEvent::SessionState {
            session_id,
            state,
            reason,
        } => ServerMessage::SessionState {
            session_id,
            state,
            reason,
        },
        ServerEvent::SessionUpdated {
            session_id,
            pinned_at,
            channel,
            name,
            archived_at,
            sort_order,
            pr,
            superseded_by,
            is_main,
            parent_session_id,
            worktree_id,
            draft_prompt,
            draft_config,
            mode_id,
            mode_icon,
        } => ServerMessage::SessionUpdated {
            session_id,
            pinned_at,
            channel,
            name,
            archived_at,
            sort_order,
            pr: pr.map(|p| *p),
            superseded_by,
            is_main,
            parent_session_id,
            worktree_id,
            draft_prompt,
            draft_config: draft_config.map(|v| *v),
            mode_id,
            mode_icon,
        },
        ServerEvent::SessionDeleted { session_id } => ServerMessage::SessionDeleted { session_id },
        ServerEvent::ProjectCreated { project } => ServerMessage::ProjectCreated { project },
        ServerEvent::ProjectDeleted { project_id } => ServerMessage::ProjectDeleted { project_id },
        ServerEvent::ProjectUpdated { project } => ServerMessage::ProjectUpdated { project },
        ServerEvent::WorktreeCreated { worktree } => ServerMessage::WorktreeCreated { worktree },
        ServerEvent::WorktreeDeleted { worktree_id } => {
            ServerMessage::WorktreeDeleted { worktree_id }
        }
        ServerEvent::WorktreeUpdated { worktree } => ServerMessage::WorktreeUpdated { worktree },
        ServerEvent::SessionPermissions(p) => ServerMessage::SessionPermissions(p),
        ServerEvent::WorktreeDiffStat {
            worktree_id,
            insertions,
            deletions,
            state,
            rev,
            hint,
        } => ServerMessage::WorktreeDiffStat {
            worktree_id,
            insertions,
            deletions,
            state,
            rev,
            hint,
        },
        ServerEvent::WorktreeHead {
            worktree_id,
            head_sha,
            base_sha,
            rev,
        } => ServerMessage::WorktreeHead {
            worktree_id,
            head_sha,
            base_sha,
            rev,
        },
        ServerEvent::OrderedListUpdated {
            scope_key,
            item_ids,
            updated_at,
        } => ServerMessage::OrderedListUpdated {
            scope_key,
            item_ids,
            updated_at,
        },
        ServerEvent::FolderChanged { folder } => ServerMessage::FolderChanged { folder },
        ServerEvent::BaseLayout {
            base_kind,
            base_id,
            dir,
            rev,
            client_id,
        } => ServerMessage::BaseLayout {
            base_kind,
            base_id,
            dir,
            rev,
            client_id,
        },
        ServerEvent::ModeCreated { mode } => ServerMessage::ModeCreated { mode },
        ServerEvent::ModeUpdated { mode } => ServerMessage::ModeUpdated { mode },
        ServerEvent::ModeDeleted { mode_id } => ServerMessage::ModeDeleted { mode_id },
        ServerEvent::FileOpen { worktree_id, path } => {
            ServerMessage::FileOpen { worktree_id, path }
        }
        ServerEvent::Navigate {
            project_id,
            worktree_id,
            dir,
            space_id,
            new_window,
        } => ServerMessage::Navigate {
            project_id,
            worktree_id,
            dir,
            space_id,
            new_window,
        },
        ServerEvent::OpenFilesChanged {
            worktree_id,
            project_id,
            paths,
            client_id,
        } => ServerMessage::OpenFilesChanged {
            worktree_id,
            project_id,
            paths,
            client_id,
        },
        ServerEvent::SettingsThemeUpdated {
            theme_id,
            markdown_style,
            file_scroll_map,
            compact_tool_blocks,
            enter_is_send_now,
        } => ServerMessage::SettingsThemeUpdated {
            theme_id,
            markdown_style,
            file_scroll_map,
            compact_tool_blocks,
            enter_is_send_now,
        },
        ServerEvent::OobeStateUpdated { completed } => {
            ServerMessage::OobeStateUpdated { completed }
        }
        ServerEvent::SessionScheduledChanged {
            session_id,
            scheduled_sends,
            scheduled_failed,
            scheduled_turn_ids,
            scheduled_sent,
        } => ServerMessage::SessionScheduled {
            session_id,
            scheduled_sends,
            scheduled_failed,
            scheduled_turn_ids,
            scheduled_sent,
        },
        ServerEvent::SessionTasksChanged {
            session_id,
            rev,
            tasks,
        } => ServerMessage::SessionTasks {
            session_id,
            rev,
            tasks,
        },
        ServerEvent::SessionHistoryChanged {
            session_id,
            removed_turn_ids,
            reload,
        } => ServerMessage::SessionHistoryChanged {
            session_id,
            removed_turn_ids,
            reload,
        },
        ServerEvent::DraftTextChanged {
            scope,
            text,
            revision,
            updated_at,
            client_id,
        } => ServerMessage::DraftText {
            scope,
            text,
            revision,
            updated_at,
            client_id,
        },
        ServerEvent::DashboardGroupingChanged {
            grouping,
            revision,
            updated_at,
            client_id,
        } => ServerMessage::DashboardGrouping {
            grouping,
            revision,
            updated_at,
            client_id,
        },
        ServerEvent::DashboardLayoutChanged {
            expanded_worktrees,
            hidden_direct_agent_projects,
            hide_direct_agents_on_home,
            revision,
            updated_at,
            client_id,
        } => ServerMessage::DashboardLayout {
            expanded_worktrees,
            hidden_direct_agent_projects,
            hide_direct_agents_on_home,
            revision,
            updated_at,
            client_id,
        },
        ServerEvent::LimitsUpdated { limits } => ServerMessage::LimitsUpdated { limits },
        ServerEvent::ArtifactUpserted {
            scope_kind,
            scope_id,
            rev,
            rows,
        } => ServerMessage::ArtifactUpserted {
            scope_kind,
            scope_id,
            rev,
            rows,
        },
        ServerEvent::ArtifactRemoved {
            scope_kind,
            scope_id,
            rev,
            ids,
            reason,
        } => ServerMessage::ArtifactRemoved {
            scope_kind,
            scope_id,
            rev,
            ids,
            reason,
        },
        ServerEvent::CommentThreadsChanged {
            scope_kind,
            scope_id,
            upserted,
            deleted,
        } => ServerMessage::CommentThreadsChanged {
            scope_kind,
            scope_id,
            upserted,
            deleted,
        },
        ServerEvent::TerminalDeliveryUpdated { delivery } => {
            ServerMessage::TerminalDeliveryUpdated { delivery }
        }
        ServerEvent::UpdateAvailable { status } => ServerMessage::UpdateAvailable { status },
        ServerEvent::UpdateProgress { status } => ServerMessage::UpdateProgress { status },
        ServerEvent::UpdateInstalled { status } => ServerMessage::UpdateInstalled { status },
        ServerEvent::UpdateChanged { status } => ServerMessage::UpdateChanged { status },
        ServerEvent::DaemonRestarting => ServerMessage::DaemonRestarting,
        ServerEvent::BrowserCommand {
            conn_id: _,
            request_id,
            target_id,
            command,
            args,
        } => ServerMessage::BrowserCommand {
            request_id,
            target_id,
            command,
            args,
        },
        ServerEvent::BrowserOpen(open) => ServerMessage::BrowserOpen(open),
        ServerEvent::AccountUpdated { account } => ServerMessage::AccountUpdated { account },
        ServerEvent::AccountRemoved { cli, account_id } => {
            ServerMessage::AccountRemoved { cli, account_id }
        }
        ServerEvent::AccountLimited {
            cli,
            account_id,
            limited,
        } => ServerMessage::AccountLimited {
            cli,
            account_id,
            limited,
        },
        ServerEvent::AccountSignin {
            attempt_id,
            cli,
            account_id,
            state,
            email,
            plan,
            message,
        } => ServerMessage::AccountSignin {
            attempt_id,
            cli,
            account_id,
            state,
            email,
            plan,
            message,
        },
        ServerEvent::VibeUpserted { vibe } => ServerMessage::VibeUpserted { vibe },
        ServerEvent::VibeDeleted { vibe_id } => ServerMessage::VibeDeleted { vibe_id },
        ServerEvent::VibeExternal {
            vibe_id,
            file,
            changed_lines,
            previous,
        } => ServerMessage::VibeExternal {
            vibe_id,
            file,
            changed_lines,
            previous,
        },
        ServerEvent::SpaceUpserted { space } => ServerMessage::SpaceUpserted { space },
        ServerEvent::SpaceDeleted { space_id } => ServerMessage::SpaceDeleted { space_id },
        ServerEvent::SpaceMembers {
            space_id,
            rev,
            members,
        } => ServerMessage::SpaceMembers {
            space_id,
            rev,
            members,
        },
        ServerEvent::McpChanged { status } => ServerMessage::McpChanged { status },
    }
}

/// Spawn the receiver-side fan-out: subscribe to `broadcaster`, convert each
/// `ServerEvent` to a `ServerMessage`, and broadcast it to every connected
/// client.
///
/// This USED to special-case `SessionCreated`/`SessionState`/
/// `SessionUpdated`/`SessionDeleted` and route them only to connections that
/// had previously sent an explicit `subscribe` for that exact session id
/// (via `hub.notify_session`). That's wrong: `daemon/src/broadcaster.ts`
/// sends every single one of these through unconditional `broadcastAll`
/// (verified — grep shows zero TS call sites using `notifySession`, which
/// exists in `broadcaster.ts` but is never invoked anywhere in the
/// codebase). A **brand-new** session id can never be in any connection's
/// subscription set, so under the old routing a `session:created` for a
/// freshly-created draft reached ZERO clients — live-reproduced against the
/// :7141 sandbox (WS tap showed zero frames for a draft-tab creation whose
/// REST call itself returned 200). This was bug #3: "draft tabs created in
/// an already-open worktree don't appear until refresh". Matching TS exactly
/// by always broadcasting fixes it, and also fixes the same silent-drop for
/// `session:updated` (draft prompt/name edits) and `session:deleted` against
/// any connection that hadn't subscribed.
pub fn spawn_event_fanout(
    hub: Arc<WsHub>,
    broadcaster: Broadcaster,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut rx = broadcaster.subscribe();
        loop {
            let event = match rx.recv().await {
                Ok(e) => e,
                // Dropped events are invisible to clients (a lost LAST event
                // leaves no later `rev` to reveal the gap): tell every
                // connection to refetch what it has loaded.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    hub.broadcast_all(&ServerMessage::WsResync);
                    continue;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };
            // An agent command must run in exactly one window.
            let only = match &event {
                ServerEvent::BrowserCommand { conn_id, .. } => Some(conn_id.clone()),
                _ => None,
            };
            let msg: ServerMessage = server_event_to_message(event);
            if let Some(conn_id) = only {
                hub.send_to(&conn_id, &msg);
                continue;
            }
            // Scheduled-send state is only meaningful to clients looking at that
            // session (chat open or explicit subscribe) — and can be sizeable —
            // so it is NOT fanned out to every connection.
            if let ServerMessage::SessionScheduled { session_id, .. }
            | ServerMessage::SessionTasks { session_id, .. } = &msg
            {
                hub.notify_session(session_id, &msg);
            } else {
                hub.broadcast_all(&msg);
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use vst_types::events::ServerEvent;
    use vst_types::limits::LimitsSnapshot;

    use crate::connection::{WsConnection, WsSinkHandle};

    use super::{close_auth_expired, server_event_to_message, WsHub, AUTH_EXPIRED_CLOSE_CODE};

    // Test-only helper; the nested Option<(u16, String)> is just "the close
    // frame the mock sink captured, if any" and isn't worth a named type here.
    #[allow(clippy::type_complexity)]
    fn conn_with_expiry(exp: Option<i64>) -> (WsConnection, Arc<Mutex<Option<(u16, String)>>>) {
        let closed = Arc::new(Mutex::new(None));
        let sink = WsSinkHandle::from_parts(
            Arc::new(Mutex::new(Vec::new())),
            Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            closed.clone(),
        );
        let conn = WsConnection::new(sink);
        conn.set_token_expires_at(exp);
        (conn, closed)
    }

    #[test]
    fn close_expired_auth_closes_only_expired_sockets_with_4401() {
        let hub = WsHub::new();
        let now_ms = 1_000_000;

        // Expired: expires_at <= now.
        let (expired, expired_closed) = conn_with_expiry(Some(now_ms));
        // Still valid: expires_at in the future.
        let (valid, valid_closed) = conn_with_expiry(Some(now_ms + 10_000));
        // No token / no expiry (cli/tauri): must be left untouched.
        let (no_expiry, no_expiry_closed) = conn_with_expiry(None);

        hub.register_connection(&expired);
        hub.register_connection(&valid);
        hub.register_connection(&no_expiry);

        let closed = hub.close_expired_auth(now_ms);
        assert_eq!(closed, 1);

        assert_eq!(
            *expired_closed.lock().unwrap(),
            Some((
                AUTH_EXPIRED_CLOSE_CODE,
                "Session expired or revoked".to_string()
            ))
        );
        assert_eq!(*valid_closed.lock().unwrap(), None);
        assert_eq!(*no_expiry_closed.lock().unwrap(), None);
    }

    #[test]
    fn cut_only_sockets_expire_but_get_no_broadcasts_or_count() {
        let hub = WsHub::new();
        let (video, closed) = conn_with_expiry(Some(1));
        hub.register_cut_only(&video);
        assert_eq!(hub.connection_count(), 0);
        assert_eq!(hub.close_expired_auth(2), 1);
        assert_eq!(
            closed.lock().unwrap().as_ref().map(|c| c.0),
            Some(AUTH_EXPIRED_CLOSE_CODE)
        );
        hub.unregister_cut_only(&video);
        assert_eq!(hub.close_expired_auth(2), 0);
    }

    #[test]
    fn close_auth_expired_uses_the_4401_code() {
        let (conn, closed) = conn_with_expiry(None);
        close_auth_expired(&conn);
        let state = closed.lock().unwrap().clone();
        assert_eq!(state.map(|(c, _)| c), Some(AUTH_EXPIRED_CLOSE_CODE));
    }

    #[test]
    fn close_expired_auth_skips_sockets_already_closed() {
        let hub = WsHub::new();
        let now_ms = 1_000_000;

        // An expired socket that has already been closed (e.g. by the revoke
        // route) must not be re-closed or re-counted by the sweep — it may still
        // be in the registry until the read loop tears it down.
        let (expired, expired_closed) = conn_with_expiry(Some(now_ms));
        close_auth_expired(&expired); // simulate the revoke path closing it first
        hub.register_connection(&expired);

        let closed = hub.close_expired_auth(now_ms);
        assert_eq!(closed, 0, "already-closed sockets should not be re-closed");
        assert_eq!(
            *expired_closed.lock().unwrap(),
            Some((
                AUTH_EXPIRED_CLOSE_CODE,
                "Session expired or revoked".to_string()
            )),
            "close code/reason from the original close must be preserved"
        );
    }

    #[test]
    fn limits_updated_event_maps_to_server_message() {
        let snapshot = LimitsSnapshot {
            host: "flat-box".into(),
            slots: vst_types::limits::default_slots(),
            harnesses: vec![],
        };
        let msg = server_event_to_message(ServerEvent::LimitsUpdated {
            limits: snapshot.clone(),
        });
        match msg {
            vst_types::ws::ServerMessage::LimitsUpdated { limits } => {
                assert_eq!(limits, snapshot, "payload must be preserved verbatim")
            }
            other => panic!("expected LimitsUpdated, got {other:?}"),
        }
    }

    #[test]
    fn worktree_diffstat_event_maps_to_server_message() {
        let event = ServerEvent::WorktreeDiffStat {
            worktree_id: "wt-1".into(),
            insertions: 7,
            deletions: 2,
            state: vst_types::rest::worktrees::DiffStatState::Ok,
            rev: 42,
            hint: Some("git worktree repair".into()),
        };
        let msg = server_event_to_message(event.clone());
        match msg {
            vst_types::ws::ServerMessage::WorktreeDiffStat {
                worktree_id,
                insertions,
                deletions,
                state,
                rev,
                hint,
            } => {
                assert_eq!(worktree_id, "wt-1");
                assert_eq!(insertions, 7);
                assert_eq!(deletions, 2);
                assert_eq!(state, vst_types::rest::worktrees::DiffStatState::Ok);
                assert_eq!(rev, 42);
                assert_eq!(hint.as_deref(), Some("git worktree repair"));
            }
            other => panic!("expected WorktreeDiffStat, got {other:?}"),
        }
    }

    #[test]
    fn worktree_head_event_maps_to_server_message() {
        let event = ServerEvent::WorktreeHead {
            worktree_id: "wt-1".into(),
            head_sha: Some("a".repeat(40)),
            base_sha: None,
            rev: 5,
        };
        let msg = server_event_to_message(event);
        match msg {
            vst_types::ws::ServerMessage::WorktreeHead {
                worktree_id,
                head_sha,
                base_sha,
                rev,
            } => {
                assert_eq!(worktree_id, "wt-1");
                assert_eq!(head_sha, Some("a".repeat(40)));
                assert_eq!(base_sha, None);
                assert_eq!(rev, 5);
            }
            other => panic!("expected WorktreeHead, got {other:?}"),
        }
    }

    #[test]
    fn connection_count_tracks_register_unregister() {
        let hub = WsHub::new();
        assert_eq!(hub.connection_count(), 0);

        let (conn, _closed) = conn_with_expiry(None);
        hub.register_connection(&conn);
        assert_eq!(hub.connection_count(), 1);

        let (conn2, _closed2) = conn_with_expiry(None);
        hub.register_connection(&conn2);
        assert_eq!(hub.connection_count(), 2);

        hub.unregister_connection(&conn);
        assert_eq!(hub.connection_count(), 1);

        hub.unregister_connection(&conn2);
        assert_eq!(hub.connection_count(), 0);
    }

    #[test]
    fn broadcast_worktree_delivers_to_matching_key() {
        use vst_types::ws::ServerMessage;

        let hub = WsHub::new();
        let sent = Arc::new(Mutex::new(Vec::new()));
        let conn = WsConnection::new(WsSinkHandle::from_parts(
            sent.clone(),
            Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            Arc::new(Mutex::new(None)),
        ));
        let watch_key = "tree:wt:mywt:".to_string();
        conn.register_tree_watcher(&watch_key, watch_key.clone());
        hub.register_connection(&conn);

        let msg = ServerMessage::SystemError {
            message: "test".into(),
        };
        hub.broadcast_worktree("mywt", &msg);

        let sent_msgs = sent.lock().unwrap();
        assert_eq!(sent_msgs.len(), 1);
    }

    #[test]
    fn server_event_account_variants_map() {
        use vst_types::accounts::{
            AccountAuth, AccountLimited, AccountMethod, AccountSummary, LimitedSource, SignInState,
        };

        let account = AccountSummary {
            id: "acc_1a2b3c4d".into(),
            cli: "fakecli".into(),
            label: Some("Work".into()),
            display_name: "Work".into(),
            email: None,
            plan: None,
            method: AccountMethod::SignIn,
            auth: AccountAuth::SignedIn,
            is_default: true,
            limited: None,
            created_at: None,
            dir: None,
            created_by_us: false,
            pending: false,
            sign_in: None,
        };
        match server_event_to_message(ServerEvent::AccountUpdated {
            account: account.clone(),
        }) {
            vst_types::ws::ServerMessage::AccountUpdated { account: got } => {
                assert_eq!(got, account, "payload must be preserved verbatim")
            }
            other => panic!("expected AccountUpdated, got {other:?}"),
        }

        match server_event_to_message(ServerEvent::AccountRemoved {
            cli: "fakecli".into(),
            account_id: "acc_1a2b3c4d".into(),
        }) {
            vst_types::ws::ServerMessage::AccountRemoved { cli, account_id } => {
                assert_eq!(cli, "fakecli");
                assert_eq!(account_id, "acc_1a2b3c4d");
            }
            other => panic!("expected AccountRemoved, got {other:?}"),
        }

        let limited = AccountLimited {
            window_id: "five_hour".into(),
            resets_at: Some("2026-01-01T00:00:00Z".into()),
            source: LimitedSource::Poller,
        };
        match server_event_to_message(ServerEvent::AccountLimited {
            cli: "fakecli".into(),
            account_id: None,
            limited: Some(limited.clone()),
        }) {
            vst_types::ws::ServerMessage::AccountLimited {
                cli,
                account_id,
                limited: got,
            } => {
                assert_eq!(cli, "fakecli");
                assert_eq!(account_id, None, "None = the System login");
                assert_eq!(got, Some(limited));
            }
            other => panic!("expected AccountLimited, got {other:?}"),
        }

        match server_event_to_message(ServerEvent::AccountSignin {
            attempt_id: "att_1".into(),
            cli: "fakecli".into(),
            account_id: "acc_1a2b3c4d".into(),
            state: SignInState::Done,
            email: Some("a@example.com".into()),
            plan: Some("Max".into()),
            message: None,
        }) {
            vst_types::ws::ServerMessage::AccountSignin {
                attempt_id,
                state,
                email,
                ..
            } => {
                assert_eq!(attempt_id, "att_1");
                assert_eq!(state, SignInState::Done);
                assert_eq!(email.as_deref(), Some("a@example.com"));
            }
            other => panic!("expected AccountSignin, got {other:?}"),
        }
    }
}
