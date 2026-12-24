#![forbid(unsafe_code)]

//! Space domain ownership: membership rules (covered / absorbed / via-rule),
//! single-lock `rev` mutations, `importKey` idempotency, auto-join, reset
//! session-id swap, and post-delete member cleanup.

pub mod membership;
pub mod service;

pub use service::{DeleteScope, SpaceError, SpaceService};
