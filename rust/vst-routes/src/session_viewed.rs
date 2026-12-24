//! `POST /sessions/:id/viewed` — mark a session as viewed at server time.

use std::time::{SystemTime, UNIX_EPOCH};

use vst_types::events::ServerEvent;
use vst_types::rest::sessions::SessionViewedResponse;

use crate::sessions::SessionRoutes;

#[derive(Debug)]
pub enum SessionViewedError {
    NotFound(String),
    Internal(String),
}

impl SessionRoutes {
    /// Monotonically advance `lastViewedAt` to server time, persist, and
    /// broadcast `session:viewed`.
    pub async fn mark_session_viewed(
        &self,
        session_id: &str,
    ) -> Result<SessionViewedResponse, SessionViewedError> {
        let (home, _session) = self.store.find_session(session_id).await.ok_or_else(|| {
            SessionViewedError::NotFound(format!("Session not found: {session_id}"))
        })?;

        let now = now_iso();
        let effective = self
            .store
            .update_session_viewed(&home.home_id(), session_id, &now)
            .await
            .map_err(|e| SessionViewedError::Internal(e.to_string()))?
            .ok_or_else(|| {
                SessionViewedError::NotFound(format!("Session not found: {session_id}"))
            })?;

        self.broadcaster.send(ServerEvent::SessionViewed {
            session_id: session_id.to_string(),
            last_viewed_at: effective.clone(),
        });

        Ok(SessionViewedResponse {
            ok: true,
            last_viewed_at: effective,
        })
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
