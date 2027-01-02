#![forbid(unsafe_code)]

//! vst-routes — daemon REST route handlers (arch `07a-rest-routes-core`).
//!
//! This crate ports the `daemon/src/routes/*.ts` route logic. Part 07a is
//! dispatched in continuations; dispatch #1 (this slice) ports `sessions.ts`
//! Group A. HTTP/axum wiring lives in part 08; this crate exposes handler
//! bodies as testable functions on [`sessions::SessionRoutes`].

pub mod account_sessions;
pub mod artifact_gate;
pub mod artifact_response;
pub mod attachments;
pub mod auth;
mod auth_store;
pub mod chat_history;
pub mod cleanup;
pub mod client_info;
pub mod comment_http;
mod comment_sends;
pub mod file_serving;
pub mod file_stat;
mod flight;
pub mod folders;
pub mod fs;
pub mod health;
pub mod layouts;
pub mod limits;
pub mod lsp;
pub mod media_tickets;
pub mod mobile_auth;
pub mod model_catalog;
pub mod modes;
pub mod oobe;
pub mod open;
pub mod ordered_lists;
pub mod permission_routes;
pub mod project_icon;
pub mod project_map;
pub mod projects;
pub mod reset_carry;
pub mod resolve_link;
pub mod rollups;
pub mod search_util;
pub mod session_parent;
pub mod session_spawns;
pub mod session_tasks;
pub mod session_teardown;
pub mod session_undone;
pub mod session_viewed;
pub mod sessions;
pub mod settings;
pub mod skills;
pub mod spaces;
mod start_comments;
pub mod tailscale;
pub mod terminal_delivery;
pub mod terminal_reaper;
pub mod transcript_outline;
pub mod transcript_search;
mod untracked_numstat;
pub mod vibe_files;
pub mod vibe_sessions;
pub mod vibes;
pub mod worktrees;
