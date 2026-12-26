//! `auth.ts` and `state/auth-state.ts` — HMAC-SHA256 token mint/verify and auth state singleton.
//!
//! Ports `daemon/src/auth.ts` (157 LOC), `daemon/src/state/auth-state.ts` (103 LOC), and `daemon/src/routes/auth.ts` (104 LOC).
//!
//! Preserves token wire format: `<base64url(JSON(payload))>.<HMAC-SHA256-hex>`.
//! Uses constant-time comparison (`subtle::ConstantTimeEq`) for HMAC signature verification.

use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, RwLock};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::hmac;
use subtle::ConstantTimeEq;
use vst_types::domain::{TokenPayload, TokenScope, VerifyErrorReason, VerifyResult};
use vst_types::rest::auth::{
    AuthSessionsResult, OkResult, PatchAuthSessionBody, RevokeBrowserResult,
};
use vst_types::rest::shared::TokenSession;
use vst_types::ws::ServerMessage;
use vst_types::{clean_text, ClientInfo, ClientKind, MAX_TEXT_CHARS};
use vst_ws::broadcaster::{close_auth_expired, WsHub};

use crate::auth_store::{token_hash, SessionFile};
use crate::client_info::{client_from_user_agent, default_name, explicit_client, ClientHints};

pub const COOKIE_NAME: &str = "vst-session";
pub const BROWSER_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Lifetime of a saved login (Tailscale or tunnel pairing).
pub const SAVED_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// A browser session tracked in auth state before/while it has WS connections.
///
/// Persisted across a restart and read by the NEXT binary version (and by an older
/// one after a rollback): new fields need `#[serde(default)]`; never rename.
/// Identity fields (`token_id`, `scope`, `issued_at`) stay required on purpose:
/// a half-parsed session must be dropped, not defaulted into a valid one.
#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct BrowserSession {
    pub token_id: String,
    pub scope: String,
    pub issued_at: i64,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub epoch: i64,
    /// The client's own name; a user `label` overrides it on the wire only.
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub client: Option<ClientInfo>,
    #[serde(default)]
    pub label: Option<String>,
    /// `client` came from a header or query, so a User-Agent guess keeps off.
    #[serde(default)]
    pub client_explicit: bool,
    /// Loopback ports this sign-in may tunnel to. Never sent in the sessions list.
    #[serde(default)]
    pub allowed_ports: BTreeSet<u16>,
    /// `Some` marks a saved login: it is kept in `auth-sessions.json` and this
    /// hash of its token is accepted after a restart.
    #[serde(default)]
    pub token_hash: Option<String>,
}

impl std::fmt::Debug for BrowserSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Names and labels can hold a person's name.
        f.debug_struct("BrowserSession")
            .field("token_id", &self.token_id)
            .field("scope", &self.scope)
            .field("issued_at", &self.issued_at)
            .field("expires_at", &self.expires_at)
            .field("epoch", &self.epoch)
            .field("client", &self.client)
            .finish_non_exhaustive()
    }
}

impl BrowserSession {
    /// What this row says about its identity on the wire.
    pub fn identity(&self) -> SessionIdentity {
        // A row from before `client` existed only has its parsed device name.
        let client = self.client.clone().or_else(|| {
            self.device_name.clone().map(|name| ClientInfo {
                kind: ClientKind::Web,
                name: Some(name),
                ..ClientInfo::default()
            })
        });
        let device_name = self
            .label
            .clone()
            .or_else(|| client.as_ref().map(default_name));
        SessionIdentity {
            token_id: self.token_id.clone(),
            client,
            label: self.label.clone(),
            device_name,
        }
    }

    fn apply_client(&mut self, explicit: Option<ClientInfo>, ua: Option<&str>) {
        let current = self.identity().client;
        let is_explicit = explicit.is_some();
        let new = match explicit {
            Some(c) => c,
            None => {
                let Some(ua) = ua.filter(|_| !self.client_explicit) else {
                    return;
                };
                let guess = client_from_user_agent(ua);
                let bare = guess.kind == ClientKind::Web && guess.name.is_none();
                if bare && current.is_some() {
                    return;
                }
                guess
            }
        };
        let merged = match current {
            Some(old) if old.kind == new.kind => ClientInfo {
                kind: new.kind,
                name: new.name.or(old.name),
                model: new.model.or(old.model),
                os: new.os.or(old.os),
                app_version: new.app_version.or(old.app_version),
                client_id: new.client_id.or(old.client_id),
            },
            _ => new,
        };
        self.device_name = Some(default_name(&merged));
        self.client = Some(merged);
        self.client_explicit |= is_explicit;
    }
}

