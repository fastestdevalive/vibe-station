//! `routes/auth.ts` — logout, check, sessions, revoke, revoke-browser.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use super::shared::TokenSession;
use crate::machine::Machine;

/// `POST /auth/logout` and `GET /auth/check` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OkResult {
    pub ok: bool,
}

/// `GET /auth/check` success.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthCheckResponse {
    pub ok: bool,
    pub machine: Option<Machine>,
}

/// `PATCH /auth/sessions/:id` request body. Absent keeps the label; `null`
/// or an empty string clears it.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchAuthSessionBody {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "::serde_with::rust::double_option"
    )]
    pub label: Option<Option<String>>,
}

impl std::fmt::Debug for PatchAuthSessionBody {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PatchAuthSessionBody")
            .finish_non_exhaustive()
    }
}

/// `GET /auth/sessions` response.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSessionsResult {
    pub sessions: Vec<TokenSession>,
    pub is_desktop: bool,
    pub current_scope: String,
    pub current_token_id: Option<String>,
}

/// `POST /auth/revoke-browser` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeBrowserResult {
    pub ok: bool,
    pub browser_epoch: i64,
}
