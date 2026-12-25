//! `WsServer` — message dispatcher + connection lifecycle + heartbeat.
//!
//! Ports the dispatch logic of `daemon/src/ws/server.ts` (the Fastify/axum
//! socket transport itself lives in `vst-daemon`; this crate owns the message
//! routing and connection bookkeeping). Each parsed `ClientMessage` is routed
//! to its handler. `session:open`/`session:close` are awaited so their keyed
//! session-lock critical sections (including the attach park point) complete.

use std::sync::Arc;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::ws::{BrowserFocusUpdate, ClientMessage};

use crate::broadcaster::WsHub;
use crate::connection::WsConnection;
use crate::handlers::chat_open::{handle_chat_close, handle_chat_open};
use crate::handlers::debug_log::handle_debug_log;
use crate::handlers::file_watch::{
    handle_file_unwatch, handle_file_watch, WatcherRegistry, WorktreePathResolver,
};
use crate::handlers::ping::handle_ping;
use crate::handlers::session_close::handle_session_close;
use crate::handlers::session_input::handle_session_input;
use crate::handlers::session_open::{handle_session_open, DirectStreamRegistry};
use crate::handlers::session_resize::handle_session_resize;
use crate::handlers::subscribe::{handle_subscribe, handle_unsubscribe};
use crate::handlers::tree_watch::{handle_tree_unwatch, handle_tree_watch};
use crate::services::file_search::FileSearchIndex;

/// Hook invoked when a WS connection focuses/unfocuses an in-app browser pane
/// (first argument: connection id; `None` = anonymous/test connection).
pub type BrowserFocusHook = Arc<dyn Fn(Option<String>, BrowserFocusUpdate) + Send + Sync>;

/// Dependencies every WS handler needs, resolved once at server setup.
#[derive(Clone)]
pub struct DispatchContext {
    pub hub: Arc<WsHub>,
    pub store: StoreHandle,
    pub json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    pub broadcaster: Broadcaster,
    pub daemon_port: u16,
    pub direct_streams: DirectStreamRegistry,
    pub watchers: WatcherRegistry,
    pub resolve_worktree_root: WorktreePathResolver,
    /// Server-driven Quick Open filename index — updated incrementally via
    /// `insert`/`remove`/`merge_subtree` as the tree watcher below observes
    /// filesystem changes.
    pub file_search: Arc<FileSearchIndex>,
    /// Optional hook fired when a tree watcher observes a change in a worktree.
    pub tree_change_hook: Option<crate::broadcaster::TreeChangeHook>,
    /// Optional hook for in-app browser pane focus changes.
    pub browser_focus_hook: Option<BrowserFocusHook>,
}

impl DispatchContext {
    // (the session-resolving handlers below look their record up straight out
    // of the store's cache via `StoreHandle::find_session`, which clones only
    // the matched project/session pair — NOT the whole store, as the old
    // `SessionLookup::from_store` + `get_all_projects()` path did on every
    // single `session:open`/`resize`/`input` message.)
}

/// Dispatch a parsed client message to its handler.
pub async fn dispatch(conn: &WsConnection, ctx: &DispatchContext, msg: &ClientMessage) {
    match msg {
        ClientMessage::Subscribe { .. } => handle_subscribe(conn, msg),
        ClientMessage::Unsubscribe { .. } => handle_unsubscribe(conn, msg),
        ClientMessage::Ping => handle_ping(conn),
        ClientMessage::SessionOpen { .. } => {
            handle_session_open(conn, &ctx.store, &ctx.direct_streams, msg).await;
        }
        ClientMessage::SessionClose { .. } => {
            handle_session_close(conn, msg).await;
        }
        ClientMessage::SessionResize { .. } => {
            handle_session_resize(conn, &ctx.store, msg).await;
        }
        ClientMessage::SessionInput { .. } => {
            handle_session_input(conn, &ctx.store, msg).await;
        }
        ClientMessage::FileWatch { .. } => {
            handle_file_watch(conn, &ctx.watchers, &ctx.resolve_worktree_root, msg);
        }
        ClientMessage::FileUnwatch { .. } => {
            handle_file_unwatch(conn, &ctx.watchers, msg).await;
        }
        ClientMessage::TreeWatch { .. } => {
            handle_tree_watch(
                conn,
                &ctx.watchers,
                &ctx.resolve_worktree_root,
                &ctx.file_search,
                ctx.tree_change_hook.as_ref(),
                msg,
            )
            .await;
        }
        ClientMessage::TreeUnwatch { .. } => {
            handle_tree_unwatch(conn, &ctx.watchers, &ctx.file_search, msg).await;
        }
        ClientMessage::ChatOpen { .. } => {
            handle_chat_open(
                conn,
                &ctx.store,
                ctx.json_registry.as_ref(),
                ctx.broadcaster.clone(),
                ctx.daemon_port,
                msg,
            )
            .await;
        }
        ClientMessage::ChatClose { .. } => {
            handle_chat_close(conn, msg);
        }
        ClientMessage::DebugLog { .. } => {
            handle_debug_log(conn, msg);
        }
        ClientMessage::BrowserPaneFocus {
            target_id,
            scope_kind,
            scope_id,
            active,
            keepalive,
        } => {
            if let Some(hook) = &ctx.browser_focus_hook {
                hook(
                    Some(conn.id().to_string()),
                    BrowserFocusUpdate {
                        target_id: target_id.clone(),
                        scope_kind: *scope_kind,
                        scope_id: scope_id.clone(),
                        active: *active,
                        keepalive: *keepalive,
                    },
                );
            }
        }
    }
}

/// Handle a parse/validation failure, sending a `system:error` (mirrors
/// `server.ts`'s catch block).
pub fn send_parse_error(conn: &WsConnection, is_invalid_json: bool) {
    if is_invalid_json {
        conn.send(vst_types::ws::ServerMessage::SystemError {
            message: "Invalid JSON".to_string(),
        });
    } else {
        conn.send(vst_types::ws::ServerMessage::SystemError {
            message: "Invalid message format".to_string(),
        });
    }
}
