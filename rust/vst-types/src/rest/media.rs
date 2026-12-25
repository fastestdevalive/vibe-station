//! Media ticket REST wire shapes (`POST /{worktrees|projects}/:id/media-tickets`).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaTicketRequest {
    /// The same path the file route takes.
    pub path: String,
    /// `path` is an absolute path (an artifact outside the root).
    #[serde(default)]
    pub absolute: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaTicketResponse {
    /// Daemon-relative: `/api/media/<ticket>`.
    pub url: String,
    /// ISO 8601. Each use of the ticket pushes this out, up to a hard limit.
    pub expires_at: String,
}

/// The URL carries the ticket, which is a credential: keep it out of logs.
impl std::fmt::Debug for MediaTicketResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MediaTicketResponse")
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}