/// A paired device's identity, as sent to clients.
#[derive(Clone, PartialEq, Eq)]
pub struct SessionIdentity {
    pub token_id: String,
    pub client: Option<ClientInfo>,
    pub label: Option<String>,
    /// `label`, else the client's display name.
    pub device_name: Option<String>,
}

impl std::fmt::Debug for SessionIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionIdentity")
            .field("token_id", &self.token_id)
            .field("client", &self.client)
            .finish_non_exhaustive()
    }
}

impl SessionIdentity {
    /// The `auth:session_updated` event for this identity.
    pub fn into_message(self) -> ServerMessage {
        ServerMessage::AuthSessionUpdated {
            token_id: self.token_id,
            client: self.client,
            label: self.label,
            device_name: self.device_name,
        }
    }
}

/// Payload preserved across a graceful daemon restart to keep browser sessions valid.
///
/// Persisted across a restart and read by the NEXT binary version (and by an older
/// one after a rollback): new fields need `#[serde(default)]`; never rename.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct HandoffAuth {
    pub daemon_token: String,
    #[serde(default)]
    pub browser_epoch: i64,
    #[serde(default)]
    pub revoked_token_ids: Vec<String>,
    #[serde(default)]
    pub sessions: Vec<BrowserSession>,
}

impl std::fmt::Debug for HandoffAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HandoffAuth")
            .field("daemon_token", &"<redacted>")
            .field("browser_epoch", &self.browser_epoch)
            .field("revoked_token_ids", &self.revoked_token_ids)
            .field("sessions", &self.sessions)
            .finish()
    }
}

/// In-memory mutable auth state.
pub struct AuthStateInner {
    daemon_token: String,
    browser_epoch: i64,
    revoked_token_ids: HashSet<String>,
    minted_browser_sessions: HashMap<String, BrowserSession>,
    /// Allowed ports of callers that have no session record.
    unrecorded_ports: HashMap<String, BTreeSet<u16>>,
}

#[derive(Clone)]
pub struct AuthState {
    inner: Arc<RwLock<AuthStateInner>>,
    /// Where saved logins persist; `None` keeps everything in memory.
    file: Option<Arc<SessionFile>>,
}

impl AuthState {
    pub fn new(daemon_token: impl Into<String>, browser_epoch: i64) -> Self {
        Self {
            inner: Arc::new(RwLock::new(AuthStateInner {
                daemon_token: daemon_token.into(),
                browser_epoch,
                revoked_token_ids: HashSet::new(),
                minted_browser_sessions: HashMap::new(),
                unrecorded_ports: HashMap::new(),
            })),
            file: None,
        }
    }

    /// Cold boot: takes in the saved logins and keeps the file up to date.
    pub fn load_saved_sessions(mut self, vst_home: &Path) -> Self {
        let file = SessionFile::new(vst_home);
        {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            for s in file.read() {
                guard.minted_browser_sessions.insert(s.token_id.clone(), s);
            }
        }
        self.file = Some(file);
        self
    }

    /// Restart handoff: memory is newer than the file, so overwrite it.
    pub async fn keep_saved_sessions(mut self, vst_home: &Path) -> Self {
        self.file = Some(SessionFile::new(vst_home));
        // A failure is logged by the write; the next change retries.
        let _ = self.save().await;
        self
    }

    /// Writes the saved logins as they are now. `Ok` when no file is attached.
    ///
    /// Changing memory does not write: whoever must know the change is on disk
    /// awaits this.
    pub async fn save(&self) -> std::io::Result<()> {
        let Some(file) = self.file.clone() else {
            return Ok(());
        };
        let state = self.clone();
        tokio::task::spawn_blocking(move || {
            file.save(|| {
                let mut rows = state.get_active_browser_sessions();
                rows.retain(|s| s.token_hash.is_some());
                rows
            })
        })
        .await
        .unwrap_or_else(|e| Err(std::io::Error::other(e)))
    }

