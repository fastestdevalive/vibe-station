//! The daemon's OAuth 2.1 authorization server: clients, sign-in requests,
//! codes, access and refresh tokens. The public process only forwards to it.
//!
//! An app gets access only when its sign-in page is given the one-time code the
//! user created in vibe-station; the code carries the access level. Nothing the
//! app says about itself (name, redirect address) grants anything.
//!
//! Invariants:
//! - Every change to OAuth state (here and in [`super::apps`]) happens under
//!   [`Shared::state`]'s one `tokio::sync::Mutex`, in a task that outlives the
//!   request, so a dropped connection never leaves a rotation half done.
//! - Tokens, codes and client secrets are stored as SHA-256 hashes and are
//!   never logged. The plain refresh pair is kept in memory for 30 s only.
//!
//! Refresh rotation, first matching row wins:
//!
//! | Presented refresh token | Result |
//! |---|---|
//! | Again within 30 s of its first use | the same pair |
//! | Current, or its successor never used | new pair; an unused older pair is voided |
//! | Successor already used | grant revoked |
//! | Voided under 30 s ago | `invalid_grant` |
//! | Voided longer ago | grant revoked |

use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::rand::{SecureRandom, SystemRandom};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use url::Url;

use vst_store::mcp::{McpClientRow, McpGrantRow, McpTokenRow, TokenKind};
use vst_store::{StoreError, StoreHandle};
use vst_types::mcp_internal::{
    AuthorizeRequest, AuthorizeResponse, CodeRequest, CodeResponse, CodeState, OAuthError,
    RegisterRequest, RegisterResponse, Secret, TokenRequest, TokenResponse, SCOPE,
};
use vst_types::rest::mcp::{McpAccess, McpConnectCode, McpHostKind};

use super::contracts::{Auth, GrantCtx};
use super::{Notifier, Origin};

/// Unix seconds. Tests inject their own.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// An app that hasn't used its access this long loses it.
pub(super) const UNUSED_EXPIRY_SECS: i64 = 30 * 24 * 3600;
const ACCESS_TTL_SECS: i64 = 3600;
const REFRESH_TTL_SECS: i64 = 30 * 24 * 3600;
/// How long a sign-in page waits for a code.
const PENDING_TTL_SECS: i64 = 10 * 60;
const CONNECT_CODE_TTL_SECS: i64 = 10 * 60;
const CONNECT_CODE_LEN: usize = 8;
/// The OAuth authorization code, not the connect code.
const AUTH_CODE_TTL_SECS: i64 = 60;
const ROTATION_GRACE_SECS: i64 = 30;
/// Sign-in requests kept; the oldest makes way, so a newcomer is never refused.
const MAX_PENDING: usize = 100;
const MAX_UNGRANTED_CLIENTS: u32 = 50;
const EVICTABLE_AGE_SECS: i64 = 3600;
const MAX_REDIRECT_URIS: usize = 5;
const MAX_URI_LEN: usize = 2048;
const MAX_STATE_LEN: usize = 2048;
const MAX_NAME_CHARS: usize = 60;
/// No look-alike characters (no `I`, `L`, `O`, `U`, `0`, `1`).
const CONNECT_CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";

fn system_clock() -> Clock {
    Arc::new(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
    })
}

fn error(code: &str, description: &str) -> OAuthError {
    OAuthError {
        error: code.to_string(),
        error_description: description.to_string(),
        redirect_to: None,
    }
}

fn server_error() -> OAuthError {
    error("server_error", "Something went wrong. Try again.")
}

fn invalid_grant() -> OAuthError {
    error("invalid_grant", "The code or token is not valid.")
}

fn store_failed(e: StoreError) -> OAuthError {
    tracing::warn!("mcp oauth: store failed: {e}");
    server_error()
}

fn random_bytes<const N: usize>() -> Result<[u8; N], OAuthError> {
    let mut out = [0u8; N];
    SystemRandom::new()
        .fill(&mut out)
        .map_err(|_| server_error())?;
    Ok(out)
}

/// 256 random bits, base64url.
fn random_token() -> Result<String, OAuthError> {
    Ok(URL_SAFE_NO_PAD.encode(random_bytes::<32>()?))
}

