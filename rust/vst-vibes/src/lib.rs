#![forbid(unsafe_code)]

//! `vst-vibes` — Vibe records, working folder guards, and memory storage.
//!
//! Owns Vibe CRUD, atomic folder creation/deletion under `~/vibes/<slug>`,
//! and per-Vibe memory files (`VIBE.md`, `MEMORY.md`, `memory/<topic>.md`)
//! with shadow copies, hash-based external-edit detection, and best-effort
//! secret redaction. Never logs memory bodies.

pub mod folder_guard;
pub mod memory;
pub mod redaction;
pub mod service;

pub use service::{VibeError, VibeService};