    /// `save` without waiting, for changes nothing depends on. A sync caller
    /// with no runtime writes nothing.
    fn save_in_background(&self) {
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let state = self.clone();
            // A failure is logged by the write.
            runtime.spawn(async move { state.save().await });
        }
    }

    pub fn export_handoff(&self) -> HandoffAuth {
        let active = self.get_active_browser_sessions();
        let guard = self.inner.read().unwrap();
        HandoffAuth {
            daemon_token: guard.daemon_token.clone(),
            browser_epoch: guard.browser_epoch,
            revoked_token_ids: guard.revoked_token_ids.iter().cloned().collect(),
            sessions: active,
        }
    }

    pub fn from_handoff(h: HandoffAuth) -> Self {
        let mut sessions_map = HashMap::new();
        for s in h.sessions {
            sessions_map.insert(s.token_id.clone(), s);
        }
        let revoked: HashSet<String> = h.revoked_token_ids.into_iter().collect();
        Self {
            inner: Arc::new(RwLock::new(AuthStateInner {
                daemon_token: h.daemon_token,
                browser_epoch: h.browser_epoch,
                revoked_token_ids: revoked,
                minted_browser_sessions: sessions_map,
                unrecorded_ports: HashMap::new(),
            })),
            file: None,
        }
    }

    pub fn daemon_token(&self) -> String {
        self.inner.read().unwrap().daemon_token.clone()
    }

    pub fn browser_epoch(&self) -> i64 {
        self.inner.read().unwrap().browser_epoch
    }

    pub fn set_browser_epoch(&self, epoch: i64) {
        self.inner.write().unwrap().browser_epoch = epoch;
    }

    pub fn record_browser_session(&self, session: BrowserSession) {
        self.inner
            .write()
            .unwrap()
            .minted_browser_sessions
            .insert(session.token_id.clone(), session);
    }

    /// Whether `token` is the recorded saved login `token_id`.
    fn is_saved_token(&self, token_id: &str, token: &str) -> bool {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let hash = guard
            .minted_browser_sessions
            .get(token_id)
            .and_then(|s| s.token_hash.as_ref());
        hash.is_some_and(|h| bool::from(h.as_bytes().ct_eq(token_hash(token).as_bytes())))
    }

    pub fn get_active_browser_sessions(&self) -> Vec<BrowserSession> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let mut guard = self.inner.write().unwrap();
        let current_epoch = guard.browser_epoch;
        let mut valid = Vec::new();
        let mut to_drop = Vec::new();

        for (token_id, s) in guard.minted_browser_sessions.iter() {
            let stale = guard.revoked_token_ids.contains(token_id)
                || s.epoch != current_epoch
                || s.expires_at.map_or(false, |exp| exp <= now);
            if stale {
                to_drop.push(token_id.clone());
            } else {
                valid.push(s.clone());
            }
        }
        for drop_id in to_drop {
            guard.minted_browser_sessions.remove(&drop_id);
        }
        valid
    }

    /// The ports `token_id` may tunnel to, in order.
    pub fn allowed_ports(&self, token_id: &str) -> Vec<u16> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let ports = match guard.minted_browser_sessions.get(token_id) {
            Some(session) => Some(&session.allowed_ports),
            None => guard.unrecorded_ports.get(token_id),
        };
        ports.map_or_else(Vec::new, |p| p.iter().copied().collect())
    }

    /// Adds (`allow`) or takes back a port; returns the new list. An added port
    /// is written in the background; after taking one back, await [`Self::save`].
    pub fn set_port_allowed(&self, token_id: &str, port: u16, allow: bool) -> Vec<u16> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let inner = &mut *guard;
        let (ports, saved) = match inner.minted_browser_sessions.get_mut(token_id) {
            Some(session) => (&mut session.allowed_ports, session.token_hash.is_some()),
            None => (
                inner
                    .unrecorded_ports
                    .entry(token_id.to_string())
                    .or_default(),
                false,
            ),
        };
        let changed = if allow {
            ports.insert(port)
        } else {
            ports.remove(&port)
        };
        let list = ports.iter().copied().collect();
        drop(guard);
        if allow && saved && changed {
            self.save_in_background();
        }
        list
    }

    /// Identity of a recorded session; `None` when there is no record.
    pub fn session_identity(&self, token_id: &str) -> Option<SessionIdentity> {
        self.inner
            .read()
            .unwrap()
            .minted_browser_sessions
            .get(token_id)
            .map(BrowserSession::identity)
    }

    /// Records what a connecting client says about itself. Update-only: never
    /// creates a session. `Some` only when the wire identity changed.
    pub fn note_client(
        &self,
        token_id: &str,
        explicit: Option<ClientInfo>,
        ua: Option<&str>,
    ) -> Option<SessionIdentity> {
        let mut guard = self.inner.write().unwrap();
        let session = guard.minted_browser_sessions.get_mut(token_id)?;
        let row_before = session.clone();
        session.apply_client(explicit, ua);
        let after = session.identity();
        let changed = row_before.identity() != after;
        let save = session.token_hash.is_some() && row_before != *session;
        drop(guard);
        if save {
            self.save_in_background();
        }
        changed.then_some(after)
    }

    /// Sets or clears (`None` or blank) the user label. Returns `None` for an
    /// unknown id. The caller rejects over-long input first.
    pub fn set_label(&self, token_id: &str, label: Option<String>) -> Option<SessionIdentity> {
        let mut guard = self.inner.write().unwrap();
        let session = guard.minted_browser_sessions.get_mut(token_id)?;
        session.label = label.map(|l| clean_text(&l)).filter(|l| !l.is_empty());
        let identity = session.identity();
        let save = session.token_hash.is_some();
        drop(guard);
        if save {
            self.save_in_background();
        }
        Some(identity)
    }

    pub fn revoke_token_id(&self, token_id: &str) {
        self.inner
            .write()
            .unwrap()
            .revoked_token_ids
            .insert(token_id.to_string());
    }

    pub fn is_revoked(&self, token_id: &str) -> bool {
        self.inner
            .read()
            .unwrap()
            .revoked_token_ids
            .contains(token_id)
    }
}