pub(super) fn sha256_b64(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(ring::digest::digest(
        &ring::digest::SHA256,
        value.as_bytes(),
    ))
}

fn same(a: &str, b: &str) -> bool {
    bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

/// `XXXX-XXXX`, uniformly drawn from [`CONNECT_CODE_ALPHABET`].
fn new_connect_code() -> Result<String, OAuthError> {
    let limit = 256 - (256 % CONNECT_CODE_ALPHABET.len());
    let mut out = String::new();
    loop {
        for byte in random_bytes::<16>()? {
            let byte = usize::from(byte);
            if byte >= limit {
                continue;
            }
            if out.len() == CONNECT_CODE_LEN / 2 {
                out.push('-');
            }
            out.push(char::from(
                CONNECT_CODE_ALPHABET[byte % CONNECT_CODE_ALPHABET.len()],
            ));
            if out.len() == CONNECT_CODE_LEN + 1 {
                return Ok(out);
            }
        }
    }
}

/// What is compared: case, spaces and dashes don't matter.
fn normalize_code(typed: &str) -> String {
    typed
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '-' | '\u{2010}'..='\u{2015}' | '\u{2212}'))
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// Strip control and text-direction characters, collapse spaces, cap the length.
fn clean_name(raw: &str) -> String {
    let visible: String = raw
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| {
            !c.is_control()
                && !matches!(c,
                    '\u{00ad}' | '\u{061c}' | '\u{180e}' | '\u{200b}'..='\u{200f}'
                    | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
        .collect();
    let collapsed = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return "Unnamed app".to_string();
    }
    if collapsed.chars().count() <= MAX_NAME_CHARS {
        return collapsed;
    }
    let capped: String = collapsed.chars().take(MAX_NAME_CHARS - 1).collect();
    format!("{}…", capped.trim_end())
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "[::1]")
}

/// `https:` anywhere, or `http:` on this computer; no fragment or user info.
fn parse_redirect_uri(raw: &str) -> Option<Url> {
    if raw.len() > MAX_URI_LEN || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if url.fragment().is_some() || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str()?;
    match url.scheme() {
        "https" => Some(url),
        "http" if is_loopback_host(host) => Some(url),
        _ => None,
    }
}

/// Exact match, except that a loopback `http:` URI may use any port.
fn redirect_matches(registered: &str, requested: &str) -> bool {
    if registered == requested {
        return true;
    }
    let (Some(mut a), Some(mut b)) = (
        parse_redirect_uri(registered),
        parse_redirect_uri(requested),
    ) else {
        return false;
    };
    a.scheme() == "http"
        && b.scheme() == "http"
        && a.set_port(None).is_ok()
        && b.set_port(None).is_ok()
        && a == b
}

/// The host to show for a redirect URI and whether we recognise it. The known
/// hosts match the browser origins in `vst-mcp/src/config.rs` (`FIXED_ORIGINS`).
pub(super) fn redirect_host(uri: &str) -> (String, McpHostKind) {
    let Some(url) = parse_redirect_uri(uri) else {
        return (String::new(), McpHostKind::Unknown);
    };
    let host = url.host_str().unwrap_or_default().to_string();
    let kind = if is_loopback_host(&host) {
        McpHostKind::Local
    } else if url.port().is_none()
        && matches!(
            host.as_str(),
            "claude.ai" | "claude.com" | "gemini.google.com"
        )
    {
        McpHostKind::Known
    } else {
        McpHostKind::Unknown
    };
    (host, kind)
}

/// Append OAuth response parameters to a redirect URI.
fn redirect_with(uri: &str, params: &[(&str, Option<&str>)]) -> Option<String> {
    let mut url = Url::parse(uri).ok()?;
    {
        let mut query = url.query_pairs_mut();
        for (key, value) in params {
            if let Some(value) = value {
                query.append_pair(key, value);
            }
        }
    }
    Some(url.into())
}

