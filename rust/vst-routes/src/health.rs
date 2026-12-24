//! `routes/health.ts` — daemon health check.
//!
//! Ports `daemon/src/routes/health.ts` (14 LOC):
//! - `GET /health`
//!
//! Contract:
//! - Returns `200` with `{ ok: true, version, port, uptime, bootId, machineId }`
//! - `uptime`: elapsed integer seconds since daemon started.

use std::time::Instant;
use vst_types::rest::health::Health;

/// Handler for `GET /health`.
#[derive(Clone, Debug)]
pub struct HealthRoutes {
    version: String,
    port: i64,
    started_at: Instant,
    boot_id: String,
    machine_id: String,
}

impl HealthRoutes {
    pub fn new(
        version: impl Into<String>,
        port: i64,
        started_at: Instant,
        boot_id: String,
    ) -> Self {
        Self {
            version: version.into(),
            port,
            started_at,
            boot_id,
            machine_id: String::new(),
        }
    }

    /// The stable machine id `/health` reports. No name: `/health` is public.
    pub fn with_machine_id(mut self, machine_id: String) -> Self {
        self.machine_id = machine_id;
        self
    }

    /// `GET /health`
    pub fn health(&self) -> Health {
        let uptime = self.started_at.elapsed().as_secs() as i64;
        Health {
            ok: true,
            version: self.version.clone(),
            port: self.port,
            uptime,
            boot_id: self.boot_id.clone(),
            machine_id: self.machine_id.clone(),
        }
    }
}