/// Compute HMAC-SHA256 signature for payload bytes with key, formatted as 64 lowercase hex characters.
pub fn hmac_payload(payload_b64: &str, key: &str) -> String {
    let s_key = hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes());
    let tag = hmac::sign(&s_key, payload_b64.as_bytes());
    hex_encode(tag.as_ref())
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write;
        let _ = write!(s, "{:02x}", b);
    }
    s
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    for chunk in s.as_bytes().chunks_exact(2) {
        let hi = (chunk[0] as char).to_digit(16)?;
        let lo = (chunk[1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
    }
    Some(out)
}

/// Mint a new signed token for the given scope.
pub fn mint_token(scope: TokenScope, auth_state: &AuthState, custom_exp: Option<i64>) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let (exp, epoch) = if scope == TokenScope::Browser {
        let exp = match custom_exp {
            Some(e) => std::cmp::min(e, now + SAVED_TTL_MS),
            None => now + BROWSER_TTL_MS,
        };
        (Some(exp), Some(auth_state.browser_epoch()))
    } else {
        (None, None)
    };

    let payload = TokenPayload {
        iat: now,
        scope,
        exp,
        epoch,
    };

    let payload_json = serde_json::to_string(&payload).unwrap_or_default();
    let payload_b64 = URL_SAFE_NO_PAD.encode(payload_json.as_bytes());
    let sig = hmac_payload(&payload_b64, &auth_state.daemon_token());

    format!("{payload_b64}.{sig}")
}

