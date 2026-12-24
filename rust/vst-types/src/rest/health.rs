//! `GET /health` — `routes/health.ts`.

use serde::{Deserialize, Serialize};

/// `GET /health` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub ok: bool,
    pub version: String,
    pub port: i64,
    /// integer seconds
    pub uptime: i64,
    /// Per-boot id; old-daemon replies that omit it still parse via `default`.
    #[serde(default)]
    pub boot_id: String,
    /// Stable machine id. Public, and not proof of identity.
    #[serde(default)]
    pub machine_id: String,
}