fn valid_challenge(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_verifier(value: &str) -> bool {
    (43..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
}

/// An `/authorize` request waiting for the user to paste a code. Never shown.
pub(super) struct PendingRequest {
    client_id: String,
    redirect_uri: String,
    client_state: Option<String>,
    code_challenge: String,
    issuer: String,
    created_at: i64,
    expires_at: i64,
}

/// The one code that lets an app in. Only its hash is kept.
struct ConnectCode {
    hash: String,
    access: McpAccess,
    expires_at: i64,
}

/// A refresh pair issued in the last 30 s, repeated to a concurrent or retried
/// request.
struct Rotation {
    client_id: String,
    issued_at: i64,
    refresh_hash: String,
    response: TokenResponse,
}

/// Everything held in memory.
#[derive(Default)]
pub(super) struct State {
    /// By request id.
    requests: HashMap<String, PendingRequest>,
    connect_code: Option<ConnectCode>,
    /// By the hash of the refresh token that was exchanged.
    rotations: HashMap<String, Rotation>,
}

impl State {
    /// Forget expired requests and the expired code.
    pub(super) fn prune(&mut self, now: i64) {
        self.requests.retain(|_, r| now < r.expires_at);
        if self
            .connect_code
            .as_ref()
            .is_some_and(|c| now >= c.expires_at)
        {
            self.connect_code = None;
        }
    }

    pub(super) fn forget_rotations(&mut self, client_id: &str) {
        self.rotations.retain(|_, r| r.client_id != client_id);
    }

    /// A new code, replacing any earlier one.
    pub(super) fn new_code(
        &mut self,
        access: McpAccess,
        now: i64,
    ) -> Result<McpConnectCode, OAuthError> {
        let code = new_connect_code()?;
        let expires_at = now + CONNECT_CODE_TTL_SECS;
        self.connect_code = Some(ConnectCode {
            hash: sha256_b64(&normalize_code(&code)),
            access,
            expires_at,
        });
        Ok(McpConnectCode { code, expires_at })
    }

    pub(super) fn cancel_code(&mut self) {
        self.connect_code = None;
    }

    /// Drop the code and every waiting request.
    pub(super) fn clear_sign_ins(&mut self) {
        self.connect_code = None;
        self.requests.clear();
    }

    fn add_request(&mut self, id: String, request: PendingRequest) {
        while self.requests.len() >= MAX_PENDING {
            let Some(oldest) = self
                .requests
                .iter()
                .min_by_key(|(_, r)| r.created_at)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            self.requests.remove(&oldest);
        }
        self.requests.insert(id, request);
    }
}

/// State shared by [`OAuthService`] and [`super::apps::AppsService`].
pub(super) struct Shared {
    pub store: StoreHandle,
    origin: Origin,
    notify: Notifier,
    clock: Clock,
    pub state: Mutex<State>,
}

impl Shared {
    pub(super) fn now(&self) -> i64 {
        (self.clock)()
    }

    fn origin(&self) -> Option<String> {
        self.origin.borrow().clone()
    }

    /// Delete an app's grant and tokens; the client row stays so it can ask
    /// again with the same id.
    pub(super) async fn revoke(
        &self,
        state: &mut State,
        client_id: &str,
    ) -> Result<(), StoreError> {
        state.forget_rotations(client_id);
        self.store.delete_mcp_grant_and_tokens(client_id).await?;
        self.notify.changed();
        Ok(())
    }

    /// The app's grant, unless it went unused for 30 days (then it is deleted).
    pub(super) async fn live_grant(
        &self,
        state: &mut State,
        client_id: &str,
    ) -> Result<Option<McpGrantRow>, StoreError> {
        let Some(grant) = self.store.mcp_grant(client_id).await? else {
            return Ok(None);
        };
        if self.now() >= grant.last_used_at + UNUSED_EXPIRY_SECS {
            self.revoke(state, client_id).await?;
            return Ok(None);
        }
        Ok(Some(grant))
    }

    /// A token was used for the first time, so the refresh token it came from
    /// can no longer be presented.
    async fn supersede_parent(&self, token: &McpTokenRow) -> Result<(), StoreError> {
        let Some(parent) = &token.parent_hash else {
            return Ok(());
        };
        if let Some(mut row) = self.store.mcp_token(parent).await? {
            if row.kind == TokenKind::Refresh && row.superseded_at.is_none() {
                // Kept on the parent, so it outlives the sweep of the used token.
                row.superseded_at = Some(self.now());
                self.store.update_mcp_token(row).await?;
            }
        }
        Ok(())
    }

    async fn verify(&self, access_token: &str) -> Result<Option<GrantCtx>, StoreError> {
        let hash = sha256_b64(access_token);
        let mut state = self.state.lock().await;
        let now = self.now();
        let Some(mut token) = self.store.mcp_token(&hash).await? else {
            return Ok(None);
        };
        if token.kind != TokenKind::Access || token.voided_at.is_some() || now >= token.expires_at {
            return Ok(None);
        }
        let Some(client) = self.store.mcp_client(&token.client_id).await? else {
            return Ok(None);
        };
        let Some(grant) = self.live_grant(&mut state, &client.client_id).await? else {
            return Ok(None);
        };
        if token.used_at.is_none() {
            self.supersede_parent(&token).await?;
            token.used_at = Some(now);
            self.store.update_mcp_token(token).await?;
        }
        let address = self.store.mcp_config().await?.public_url;
        let moved = address.is_some() && address != grant.last_address;
        if let Some(address) = address.filter(|_| moved) {
            self.store
                .set_mcp_grant_address(&client.client_id, &address)
                .await?;
        }
        if grant.last_used_at != now {
            self.store.touch_mcp_grant(&client.client_id, now).await?;
        }
        if moved || grant.last_used_at != now {
            self.notify.changed();
        }
        Ok(Some(GrantCtx {
            client_id: client.client_id,
            client_name: client.name,
            access: grant.access,
        }))
    }

    async fn register(&self, r: RegisterRequest) -> Result<RegisterResponse, OAuthError> {
        if r.redirect_uris.is_empty() || r.redirect_uris.len() > MAX_REDIRECT_URIS {
            return Err(error(
                "invalid_redirect_uri",
                "Register between 1 and 5 redirect addresses.",
            ));
        }
        if r.redirect_uris
            .iter()
            .any(|u| parse_redirect_uri(u).is_none())
        {
            return Err(error(
                "invalid_redirect_uri",
                "Redirect addresses must use https, or http on this computer.",
            ));
        }
        if !matches!(
            r.auth_method.as_str(),
            "none" | "client_secret_post" | "client_secret_basic"
        ) {
            return Err(error(
                "invalid_client_metadata",
                "Unsupported token endpoint authentication method.",
            ));
        }
        let client_id = URL_SAFE_NO_PAD.encode(random_bytes::<16>()?);
        let secret = (r.auth_method != "none").then(random_token).transpose()?;

        let mut state = self.state.lock().await;
        let now = self.now();
        self.make_room(&mut state, now).await?;
        self.store
            .insert_mcp_client(McpClientRow {
                client_id: client_id.clone(),
                name: clean_name(&r.client_name),
                redirect_uris: r.redirect_uris,
                auth_method: r.auth_method,
                secret_hash: secret.as_deref().map(sha256_b64),
                ever_granted: false,
                created_at: now,
            })
            .await
            .map_err(store_failed)?;
        Ok(RegisterResponse {
            client_id,
            client_secret: secret.map(Secret::new),
        })
    }

    /// Keep at most 50 clients that never had access, dropping only old ones.
    /// Those with a sign-in open go last, so strangers opening requests cannot
    /// stop a new app from registering.
    async fn make_room(&self, state: &mut State, now: i64) -> Result<(), OAuthError> {
        let count = self
            .store
            .count_ungranted_mcp_clients()
            .await
            .map_err(store_failed)?;
        let over = (count + 1).saturating_sub(MAX_UNGRANTED_CLIENTS) as usize;
        if over == 0 {
            return Ok(());
        }
        state.prune(now);
        let mut candidates = self
            .store
            .evictable_mcp_clients(now - EVICTABLE_AGE_SECS)
            .await
            .map_err(store_failed)?;
        if candidates.len() < over {
            return Err(error(
                "temporarily_unavailable",
                "Too many registrations. Try again later.",
            ));
        }
        // Stable, so oldest first is kept within each group.
        candidates.sort_by_key(|id| state.requests.values().any(|r| r.client_id == *id));
        for id in candidates.into_iter().take(over) {
            self.store
                .delete_mcp_client(&id)
                .await
                .map_err(store_failed)?;
            state.requests.retain(|_, r| r.client_id != id);
        }
        Ok(())
    }

    async fn authorize(&self, r: AuthorizeRequest) -> Result<AuthorizeResponse, OAuthError> {
        let mut state = self.state.lock().await;
        let now = self.now();
        state.prune(now);
        let client = self
            .store
            .mcp_client(&r.client_id)
            .await
            .map_err(store_failed)?
            .ok_or_else(|| error("invalid_request", "Unknown app. Add the connector again."))?;
        if parse_redirect_uri(&r.redirect_uri).is_none()
            || !client
                .redirect_uris
                .iter()
                .any(|u| redirect_matches(u, &r.redirect_uri))
        {
            return Err(error(
                "invalid_request",
                "This redirect address isn't registered for the app.",
            ));
        }
        if r.state.as_ref().is_some_and(|s| s.len() > MAX_STATE_LEN) {
            return Err(error("invalid_request", "The state value is too long."));
        }
        let issuer = self.origin().ok_or_else(server_error)?;

        // The redirect address is now trusted enough to carry errors back.
        let refuse = |code: &str, description: &str| {
            let redirect_to = redirect_with(
                &r.redirect_uri,
                &[
                    ("error", Some(code)),
                    ("state", r.state.as_deref()),
                    ("iss", Some(&issuer)),
                ],
            );
            OAuthError {
                redirect_to,
                ..error(code, description)
            }
        };
        if r.response_type != "code" {
            return Err(refuse(
                "unsupported_response_type",
                "Only the code response type is supported.",
            ));
        }
        if r.code_challenge_method != "S256" || !valid_challenge(&r.code_challenge) {
            return Err(refuse("invalid_request", "PKCE with S256 is required."));
        }
        if r.resource
            .as_ref()
            .is_some_and(|res| *res != format!("{issuer}/mcp"))
        {
            return Err(refuse("invalid_target", "Unknown resource."));
        }

        let (redirect_host, host_kind) = redirect_host(&r.redirect_uri);
        let request_id = random_token()?;
        let expires_at = now + PENDING_TTL_SECS;
        state.add_request(
            request_id.clone(),
            PendingRequest {
                client_id: client.client_id,
                redirect_uri: r.redirect_uri,
                client_state: r.state,
                code_challenge: r.code_challenge,
                issuer,
                created_at: now,
                expires_at,
            },
        );
        Ok(AuthorizeResponse {
            request_id,
            client_name: client.name,
            redirect_host,
            host_kind,
            expires_at,
        })
    }

    /// Check the pasted code; if it is the current one, grant its level to the
    /// request's app, use it up and hand back the redirect.
    async fn submit_code(&self, r: CodeRequest) -> Result<CodeResponse, OAuthError> {
        const fn refused(status: CodeState) -> CodeResponse {
            CodeResponse {
                status,
                redirect_to: None,
            }
        }
        let mut state = self.state.lock().await;
        let now = self.now();
        state.prune(now);
        let Some(request) = state.requests.get(&r.request_id) else {
            return Ok(refused(CodeState::Expired));
        };
        let typed = sha256_b64(&normalize_code(r.code.expose()));
        let Some(access) = state
            .connect_code
            .as_ref()
            .filter(|c| same(&c.hash, &typed))
            .map(|c| c.access)
        else {
            return Ok(refused(CodeState::WrongCode));
        };
        let client_id = request.client_id.clone();
        if self
            .store
            .mcp_client(&client_id)
            .await
            .map_err(store_failed)?
            .is_none()
        {
            return Ok(refused(CodeState::Expired));
        }
        let code = random_token()?;
        let redirect_to = redirect_with(
            &request.redirect_uri,
            &[
                ("code", Some(&code)),
                ("state", request.client_state.as_deref()),
                ("iss", Some(&request.issuer)),
            ],
        )
        .ok_or_else(server_error)?;
        let token = McpTokenRow {
            hash: sha256_b64(&code),
            client_id: client_id.clone(),
            kind: TokenKind::Code,
            parent_hash: None,
            expires_at: now + AUTH_CODE_TTL_SECS,
            used_at: None,
            voided_at: None,
            redirect_uri: Some(request.redirect_uri.clone()),
            code_challenge: Some(request.code_challenge.clone()),
            superseded_at: None,
        };
        // A new sign-in replaces the old one, tokens and all.
        state.forget_rotations(&client_id);
        self.store
            .delete_mcp_grant_and_tokens(&client_id)
            .await
            .map_err(store_failed)?;
        // The sign-in came through the address that is published now.
        let last_address = self
            .store
            .mcp_config()
            .await
            .map_err(store_failed)?
            .public_url;
        self.store
            .upsert_mcp_grant(McpGrantRow {
                last_address,
                client_id: client_id.clone(),
                access,
                created_at: now,
                last_used_at: now,
            })
            .await
            .map_err(store_failed)?;
        self.store
            .mark_mcp_client_granted(&client_id)
            .await
            .map_err(store_failed)?;
        self.store
            .insert_mcp_token(token)
            .await
            .map_err(store_failed)?;
        state.connect_code = None;
        state.requests.remove(&r.request_id);
        self.notify.changed();
        Ok(CodeResponse {
            status: CodeState::Approved,
            redirect_to: Some(Secret::new(redirect_to)),
        })
    }

    async fn token(&self, r: TokenRequest) -> Result<TokenResponse, OAuthError> {
        let mut state = self.state.lock().await;
        let client = self
            .store
            .mcp_client(&r.client_id)
            .await
            .map_err(store_failed)?
            .ok_or_else(|| error("invalid_client", "Unknown client."))?;
        if let Some(expected) = &client.secret_hash {
            let presented = r.client_secret.as_ref().map(|s| sha256_b64(s.expose()));
            if !presented.is_some_and(|p| same(&p, expected)) {
                return Err(error("invalid_client", "Wrong client secret."));
            }
        }
        if let Some(resource) = &r.resource {
            if self.origin().map(|o| format!("{o}/mcp")).as_ref() != Some(resource) {
                return Err(error("invalid_target", "Unknown resource."));
            }
        }
        match r.grant_type.as_str() {
            "authorization_code" => self.exchange_code(&mut state, &client.client_id, r).await,
            "refresh_token" => self.refresh(&mut state, &client.client_id, r).await,
            _ => Err(error("unsupported_grant_type", "Unsupported grant type.")),
        }
    }

    async fn exchange_code(
        &self,
        state: &mut State,
        client_id: &str,
        r: TokenRequest,
    ) -> Result<TokenResponse, OAuthError> {
        let (Some(code), Some(verifier), Some(redirect_uri)) =
            (r.code, r.code_verifier, r.redirect_uri)
        else {
            return Err(error(
                "invalid_request",
                "code, code_verifier and redirect_uri are required.",
            ));
        };
        let now = self.now();
        let mut row = self
            .store
            .mcp_token(&sha256_b64(code.expose()))
            .await
            .map_err(store_failed)?
            .filter(|t| t.kind == TokenKind::Code && t.client_id == client_id)
            .ok_or_else(invalid_grant)?;
        if row.used_at.is_some() {
            self.revoke(state, client_id).await.map_err(store_failed)?;
            return Err(invalid_grant());
        }
        let challenge_ok = valid_verifier(verifier.expose())
            && row
                .code_challenge
                .as_deref()
                .is_some_and(|c| same(&sha256_b64(verifier.expose()), c));
        if now >= row.expires_at
            || row.redirect_uri.as_deref() != Some(&redirect_uri)
            || !challenge_ok
        {
            return Err(invalid_grant());
        }
        if self
            .live_grant(state, client_id)
            .await
            .map_err(store_failed)?
            .is_none()
        {
            return Err(invalid_grant());
        }
        let (response, _) = self.issue(client_id, &row.hash).await?;
        row.used_at = Some(now);
        // Kept past its 60 s so that a later reuse still revokes.
        row.expires_at = now + REFRESH_TTL_SECS;
        self.store
            .update_mcp_token(row)
            .await
            .map_err(store_failed)?;
        Ok(response)
    }

    async fn refresh(
        &self,
        state: &mut State,
        client_id: &str,
        r: TokenRequest,
    ) -> Result<TokenResponse, OAuthError> {
        let presented = r
            .refresh_token
            .ok_or_else(|| error("invalid_request", "refresh_token is required."))?;
        let hash = sha256_b64(presented.expose());
        let now = self.now();
        state
            .rotations
            .retain(|_, rot| now - rot.issued_at < ROTATION_GRACE_SECS);
        let mut row = self
            .store
            .mcp_token(&hash)
            .await
            .map_err(store_failed)?
            .filter(|t| t.kind == TokenKind::Refresh && t.client_id == client_id)
            .ok_or_else(invalid_grant)?;
        if self
            .live_grant(state, client_id)
            .await
            .map_err(store_failed)?
            .is_none()
        {
            return Err(invalid_grant());
        }
        if let Some(rotation) = state.rotations.get(&hash) {
            let pair = self
                .store
                .mcp_token(&rotation.refresh_hash)
                .await
                .map_err(store_failed)?;
            if pair.is_some_and(|p| p.voided_at.is_none()) {
                return Ok(rotation.response.clone());
            }
        }
        if now >= row.expires_at {
            return Err(invalid_grant());
        }
        if let Some(voided_at) = row.voided_at {
            if now - voided_at >= ROTATION_GRACE_SECS {
                self.revoke(state, client_id).await.map_err(store_failed)?;
            }
            return Err(invalid_grant());
        }
        if row.superseded_at.is_some() {
            self.revoke(state, client_id).await.map_err(store_failed)?;
            return Err(invalid_grant());
        }

        self.supersede_parent(&row).await.map_err(store_failed)?;
        for mut child in self
            .store
            .mcp_token_children(&hash)
            .await
            .map_err(store_failed)?
        {
            if child.voided_at.is_none() {
                child.voided_at = Some(now);
                self.store
                    .update_mcp_token(child)
                    .await
                    .map_err(store_failed)?;
            }
        }
        let (response, refresh_hash) = self.issue(client_id, &hash).await?;
        row.used_at.get_or_insert(now);
        self.store
            .update_mcp_token(row)
            .await
            .map_err(store_failed)?;
        state.rotations.insert(
            hash,
            Rotation {
                client_id: client_id.to_string(),
                issued_at: now,
                refresh_hash,
                response: response.clone(),
            },
        );
        Ok(response)
    }

    /// A new access and refresh pair; returns the refresh token's hash too.
    async fn issue(
        &self,
        client_id: &str,
        parent_hash: &str,
    ) -> Result<(TokenResponse, String), OAuthError> {
        let now = self.now();
        let access = random_token()?;
        let refresh = random_token()?;
        let refresh_hash = sha256_b64(&refresh);
        for (hash, kind, ttl) in [
            (sha256_b64(&access), TokenKind::Access, ACCESS_TTL_SECS),
            (refresh_hash.clone(), TokenKind::Refresh, REFRESH_TTL_SECS),
        ] {
            self.store
                .insert_mcp_token(McpTokenRow {
                    hash,
                    client_id: client_id.to_string(),
                    kind,
                    parent_hash: Some(parent_hash.to_string()),
                    expires_at: now + ttl,
                    used_at: None,
                    voided_at: None,
                    redirect_uri: None,
                    code_challenge: None,
                    superseded_at: None,
                })
                .await
                .map_err(store_failed)?;
        }
        let response = TokenResponse {
            access_token: Secret::new(access),
            token_type: "Bearer".to_string(),
            expires_in: ACCESS_TTL_SECS,
            refresh_token: Secret::new(refresh),
            scope: SCOPE.to_string(),
        };
        Ok((response, refresh_hash))
    }
}

/// Run `work` to the end even if the caller goes away. `None` if it panicked.
pub(super) async fn detached<T: Send + 'static>(
    work: impl Future<Output = T> + Send + 'static,
) -> Option<T> {
    tokio::spawn(work).await.ok()
}

pub struct OAuthService {
    shared: Arc<Shared>,
}

impl OAuthService {
    pub fn new(store: StoreHandle, origin: Origin, notify: Notifier) -> Self {
        Self::with_clock(store, origin, notify, system_clock())
    }

    /// [`Self::new`] with the time source replaced.
    pub fn with_clock(store: StoreHandle, origin: Origin, notify: Notifier, clock: Clock) -> Self {
        Self {
            shared: Arc::new(Shared {
                store,
                origin,
                notify,
                clock,
                state: Mutex::new(State::default()),
            }),
        }
    }

    pub(super) fn shared(&self) -> Arc<Shared> {
        self.shared.clone()
    }
}

#[async_trait]
impl Auth for OAuthService {
    async fn register(&self, r: RegisterRequest) -> Result<RegisterResponse, OAuthError> {
        let shared = self.shared();
        detached(async move { shared.register(r).await })
            .await
            .unwrap_or_else(|| Err(server_error()))
    }

    async fn authorize(&self, r: AuthorizeRequest) -> Result<AuthorizeResponse, OAuthError> {
        let shared = self.shared();
        detached(async move { shared.authorize(r).await })
            .await
            .unwrap_or_else(|| Err(server_error()))
    }

    async fn submit_code(&self, r: CodeRequest) -> Result<CodeResponse, OAuthError> {
        let shared = self.shared();
        detached(async move { shared.submit_code(r).await })
            .await
            .unwrap_or_else(|| Err(server_error()))
    }

    async fn token(&self, r: TokenRequest) -> Result<TokenResponse, OAuthError> {
        let shared = self.shared();
        detached(async move { shared.token(r).await })
            .await
            .unwrap_or_else(|| Err(server_error()))
    }

    async fn verify(&self, access_token: &str) -> Option<GrantCtx> {
        let shared = self.shared();
        let token = access_token.to_string();
        match detached(async move { shared.verify(&token).await }).await {
            Some(Ok(grant)) => grant,
            Some(Err(e)) => {
                tracing::warn!("mcp oauth: verify failed: {e}");
                None
            }
            None => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirect_uri_table() {
        for ok in [
            "https://claude.ai/api/mcp/auth_callback",
            "https://example.com/cb?x=1",
            "http://127.0.0.1:8080/cb",
            "http://localhost/cb",
            "http://[::1]:9/cb",
        ] {
            assert!(parse_redirect_uri(ok).is_some(), "{ok}");
        }
        for bad in [
            "http://example.com/cb",
            "http://127.0.0.1.example.com/cb",
            "http://192.168.1.5/cb",
            "https://claude.ai@evil.example/cb",
            "https://claude.ai/cb#frag",
            "javascript:alert(1)",
            "com.example.app:/cb",
            "/cb",
        ] {
            assert!(parse_redirect_uri(bad).is_none(), "{bad}");
        }

        // Only loopback http ignores the port.
        assert!(redirect_matches(
            "http://127.0.0.1/cb",
            "http://127.0.0.1:5000/cb"
        ));
        assert!(!redirect_matches(
            "http://127.0.0.1/cb",
            "http://127.0.0.1:5000/other"
        ));
        assert!(!redirect_matches(
            "http://127.0.0.1/cb",
            "http://localhost/cb"
        ));
        assert!(!redirect_matches(
            "https://example.com/cb",
            "https://example.com:8443/cb"
        ));
        assert!(!redirect_matches(
            "https://example.com/cb",
            "https://example.com/cb?next=x"
        ));

        assert_eq!(redirect_host("https://claude.ai/cb").1, McpHostKind::Known);
        assert_eq!(
            redirect_host("https://claude.ai.example.com/cb").1,
            McpHostKind::Unknown
        );
        assert_eq!(redirect_host("http://localhost:1/cb").1, McpHostKind::Local);
    }

    #[test]
    fn a_code_is_eight_unambiguous_symbols_and_typing_it_loosely_is_fine() {
        let code = new_connect_code().unwrap();
        assert_eq!(code.len(), 9);
        assert_eq!(&code[4..5], "-");
        assert!(code
            .bytes()
            .all(|b| b == b'-' || CONNECT_CODE_ALPHABET.contains(&b)));
        assert_eq!(normalize_code(" ab2c \u{2013}d3-4e\n"), "AB2CD34E");
    }
}