/// Verify a token minted by `mint_token`.
///
/// Uses `subtle::ConstantTimeEq` to prevent timing side channels on HMAC verification.
pub fn verify_token(token: &str, auth_state: &AuthState) -> VerifyResult {
    let dot = match token.rfind('.') {
        Some(idx) => idx,
        None => {
            return VerifyResult::Err {
                reason: VerifyErrorReason::Malformed,
            }
        }
    };

    let payload_b64 = &token[..dot];
    let sig = &token[dot + 1..];

    // Constant-time HMAC compare using subtle::ConstantTimeEq
    let expected_sig = hmac_payload(payload_b64, &auth_state.daemon_token());
    let signed = match (hex_decode(sig), hex_decode(&expected_sig)) {
        (Some(recv), Some(exp)) => recv.len() == exp.len() && bool::from(recv.ct_eq(&exp)),
        _ => false,
    };
    // A saved login signed by an earlier boot's key is known by its recorded hash.
    if !signed && !auth_state.is_saved_token(payload_b64, token) {
        return VerifyResult::Err {
            reason: VerifyErrorReason::InvalidSignature,
        };
    }

    let payload_bytes = match URL_SAFE_NO_PAD.decode(payload_b64) {
        Ok(b) => b,
        Err(_) => {
            return VerifyResult::Err {
                reason: VerifyErrorReason::Malformed,
            }
        }
    };

    let payload: TokenPayload = match serde_json::from_slice(&payload_bytes) {
        Ok(p) => p,
        Err(_) => {
            return VerifyResult::Err {
                reason: VerifyErrorReason::Malformed,
            }
        }
    };

    // Only browser logins can be saved.
    if !signed && payload.scope != TokenScope::Browser {
        return VerifyResult::Err {
            reason: VerifyErrorReason::InvalidSignature,
        };
    }

    // Scope-shape validation
    if payload.scope == TokenScope::Browser {
        if payload.epoch.is_none() || payload.exp.is_none() {
            return VerifyResult::Err {
                reason: VerifyErrorReason::Malformed,
            };
        }
    } else {
        // cli / tauri must not carry exp
        if payload.exp.is_some() {
            return VerifyResult::Err {
                reason: VerifyErrorReason::Malformed,
            };
        }
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    // Expiry check (browser only)
    if payload.scope == TokenScope::Browser {
        if let Some(exp) = payload.exp {
            if now > exp {
                return VerifyResult::Err {
                    reason: VerifyErrorReason::Expired,
                };
            }
        }
    }

    // Epoch check (browser only)
    if payload.scope == TokenScope::Browser {
        if let Some(ep) = payload.epoch {
            if ep != auth_state.browser_epoch() {
                return VerifyResult::Err {
                    reason: VerifyErrorReason::EpochMismatch,
                };
            }
        }
    }

    // Revocation check
    if auth_state.is_revoked(payload_b64) {
        return VerifyResult::Err {
            reason: VerifyErrorReason::Revoked,
        };
    }

    VerifyResult::Ok { payload }
}

/// Derive token_id (the base64url payload portion) from an Authorization header or cookie.
pub fn extract_token_id_from_auth(
    auth_header: Option<&str>,
    cookie_header: Option<&str>,
) -> Option<String> {
    let token = if let Some(auth) = auth_header {
        if let Some(bearer) = auth.strip_prefix("Bearer ") {
            bearer.trim()
        } else {
            ""
        }
    } else {
        ""
    };

    let token = if token.is_empty() {
        if let Some(cookie) = cookie_header {
            parse_cookie_value(cookie, COOKIE_NAME).unwrap_or_default()
        } else {
            String::new()
        }
    } else {
        token.to_string()
    };

    if token.is_empty() {
        return None;
    }

    let dot = token.rfind('.')?;
    if dot == 0 {
        return None;
    }
    Some(token[..dot].to_string())
}

/// Parse cookie value by name from cookie header.
pub fn parse_cookie_value(cookie_header: &str, name: &str) -> Option<String> {
    for part in cookie_header.split(';') {
        let mut split = part.splitn(2, '=');
        let k = split.next()?.trim();
        let v = split.next()?.trim();
        if k == name {
            return Some(v.to_string());
        }
    }
    None
}

pub type PersistEpochFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;
pub type PersistEpochFn = Arc<dyn Fn(i64) -> PersistEpochFuture + Send + Sync>;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AuthRouteError {
    #[error("DESKTOP_ONLY")]
    DesktopOnly,
    #[error("Session not found.")]
    NotFound,
    /// A browser or mobile caller naming a session other than its own (403).
    #[error("FORBIDDEN")]
    Forbidden,
    /// 400.
    #[error("Label is longer than {} characters.", MAX_TEXT_CHARS)]
    LabelTooLong,
    #[error("internal_error: {0}")]
    Internal(String),
}

impl AuthRouteError {
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::DesktopOnly => "DESKTOP_ONLY",
            Self::NotFound => "not_found",
            Self::Forbidden => "forbidden",
            Self::LabelTooLong => "invalid_label",
            Self::Internal(_) => "internal_error",
        }
    }
}

