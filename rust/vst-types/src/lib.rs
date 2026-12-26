#![forbid(unsafe_code)]
//! `vst-types` — the daemon-rust-port wire contract crate.
//!
//! Owns **all** of the wire: the domain types (mirrors `daemon/src/types.ts`),
//! the WebSocket protocol (`daemon/src/ws/protocol.ts`), every REST
//! request/response shape (`daemon/src/routes/*.ts` zod schemas + handler
//! response literals), and the `events::{ServerEvent, Broadcaster}` cycle
//! breaker. Later crates (`vst-routes`, `vst-ws`, `vst-cli`) never define their
//! own `#[derive(Serialize, Deserialize)]` shapes — they use these, or follow
//! the `vst-types` amendment rule (addition-only + a wire-fixture update).
//!
//! See `.vibekit/feature-plans/pending/daemon-rust-port/arch-daemon-rust-port.md`
//! § vst-types owns the wire, all of it.

pub mod account_folder;
pub mod account_port;
pub mod accounts;
pub mod activity;
pub mod artifacts;
pub mod checkpoints;
pub mod coalescer;
pub mod comment_anchor;
pub mod comment_format;
pub mod comment_threads;
pub mod dashboard_grouping;
pub mod dashboard_layout;
pub mod devices;
pub mod domain;
pub mod draft_text;
pub mod events;
pub mod limits;
pub mod machine;
pub mod mcp_internal;
pub mod permissions;
pub mod plan;
pub mod rest;
pub mod review_legacy;
pub mod serde_ext;
pub mod terminal_delivery;
pub mod ws;

pub use account_folder::*;
pub use account_port::*;
pub use accounts::*;
pub use checkpoints::*;
pub use coalescer::{Coalescer, CoalescerConfig, MarkOpts};
pub use comment_threads::*;
pub use dashboard_grouping::*;
pub use dashboard_layout::*;
pub use devices::*;
pub use domain::*;
pub use draft_text::*;
pub use events::{Broadcaster, ServerEvent};
pub use limits::*;
pub use machine::*;
pub use permissions::*;
pub use plan::*;
pub use terminal_delivery::{
    FailureKind, PaneSnapshot, TerminalDeliveryCaps, TerminalOutcome, TerminalReadiness,
};
pub use ws::*;