/// Handler for `/auth/*` routes.
#[derive(Clone)]
pub struct AuthRoutes {
    auth_state: AuthState,
    persist_epoch: Option<PersistEpochFn>,
    ws_hub: Option<Arc<WsHub>>,
}

impl AuthRoutes {
    pub fn new(auth_state: AuthState, persist_epoch: PersistEpochFn) -> Self {
        Self {
            auth_state,
            persist_epoch: Some(persist_epoch),
            ws_hub: None,
        }
    }

    pub fn with_ws_hub(mut self, hub: Arc<WsHub>) -> Self {
        self.ws_hub = Some(hub);
        self
    }

    /// `POST /auth/logout` -> revoke the presented browser login and clear the
    /// cookie (200, also when the revocation could not be written).
    pub async fn logout(&self, token: Option<&str>) -> (u16, String, OkResult) {
        if let Some(token) = token {
            if let VerifyResult::Ok { payload } = verify_token(token, &self.auth_state) {
                if let (TokenScope::Browser, Some((token_id, _))) =
                    (payload.scope, token.rsplit_once('.'))
                {
                    self.revoke_and_close(token_id);
                    // A failed write is logged; logging out still succeeds.
                    let _ = self.auth_state.save().await;
                }
            }
        }
        let cookie_header = format!(
            "{}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
            COOKIE_NAME
        );
        (200, cookie_header, OkResult { ok: true })
    }

    /// `GET /auth/check` -> 200 ok
    pub async fn check(&self, _auth_payload: Option<&TokenPayload>) -> OkResult {
        OkResult { ok: true }
    }

    /// `GET /auth/sessions` -> list remote sessions
    pub async fn sessions(
        &self,
        auth_payload: Option<&TokenPayload>,
        current_token_id: Option<String>,
    ) -> AuthSessionsResult {
        let is_desktop = match auth_payload {
            None => true,
            Some(p) => p.scope == TokenScope::Tauri,
        };

        let current_scope = match auth_payload {
            Some(p) => match p.scope {
                TokenScope::Cli => "cli",
                TokenScope::Tauri => "tauri",
                TokenScope::Browser => "browser",
                TokenScope::Mobile => "mobile",
            }
            .to_string(),
            None => "tauri".to_string(),
        };

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);

        let active_minted = self.auth_state.get_active_browser_sessions();
        let mut session_map: HashMap<String, TokenSession> = HashMap::new();

        for s in active_minted {
            let identity = s.identity();
            session_map.insert(
                s.token_id.clone(),
                TokenSession {
                    token_id: s.token_id,
                    scope: s.scope,
                    issued_at: s.issued_at,
                    expires_at: s.expires_at,
                    last_seen_at: s.issued_at,
                    connections: 0,
                    device_name: identity.device_name,
                    client: identity.client,
                    label: identity.label,
                },
            );
        }

        let session_map = RefCell::new(session_map);

        // Merge live WS connections if hub is available
        if let Some(hub) = &self.ws_hub {
            hub.for_each_connection(|conn| {
                // Only remote scopes (browser / mobile) are tracked in the remote sessions list.
                // Desktop (Tauri) and CLI callers are local and represented separately.
                if !matches!(
                    conn.scope(),
                    Some(TokenScope::Browser) | Some(TokenScope::Mobile)
                ) {
                    return;
                }
                if let Some(tid) = conn.token_id() {
                    let exp = conn.token_expires_at();
                    if exp.map_or(false, |e| e <= now) {
                        return;
                    }
                    let mut map = session_map.borrow_mut();
                    if let Some(existing) = map.get_mut(&tid) {
                        existing.connections += 1;
                        existing.last_seen_at = conn.last_seen_at() as i64;
                    } else {
                        let scope_str = match conn.scope() {
                            Some(TokenScope::Mobile) => "mobile",
                            _ => "browser",
                        }
                        .to_string();
                        let identity = self.auth_state.session_identity(&tid);
                        let (device_name, client, label) = identity
                            .map_or((None, None, None), |i| (i.device_name, i.client, i.label));
                        map.insert(
                            tid.clone(),
                            TokenSession {
                                token_id: tid.clone(),
                                scope: scope_str,
                                issued_at: conn.token_issued_at().unwrap_or(now),
                                expires_at: conn.token_expires_at(),
                                last_seen_at: conn.last_seen_at() as i64,
                                connections: 1,
                                device_name,
                                client,
                                label,
                            },
                        );
                    }
                }
            });
        }

        let mut sessions: Vec<TokenSession> = session_map.into_inner().into_values().collect();
        sessions.sort_by_key(|s| std::cmp::Reverse(s.issued_at));

        let current_token_id = if is_desktop { None } else { current_token_id };

        AuthSessionsResult {
            sessions,
            is_desktop,
            current_scope,
            current_token_id,
        }
    }

    /// Records the client of a `Browser`/`Mobile` connection (the caller
    /// checks scope and auth) and announces a change.
    pub fn note_client(&self, token_id: &str, hints: &ClientHints<'_>) {
        let changed =
            self.auth_state
                .note_client(token_id, explicit_client(hints), hints.user_agent);
        if let Some(identity) = changed {
            self.announce(identity);
        }
    }

    /// `PATCH /auth/sessions/:id` -> set or clear a device label. No token,
    /// `Tauri` and `Cli` may rename any session; others only their own.
    pub fn patch_session(
        &self,
        target_token_id: &str,
        body: PatchAuthSessionBody,
        auth_payload: Option<&TokenPayload>,
        current_token_id: Option<&str>,
    ) -> Result<OkResult, AuthRouteError> {
        let any_session = matches!(
            auth_payload.map(|p| p.scope),
            None | Some(TokenScope::Tauri | TokenScope::Cli)
        );
        if !any_session && current_token_id != Some(target_token_id) {
            return Err(AuthRouteError::Forbidden);
        }
        // Drop revoked, expired and old-epoch rows so they read as unknown.
        self.auth_state.get_active_browser_sessions();
        let Some(label) = body.label else {
            // Nothing to change, but an unknown id is still a 404.
            return match self.auth_state.session_identity(target_token_id) {
                Some(_) => Ok(OkResult { ok: true }),
                None => Err(AuthRouteError::NotFound),
            };
        };
        if label
            .as_deref()
            .is_some_and(|l| l.trim().chars().count() > MAX_TEXT_CHARS)
        {
            return Err(AuthRouteError::LabelTooLong);
        }
        let identity = self
            .auth_state
            .set_label(target_token_id, label)
            .ok_or(AuthRouteError::NotFound)?;
        self.announce(identity);
        Ok(OkResult { ok: true })
    }

    fn announce(&self, identity: SessionIdentity) {
        if let Some(hub) = &self.ws_hub {
            hub.broadcast_all(&identity.into_message());
        }
    }

    /// `POST /auth/sessions/:id/revoke` -> revoke remote session
    pub async fn revoke_session(
        &self,
        target_token_id: &str,
        auth_payload: Option<&TokenPayload>,
    ) -> Result<OkResult, AuthRouteError> {
        if let Some(payload) = auth_payload {
            if payload.scope != TokenScope::Tauri {
                return Err(AuthRouteError::DesktopOnly);
            }
        }

        // Look before revoking: the active list drops revoked rows, so a device
        // with no live socket would otherwise read as not found.
        // An already revoked id counts, so a failed write can be retried.
        let was_known = self.auth_state.is_revoked(target_token_id)
            || self
                .auth_state
                .get_active_browser_sessions()
                .iter()
                .any(|s| s.token_id == target_token_id);
        let found = self.revoke_and_close(target_token_id);

        if !was_known && !found {
            return Err(AuthRouteError::NotFound);
        }

        self.auth_state
            .save()
            .await
            .map_err(|e| AuthRouteError::Internal(e.to_string()))?;
        Ok(OkResult { ok: true })
    }

    /// Revokes one login and closes its sockets; `true` if it had any.
    fn revoke_and_close(&self, token_id: &str) -> bool {
        self.auth_state.revoke_token_id(token_id);
        let found = RefCell::new(false);
        if let Some(hub) = &self.ws_hub {
            hub.for_each_auth_connection(|conn| {
                if conn.token_id().as_deref() == Some(token_id) {
                    // This is an auth-caused close: emit 4401 so the client
                    // shows the login screen instead of reconnecting in a loop.
                    close_auth_expired(conn);
                    *found.borrow_mut() = true;
                }
            });
        }

        found.into_inner()
    }

    /// `POST /auth/revoke-browser` -> bump epoch, revoke all browser sessions
    pub async fn revoke_browser(
        &self,
        auth_payload: Option<&TokenPayload>,
    ) -> Result<RevokeBrowserResult, AuthRouteError> {
        if let Some(payload) = auth_payload {
            if payload.scope != TokenScope::Tauri {
                return Err(AuthRouteError::DesktopOnly);
            }
        }

        let new_epoch = self.auth_state.browser_epoch() + 1;
        self.auth_state.set_browser_epoch(new_epoch);

        if let Some(hub) = &self.ws_hub {
            // Bumping the browser epoch invalidates Browser-scope tokens, which
            // is what the remote-session/QR path mints (mobile_auth.rs). Only
            // Browser-scope sockets are closed here — Mobile tokens carry no
            // epoch and aren't invalidated by this bump, so closing a Mobile
            // socket would wrongly send its client to login while the token is
            // still valid. This is an auth-caused close: use 4401 so the client
            // shows the login screen.
            hub.for_each_auth_connection(|conn| {
                if conn.scope() == Some(TokenScope::Browser) {
                    close_auth_expired(conn);
                }
            });
        }

        // Both writes are tried before either failure is reported.
        let saved = self.auth_state.save().await;
        if let Some(persist) = &self.persist_epoch {
            persist(new_epoch).await.map_err(AuthRouteError::Internal)?;
        }
        saved.map_err(|e| AuthRouteError::Internal(e.to_string()))?;

        Ok(RevokeBrowserResult {
            ok: true,
            browser_epoch: new_epoch,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_handoff_export_and_import() {
        let auth_state = AuthState::new("test-token-123", 42);
        auth_state.record_browser_session(BrowserSession {
            token_id: "tok-1".to_string(),
            scope: "browser".to_string(),
            issued_at: 1000,
            expires_at: Some(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_millis() as i64
                    + 100_000,
            ),
            epoch: 42,
            device_name: Some("device-a".to_string()),
            client: None,
            label: Some("label-a".to_string()),
            client_explicit: false,
            allowed_ports: [5173].into(),
            token_hash: None,
        });
        auth_state.revoke_token_id("revoked-1");

        let token_before = mint_token(TokenScope::Browser, &auth_state, None);
        let parsed_token = match verify_token(&token_before, &auth_state) {
            VerifyResult::Ok { payload } => payload,
            _ => panic!("token should be valid"),
        };
        assert_eq!(parsed_token.epoch, Some(42));

        let handoff = auth_state.export_handoff();
        assert_eq!(handoff.browser_epoch, 42);
        assert_eq!(handoff.daemon_token, "test-token-123");
        assert!(handoff.revoked_token_ids.contains(&"revoked-1".to_string()));
        assert_eq!(handoff.sessions.len(), 1);
        assert_eq!(handoff.sessions[0].token_id, "tok-1");

        // Redacted debug representation
        let debug_str = format!("{:?}", handoff);
        assert!(debug_str.contains("<redacted>"));
        assert!(!debug_str.contains("test-token-123"));
        assert!(!debug_str.contains("device-a"));
        assert!(!debug_str.contains("label-a"));

        let restored = AuthState::from_handoff(handoff);
        assert_eq!(restored.daemon_token(), "test-token-123");
        assert_eq!(restored.browser_epoch(), 42);
        assert!(restored.is_revoked("revoked-1"));
        assert_eq!(restored.allowed_ports("tok-1"), vec![5173]);

        // Token minted before handoff is still valid against restored AuthState
        let parsed_restored = match verify_token(&token_before, &restored) {
            VerifyResult::Ok { payload } => payload,
            _ => panic!("token should still be valid after handoff"),
        };
        assert_eq!(parsed_restored.iat, parsed_token.iat);
        assert_eq!(parsed_restored.epoch, parsed_token.epoch);
    }
}
