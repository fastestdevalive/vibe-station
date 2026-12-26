//! `routes/mobileAuth.ts` — QR auth codes, tunnel enablement, and `/mobile-auth` redemption gate.
//!
//! Ports `daemon/src/routes/mobileAuth.ts` (350 LOC).
//! Includes in-memory 20 attempts/min rate limiter and 60s stale-code background janitor.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use ring::rand::{SecureRandom, SystemRandom};
use vst_lifecycle::cloudflared;
use vst_machine::MachineHandle;
use vst_store::StoreHandle;
use vst_types::domain::TokenScope;
use vst_types::rest::doctor_hints;
use vst_types::rest::mobile_auth::{
    CloudflaredBinary, ConnectionType, LocalQrResult, MobileQrResult, TunnelDisableResult,
    TunnelEnableResult, TunnelStatus,
};
use vst_types::ws::{RemoteSession, ServerMessage};
use vst_ws::broadcaster::WsHub;

use crate::auth::{
    mint_token, AuthState, BrowserSession, BROWSER_TTL_MS, COOKIE_NAME, SAVED_TTL_MS,
};
use crate::auth_store::token_hash;
use crate::client_info::{client_from_user_agent, default_name, explicit_client, ClientHints};

const RATE_LIMIT_WINDOW_MS: u64 = 60 * 1000;
const MOBILE_RATE_LIMIT_MAX: u32 = 20;

struct RateLimitEntry {
    count: u32,
    reset_at: Instant,
}

static RATE_LIMITER: Mutex<Option<HashMap<String, RateLimitEntry>>> = Mutex::new(None);

/// Check if CF-Connecting-IP or remote IP is within 20 attempts / min.
pub fn check_mobile_auth_rate_limit(ip: &str) -> bool {
    let mut guard = RATE_LIMITER.lock().unwrap();
    let map = guard.get_or_insert_with(HashMap::new);
    let now = Instant::now();

    if let Some(entry) = map.get_mut(ip) {
        if now > entry.reset_at {
            entry.count = 1;
            entry.reset_at = now + Duration::from_millis(RATE_LIMIT_WINDOW_MS);
            true
        } else {
            entry.count += 1;
            entry.count <= MOBILE_RATE_LIMIT_MAX
        }
    } else {
        map.insert(
            ip.to_string(),
            RateLimitEntry {
                count: 1,
                reset_at: now + Duration::from_millis(RATE_LIMIT_WINDOW_MS),
            },
        );
        true
    }
}

/// Log-safe prefix of an attacker-controlled one-time code: the first 8 chars
/// (never bytes -- slicing a `String` at a byte offset panics mid-UTF-8, and
/// release builds abort on panic), with anything non-alphanumeric masked so a
/// decoded `%0A` can't forge log lines. Minted codes are hex, so this is
/// lossless for real codes.
pub fn code_prefix(code: &str) -> String {
    code.chars()
        .take(8)
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '?' })
        .collect()
}

/// Debug-level diagnostic for one `/mobile-auth` request: method (HEAD is
/// served by the GET handler), peer, and the headers that identify prefetch /
/// app-launch duplicates. Never logs the full code, cookie values or tokens.
pub fn log_redeem_request(
    method: &axum::http::Method,
    code: Option<&str>,
    peer_ip: Option<&str>,
    headers: &axum::http::HeaderMap,
) {
    let h = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("-")
    };
    tracing::debug!(
        "[mobile-auth] {method} code={}… peer={} xff={} proto={} host={} cookie={} ua={:?} \
         sec-fetch(dest={} mode={} site={} user={}) purpose={} sec-purpose={} referer={}",
        code.map_or_else(|| "-".to_string(), code_prefix),
        peer_ip.unwrap_or("-"),
        h("x-forwarded-for"),
        h("x-forwarded-proto"),
        h("host"),
        headers.contains_key(axum::http::header::COOKIE),
        h("user-agent"),
        h("sec-fetch-dest"),
        h("sec-fetch-mode"),
        h("sec-fetch-site"),
        h("sec-fetch-user"),
        h("purpose"),
        h("sec-purpose"),
        // The query can carry the code and the machine name.
        h("referer").split('?').next().unwrap_or_default(),
    );
}

/// A one-time auth code entry.
#[derive(Clone, Debug)]
pub struct OneTimeCode {
    pub created_at: i64,
    pub consumed: bool,
    pub origin: String, // "tunnel" | "local"
}

/// Shared store for one-time auth codes with a background janitor.
#[derive(Clone)]
pub struct OneTimeCodeStore {
    codes: Arc<RwLock<HashMap<String, OneTimeCode>>>,
}

impl Default for OneTimeCodeStore {
    fn default() -> Self {
        Self::new()
    }
}

impl OneTimeCodeStore {
    pub fn new() -> Self {
        let codes: Arc<RwLock<HashMap<String, OneTimeCode>>> =
            Arc::new(RwLock::new(HashMap::<String, OneTimeCode>::new()));
        let codes_clone = codes.clone();

        // Stale code janitor task (60s cleanup interval for codes older than 60s)
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(60));
            loop {
                interval.tick().await;
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                let cutoff = now - 60_000;
                let mut guard = codes_clone.write().unwrap();
                guard.retain(|_, entry| entry.created_at >= cutoff);
            }
        });

        Self { codes }
    }

    /// Mint a new 32-byte hex one-time auth code with 30s TTL.
    pub fn mint_one_time_code(&self, origin: &str) -> (String, i64) {
        let rng = SystemRandom::new();
        let mut bytes = [0u8; 32];
        rng.fill(&mut bytes).expect("system random fill failed");
        let mut code = String::with_capacity(64);
        for b in bytes {
            use std::fmt::Write;
            let _ = write!(code, "{:02x}", b);
        }

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);

        tracing::info!(
            "[mobile-auth] minted code {}… origin={}",
            code_prefix(&code),
            origin
        );
        self.codes.write().unwrap().insert(
            code.clone(),
            OneTimeCode {
                created_at: now,
                consumed: false,
                origin: origin.to_string(),
            },
        );

        (code, now + 30_000)
    }

    /// Invalidate any codes minted for the tunnel origin when tunnel is disabled.
    pub fn invalidate_tunnel_codes(&self) {
        let mut guard = self.codes.write().unwrap();
        guard.retain(|_, entry| entry.origin != "tunnel");
    }

    pub fn get_code(&self, code: &str) -> Option<OneTimeCode> {
        self.codes.read().unwrap().get(code).cloned()
    }

    pub fn mark_consumed(&self, code: &str) {
        let mut guard = self.codes.write().unwrap();
        if let Some(entry) = guard.get_mut(code) {
            entry.consumed = true;
        }
    }

    /// Atomically check-and-burn a code in one write-lock acquisition.
    ///
    /// Found in review: `redeem_common` used to call `get_code` (a read lock)
    /// and then, separately, `mark_consumed` (its own write lock) -- two
    /// concurrent `GET /continue?code=X` requests on different tokio worker
    /// threads could both observe `consumed == false` under their own read
    /// lock before either one's write lock ran, letting the same one-time
    /// code mint two Browser sessions instead of one. Folding the check and
    /// the mutation into a single write-lock critical section makes the
    /// "only the winning caller sees a valid code" guarantee actually hold.
    /// Returns the entry (still marked unconsumed, as it was found) only for
    /// the caller that wins; every other caller — including one that arrives
    /// after the code was already consumed, expired, or origin-mismatched —
    /// gets `None`.
    pub fn consume_if_valid(
        &self,
        code: &str,
        expected_origin: &str,
        now: i64,
    ) -> Option<OneTimeCode> {
        let mut guard = self.codes.write().unwrap();
        let entry = guard.get_mut(code)?;
        let valid =
            entry.origin == expected_origin && !entry.consumed && (now - entry.created_at < 30_000);
        if !valid {
            return None;
        }
        entry.consumed = true;
        Some(entry.clone())
    }
}

/// Helper function to mint one-time code on a shared store.
pub fn mint_one_time_code(store: &OneTimeCodeStore, origin: &str) -> (String, i64) {
    store.mint_one_time_code(origin)
}

/// Response from `/mobile-auth` endpoint (HTML or JSON error).
#[derive(Debug, Clone)]
pub struct MobileAuthRedeemResponse {
    pub status: u16,
    pub html: String,
    pub set_cookie: Option<String>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum MobileAuthRouteError {
    #[error("TUNNEL_ONLY_BLOCKED")]
    TunnelOnlyBlocked,
    #[error("Tunnel unavailable in no-auth mode")]
    NoAuthMode,
    #[error("Tunnel already enabled")]
    AlreadyEnabled { tunnel_url: String },
    #[error("Tunnel not enabled")]
    TunnelNotEnabled,
    #[error("Network access disabled")]
    NetworkAccessDisabled,
    #[error("No network interface found")]
    NoNetworkInterface,
    #[error("cloudflared is not installed")]
    CloudflaredNotInstalled,
    #[error("cloudflared at {path} is unusable: {error}")]
    CloudflaredUnusable { path: String, error: String },
    #[error("Rate limit exceeded")]
    RateLimitExceeded,
    #[error("Missing code parameter")]
    MissingCode,
    #[error("Auth not configured")]
    AuthNotConfigured,
    #[error("internal_error: {0}")]
    Internal(String),
}

impl MobileAuthRouteError {
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::TunnelOnlyBlocked => "TUNNEL_ONLY_BLOCKED",
            Self::NoAuthMode => "conflict",
            Self::AlreadyEnabled { .. } => "conflict",
            Self::TunnelNotEnabled => "conflict",
            Self::NetworkAccessDisabled => "conflict",
            Self::NoNetworkInterface => "unavailable",
            Self::CloudflaredNotInstalled | Self::CloudflaredUnusable { .. } => "conflict",
            Self::RateLimitExceeded => "rate_limit_exceeded",
            Self::MissingCode => "missing_code",
            Self::AuthNotConfigured => "auth_not_configured",
            Self::Internal(_) => "internal_error",
        }
    }
}

/// Map a tunnel-owner error onto the route's typed errors: a missing/unusable
/// binary is a 409 with a machine-readable `code`, everything else stays a 500.
pub fn cloudflared_error_to_route_error(e: cloudflared::CloudflaredError) -> MobileAuthRouteError {
    match e {
        cloudflared::CloudflaredError::NotInstalled => {
            MobileAuthRouteError::CloudflaredNotInstalled
        }
        cloudflared::CloudflaredError::Unusable { path, error } => {
            MobileAuthRouteError::CloudflaredUnusable { path, error }
        }
        other => MobileAuthRouteError::Internal(other.to_string()),
    }
}

/// Handler for `/auth/tunnel/*`, `/auth/local-qr`, `/auth/mobile-qr`, and `/mobile-auth`.
#[derive(Clone)]
pub struct MobileAuthRoutes {
    auth_state: Option<AuthState>,
    code_store: OneTimeCodeStore,
    port: u16,
    no_auth: bool,
    network_access: Arc<AtomicBool>,
    store: Option<StoreHandle>,
    ws_hub: Option<Arc<WsHub>>,
    machine: Option<MachineHandle>,
}

impl MobileAuthRoutes {
    pub fn new(
        auth_state: Option<AuthState>,
        code_store: OneTimeCodeStore,
        port: u16,
        no_auth: bool,
    ) -> Self {
        Self {
            auth_state,
            code_store,
            port,
            no_auth,
            network_access: Arc::new(AtomicBool::new(true)),
            store: None,
            ws_hub: None,
            machine: None,
        }
    }

    /// Adds this machine's identity to the pairing QR URLs.
    pub fn with_machine(mut self, machine: MachineHandle) -> Self {
        self.machine = Some(machine);
        self
    }

    fn pairing_params(&self) -> String {
        self.machine
            .as_ref()
            .map(MachineHandle::pairing_params)
            .unwrap_or_default()
    }

    /// Lets a successful `/mobile-auth` redemption announce the newly paired
    /// device (`remote:connected`) so the Settings QR popup can close itself.
    pub fn with_ws_hub(mut self, hub: Arc<WsHub>) -> Self {
        self.ws_hub = Some(hub);
        self
    }

    /// Whether the daemon listens beyond loopback. Defaults to true so callers
    /// that don't care (tests) keep the old behavior. Wrapper creating a fresh
    /// `Arc` from a plain bool.
    pub fn with_network_access(mut self, on: bool) -> Self {
        self.network_access = Arc::new(AtomicBool::new(on));
        self
    }

    /// Share the daemon's LIVE network flag (a single `Arc<AtomicBool>` owned by
    /// `NetworkControl`), so `local_qr` reads the current toggle, not a startup
    /// constant.
    pub fn with_network_flag(mut self, flag: Arc<AtomicBool>) -> Self {
        self.network_access = flag;
        self
    }

    pub fn with_store(mut self, store: StoreHandle) -> Self {
        self.store = Some(store);
        self
    }

    /// Check if request arrived from remote tunnel or non-loopback reverse proxy.
    pub fn is_tunnel_request(
        &self,
        cf_connecting_ip: Option<&str>,
        x_forwarded_proto: Option<&str>,
        peer_ip: Option<&str>,
    ) -> bool {
        if cf_connecting_ip.map_or(false, |ip| !ip.trim().is_empty()) {
            return true;
        }
        if x_forwarded_proto == Some("https") {
            if let Some(ip) = peer_ip {
                if ip != "127.0.0.1" && ip != "::1" && ip != "::ffff:127.0.0.1" {
                    return true;
                }
            }
        }
        false
    }

    /// `POST /auth/tunnel/enable`
    pub async fn enable_tunnel(
        &self,
        is_remote: bool,
    ) -> Result<TunnelEnableResult, MobileAuthRouteError> {
        if is_remote {
            return Err(MobileAuthRouteError::TunnelOnlyBlocked);
        }
        if self.no_auth || self.auth_state.is_none() {
            return Err(MobileAuthRouteError::NoAuthMode);
        }
        let store = match &self.store {
            Some(s) => s,
            None => return Err(MobileAuthRouteError::Internal("store not set".to_string())),
        };

        let current = cloudflared::get_state(store)
            .await
            .map_err(|e| MobileAuthRouteError::Internal(e.to_string()))?;

        if current.enabled {
            if let Some(url) = current.url {
                return Err(MobileAuthRouteError::AlreadyEnabled { tunnel_url: url });
            }
        }

        let tunnel_port = std::env::var("VST_TUNNEL_PORT")
            .ok()
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(self.port);

        let url = cloudflared::enable(tunnel_port, store)
            .await
            .map_err(cloudflared_error_to_route_error)?;

        Ok(TunnelEnableResult {
            tunnel_url: url,
            enabled: true,
            error: None,
        })
    }

    /// `POST /auth/tunnel/disable`
    pub async fn disable_tunnel(
        &self,
        is_remote: bool,
    ) -> Result<TunnelDisableResult, MobileAuthRouteError> {
        if is_remote {
            return Err(MobileAuthRouteError::TunnelOnlyBlocked);
        }
        self.code_store.invalidate_tunnel_codes();
        if let Some(store) = &self.store {
            let _ = cloudflared::disable(store).await;
        }
        Ok(TunnelDisableResult { enabled: false })
    }

    /// `GET /auth/tunnel/status`
    ///
    /// `include_binary` (`?binary=1`) runs the locator + a bounded `--version`
    /// probe and fills `binary` / `hostOs` / `installHint`; without it the three
    /// fields stay `None` and are omitted from the body, so the dashboard's 30s
    /// poll never spawns a process (Decision 6).
    pub async fn tunnel_status(
        &self,
        include_binary: bool,
    ) -> Result<TunnelStatus, MobileAuthRouteError> {
        let binary = if include_binary {
            Some(cloudflared::locate::resolve().await)
        } else {
            None
        };
        let host_os = include_binary.then(|| std::env::consts::OS.to_string());
        let install_hint = match &binary {
            Some(b) if !matches!(b, CloudflaredBinary::Installed { .. }) => {
                doctor_hints::hint_dto("cloudflared")
            }
            _ => None,
        };

        let store = match &self.store {
            Some(s) => s,
            None => {
                return Ok(TunnelStatus {
                    enabled: false,
                    tunnel_url: None,
                    started_at: None,
                    binary,
                    host_os,
                    install_hint,
                })
            }
        };

        let row = store.get_tunnel_state().await;
        Ok(TunnelStatus {
            enabled: row.enabled,
            tunnel_url: row.current_url,
            started_at: row.started_at,
            binary,
            host_os,
            install_hint,
        })
    }

    /// `POST /auth/local-qr`
    pub async fn local_qr(&self, is_remote: bool) -> Result<LocalQrResult, MobileAuthRouteError> {
        if is_remote {
            return Err(MobileAuthRouteError::TunnelOnlyBlocked);
        }
        if !self.network_access.load(Ordering::SeqCst) {
            return Err(MobileAuthRouteError::NetworkAccessDisabled);
        }

        // Pick best IP: Tailscale 100.64.0.0/10 first, then LAN IPv4
        let (ip, conn_type) =
            pick_best_network_ip().ok_or(MobileAuthRouteError::NoNetworkInterface)?;

        let (code, expires_at) = self.code_store.mint_one_time_code("local");
        let qr_url = format!(
            "http://{}:{}/mobile-auth?code={}{}",
            ip,
            self.port,
            code,
            self.pairing_params()
        );

        Ok(LocalQrResult {
            qr_url,
            expires_at,
            connection_type: conn_type,
        })
    }

    /// `POST /auth/mobile-qr`
    pub async fn mobile_qr(&self, is_remote: bool) -> Result<MobileQrResult, MobileAuthRouteError> {
        if is_remote {
            return Err(MobileAuthRouteError::TunnelOnlyBlocked);
        }

        let store = match &self.store {
            Some(s) => s,
            None => return Err(MobileAuthRouteError::TunnelNotEnabled),
        };

        let state = cloudflared::get_state(store)
            .await
            .map_err(|e| MobileAuthRouteError::Internal(e.to_string()))?;

        if !state.enabled || state.url.is_none() {
            return Err(MobileAuthRouteError::TunnelNotEnabled);
        }

        let tunnel_url = state.url.unwrap();
        let (code, expires_at) = self.code_store.mint_one_time_code("tunnel");
        let qr_url = format!(
            "{}/mobile-auth?code={}{}",
            tunnel_url,
            code,
            self.pairing_params()
        );

        Ok(MobileQrResult { qr_url, expires_at })
    }

    /// `GET /mobile-auth?code=`. `host` is the request's `Host` header.
    pub async fn mobile_auth(
        &self,
        code_param: Option<String>,
        client_ip: Option<&str>,
        host: Option<&str>,
        via_tunnel: bool,
        hints: ClientHints<'_>,
    ) -> MobileAuthRedeemResponse {
        let expected_origin = if via_tunnel { "tunnel" } else { "local" };
        let saved = is_saved_login(via_tunnel, client_ip, host);
        match self
            .redeem_common(
                code_param,
                client_ip,
                expected_origin,
                via_tunnel,
                saved,
                hints,
            )
            .await
        {
            Ok(s) => {
                // The code was just redeemed: tell connected UIs a new device
                // paired (the QR popup closes on it). Not sent for `/continue`
                // -- that is the CLI opening a browser, not a QR scan.
                if let Some(hub) = &self.ws_hub {
                    hub.broadcast_all(&ServerMessage::RemoteConnected { session: s.session });
                }
                MobileAuthRedeemResponse {
                    status: 200,
                    html: SUCCESS_HTML.to_string(),
                    set_cookie: Some(s.set_cookie),
                }
            }
            Err(RedeemError::RateLimited) => MobileAuthRedeemResponse {
                status: 429,
                html: "Rate limit exceeded".to_string(),
                set_cookie: None,
            },
            Err(RedeemError::MissingCode) => MobileAuthRedeemResponse {
                status: 400,
                html: "Missing code parameter".to_string(),
                set_cookie: None,
            },
            Err(RedeemError::Invalid) => MobileAuthRedeemResponse {
                status: 410,
                html: EXPIRED_HTML.to_string(),
                set_cookie: None,
            },
            Err(RedeemError::AuthNotConfigured) => MobileAuthRedeemResponse {
                status: 503,
                html: "Auth not configured".to_string(),
                set_cookie: None,
            },
        }
    }

    /// `GET /continue?code=` — CLI-opened browser tab authentication
    /// (`cli-daemon-unification` Part 02, CUJ4). Reuses the exact same
    /// mint/redeem mechanism as `mobile_auth` above, under a distinct
    /// `"local-cli"` origin so codes can't cross-redeem between flows.
    /// Never reached over a tunnel — the caller (`handle_continue_redeem`)
    /// rejects `via_tunnel` before this is ever invoked, so the cookie is
    /// unconditionally the non-`Secure` local shape.
    pub async fn continue_redeem(
        &self,
        code_param: Option<String>,
        client_ip: Option<&str>,
        hints: ClientHints<'_>,
    ) -> ContinueRedeemResponse {
        // No-auth mode: redeem_common's AuthNotConfigured path (503) is fine
        // for the rare /mobile-auth case, but would be the GUARANTEED outcome
        // here in every VST_NO_AUTH=1 dev-sandbox/testing setup — degrade to
        // a plain redirect (no cookie needed; the daemon already trusts
        // everything in no-auth mode) instead of a confusing 503.
        if self.auth_state.is_none() {
            return ContinueRedeemResponse {
                status: 302,
                redirect_to: Some("/".to_string()),
                error_html: None,
                set_cookie: None,
            };
        }

        match self
            .redeem_common(code_param, client_ip, "local-cli", false, false, hints)
            .await
        {
            Ok(s) => ContinueRedeemResponse {
                status: 302,
                redirect_to: Some("/".to_string()),
                error_html: None,
                set_cookie: Some(s.set_cookie),
            },
            Err(RedeemError::RateLimited) => ContinueRedeemResponse {
                status: 429,
                redirect_to: None,
                error_html: Some("Rate limit exceeded".to_string()),
                set_cookie: None,
            },
            Err(RedeemError::MissingCode) => ContinueRedeemResponse {
                status: 400,
                redirect_to: None,
                error_html: Some("Missing code parameter".to_string()),
                set_cookie: None,
            },
            Err(RedeemError::Invalid) => ContinueRedeemResponse {
                status: 410,
                redirect_to: None,
                error_html: Some(EXPIRED_HTML.to_string()),
                set_cookie: None,
            },
            Err(RedeemError::AuthNotConfigured) => ContinueRedeemResponse {
                status: 503,
                redirect_to: None,
                error_html: Some("Auth not configured".to_string()),
                set_cookie: None,
            },
        }
    }

    /// Mint a one-time code for the browser "continue" flow (`origin: "local-cli"`).
    /// Same `TunnelOnlyBlocked` guard as `mobile_qr`/`local_qr` — this flow is
    /// only ever reached same-machine (CUJ2a/2b spawn the daemon locally),
    /// never through the Cloudflare tunnel.
    pub fn mint_continue_code(
        &self,
        is_remote: bool,
    ) -> Result<(String, i64), MobileAuthRouteError> {
        if is_remote {
            return Err(MobileAuthRouteError::TunnelOnlyBlocked);
        }
        Ok(self.code_store.mint_one_time_code("local-cli"))
    }

    /// Shared validate-and-mint-cookie logic behind both `/mobile-auth` and
    /// `/continue` — see Key Decision 1 in the `cli-daemon-unification`
    /// Part 02 plan for why `via_tunnel`'s two former responsibilities
    /// (origin match, `Secure` cookie attribute) are now two explicit params.
    async fn redeem_common(
        &self,
        code_param: Option<String>,
        client_ip: Option<&str>,
        expected_origin: &str,
        secure_cookie: bool,
        saved: bool,
        hints: ClientHints<'_>,
    ) -> Result<RedeemSuccess, RedeemError> {
        let ip_to_check = client_ip.unwrap_or("unknown");
        if !check_mobile_auth_rate_limit(ip_to_check) {
            return Err(RedeemError::RateLimited);
        }

        let code = match code_param {
            Some(c) if !c.trim().is_empty() => c,
            _ => return Err(RedeemError::MissingCode),
        };

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);

        // Check-and-burn atomically (see `consume_if_valid`'s doc comment) --
        // this MUST happen before checking `auth_state` below, since burning
        // the code is what makes it single-use regardless of what happens
        // next; a concurrent redeemer must never see it as still valid just
        // because this call happens to fail for an unrelated reason.
        if self
            .code_store
            .consume_if_valid(&code, expected_origin, now)
            .is_none()
        {
            // Diagnose WHY (read-only, after the fact) so a 410 is explainable
            // from the log: unknown / already consumed / expired / wrong origin.
            let reason = match self.code_store.get_code(&code) {
                None => "unknown-or-swept".to_string(),
                Some(e) if e.origin != expected_origin => {
                    format!(
                        "origin-mismatch(minted={}, expected={})",
                        e.origin, expected_origin
                    )
                }
                Some(e) if e.consumed => "already-consumed".to_string(),
                Some(e) => format!("expired(age_ms={})", now - e.created_at),
            };
            tracing::warn!(
                "[mobile-auth] redeem REJECTED code {}… ip={} reason={}",
                code_prefix(&code),
                ip_to_check,
                reason
            );
            return Err(RedeemError::Invalid);
        }
        tracing::info!(
            "[mobile-auth] redeem OK code {}… ip={} origin={}",
            code_prefix(&code),
            ip_to_check,
            expected_origin
        );

        let auth_state = match &self.auth_state {
            Some(s) => s,
            None => return Err(RedeemError::AuthNotConfigured),
        };

        // Mint browser token
        let ttl_ms = if saved { SAVED_TTL_MS } else { BROWSER_TTL_MS };
        let exp = now + ttl_ms;
        let token_val = mint_token(TokenScope::Browser, auth_state, Some(exp));
        let dot = token_val.rfind('.').unwrap_or(0);
        let token_id = token_val[..dot].to_string();

        let explicit = explicit_client(&hints);
        let client_explicit = explicit.is_some();
        let client = explicit
            .unwrap_or_else(|| client_from_user_agent(hints.user_agent.unwrap_or_default()));
        let dev_name = default_name(&client);
        let expires_at = Some(exp);
        auth_state.record_browser_session(BrowserSession {
            token_id: token_id.clone(),
            scope: "browser".to_string(),
            issued_at: now,
            expires_at,
            epoch: auth_state.browser_epoch(),
            device_name: Some(dev_name.clone()),
            client: Some(client.clone()),
            label: None,
            client_explicit,
            allowed_ports: Default::default(),
            token_hash: saved.then(|| token_hash(&token_val)),
        });
        if saved {
            // A failed write is logged; the device still pairs, until a restart.
            let _ = auth_state.save().await;
        }
        let session = RemoteSession {
            token_id,
            scope: "browser".to_string(),
            connections: 0,
            issued_at: now,
            last_seen_at: now,
            expires_at,
            device_name: Some(dev_name),
            client: Some(client),
            label: None,
        };

        let secure_attr = if secure_cookie { " Secure;" } else { "" };
        let cookie_header = format!(
            "{}={}; HttpOnly;{} SameSite=Strict; Path=/; Max-Age={}",
            COOKIE_NAME,
            token_val,
            secure_attr,
            ttl_ms / 1000
        );

        Ok(RedeemSuccess {
            set_cookie: cookie_header,
            session,
        })
    }
}

struct RedeemSuccess {
    set_cookie: String,
    session: RemoteSession,
}

enum RedeemError {
    RateLimited,
    MissingCode,
    Invalid,
    AuthNotConfigured,
}

/// Response from `/continue` — a redirect on success (URL-scrubbing, per
/// R38), or an error page on failure. Distinct from `MobileAuthRedeemResponse`
/// (always HTML) since `/mobile-auth`'s success path has no "previous URL" to
/// scrub (a phone scanning a QR code has no address bar history to clean up).
#[derive(Debug, Clone)]
pub struct ContinueRedeemResponse {
    pub status: u16,
    pub redirect_to: Option<String>,
    pub error_html: Option<String>,
    pub set_cookie: Option<String>,
}

/// Whether a `/mobile-auth` pairing is a saved login: through the Cloudflare
/// tunnel, or over Tailscale (`tailscale serve` or the tailnet address). A
/// plain-HTTP LAN pairing is not.
fn is_saved_login(via_tunnel: bool, peer_ip: Option<&str>, host: Option<&str>) -> bool {
    if via_tunnel {
        return true;
    }
    let peer = peer_ip.and_then(|ip| ip.parse::<IpAddr>().ok());
    let tailnet_peer = match peer.map(|ip| ip.to_canonical()) {
        Some(IpAddr::V4(ip)) => ip.is_loopback() || is_tailscale_ipv4(ip),
        Some(IpAddr::V6(ip)) => ip.is_loopback(),
        None => false,
    };
    let Some(host) = host else {
        return false;
    };
    let name = host.split(':').next().unwrap_or(host).to_ascii_lowercase();
    tailnet_peer && (name.ends_with(".ts.net") || name.parse().is_ok_and(is_tailscale_ipv4))
}

/// Tailscale's address range, 100.64.0.0/10.
fn is_tailscale_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (64..=127).contains(&o[1])
}

fn pick_best_network_ip() -> Option<(String, ConnectionType)> {
    let addrs = get_system_ipv4_addrs().unwrap_or_default();
    let default_iface = default_route_interface();
    // Fallback: 127.0.0.1 for isolated tests
    Some(
        choose_network_ip(&addrs, default_iface.as_deref())
            .unwrap_or_else(|| ("127.0.0.1".to_string(), ConnectionType::Lan)),
    )
}

/// This machine's non-loopback IPv4 addresses. Blocking (runs a subprocess).
pub fn own_ipv4_addrs() -> Vec<std::net::Ipv4Addr> {
    get_system_ipv4_addrs()
        .unwrap_or_default()
        .into_iter()
        .map(|a| a.ip)
        .filter(|ip| !ip.is_loopback() && !ip.is_unspecified())
        .collect()
}

/// An IPv4 address and the interface it is on (`iface` is empty when the
/// source does not say, e.g. `hostname -I`).
#[derive(Clone, Debug, PartialEq)]
struct IfAddr {
    iface: String,
    ip: std::net::Ipv4Addr,
}

/// Pick the address a phone should use, in order:
/// 1. Tailscale (100.64.0.0/10),
/// 2. the interface that carries the default route (the Wi-Fi/Ethernet the
///    machine actually uses — not a VM bridge, Docker network or VPN tunnel),
/// 3. any private LAN address (RFC 1918),
/// 4. any other address.
///
/// Loopback, link-local (169.254/16) and unspecified addresses are never chosen.
fn choose_network_ip(
    addrs: &[IfAddr],
    default_iface: Option<&str>,
) -> Option<(String, ConnectionType)> {
    let usable = || {
        addrs
            .iter()
            .map(|a| a.ip)
            .filter(|ip| !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified())
    };
    if let Some(ts) = usable().find(|ip| is_tailscale_ipv4(*ip)) {
        return Some((ts.to_string(), ConnectionType::Tailscale));
    }
    let on_default_route = default_iface.and_then(|name| {
        addrs
            .iter()
            .filter(|a| a.iface == name)
            .map(|a| a.ip)
            .find(|ip| usable().any(|u| u == *ip))
    });
    on_default_route
        .or_else(|| usable().find(std::net::Ipv4Addr::is_private))
        .or_else(|| usable().next())
        .map(|ip| (ip.to_string(), ConnectionType::Lan))
}

/// IPv4 addresses assigned to this machine's interfaces.
///
/// Linux uses `hostname -I`. macOS (and other BSDs) have no `-I` flag, so the
/// command fails there and the LAN QR used to fall back to 127.0.0.1; read
/// `ifconfig` instead.
fn get_system_ipv4_addrs() -> std::io::Result<Vec<IfAddr>> {
    #[cfg(target_os = "linux")]
    {
        let output = std::process::Command::new("hostname").arg("-I").output()?;
        Ok(String::from_utf8_lossy(&output.stdout)
            .split_whitespace()
            .filter_map(|part| part.parse().ok())
            .map(|ip| IfAddr {
                iface: String::new(),
                ip,
            })
            .collect())
    }
    #[cfg(not(target_os = "linux"))]
    {
        // Absolute path: the daemon may be launched with a minimal PATH.
        let output = std::process::Command::new("/sbin/ifconfig").output()?;
        Ok(parse_ifconfig(&String::from_utf8_lossy(&output.stdout)))
    }
}

/// Name of the interface carrying the default route (`en0` on a Mac on Wi-Fi),
/// from `route -n get default`. `None` on Linux or when there is no route.
fn default_route_interface() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        None
    }
    #[cfg(not(target_os = "linux"))]
    {
        let output = std::process::Command::new("/sbin/route")
            .args(["-n", "get", "default"])
            .output()
            .ok()?;
        parse_route_interface(&String::from_utf8_lossy(&output.stdout))
    }
}

/// IPv4 addresses with their interface from `ifconfig` output: a header line
/// `en0: flags=...` starts an interface, `\tinet 192.168.1.20 netmask ...`
/// lines under it are its addresses.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn parse_ifconfig(text: &str) -> Vec<IfAddr> {
    let mut iface = String::new();
    let mut out = Vec::new();
    for line in text.lines() {
        if !line.starts_with(char::is_whitespace) {
            if let Some((name, _)) = line.split_once(':') {
                iface = name.to_string();
            }
        } else if let Some(rest) = line.trim_start().strip_prefix("inet ") {
            if let Some(ip) = rest.split_whitespace().next().and_then(|w| w.parse().ok()) {
                out.push(IfAddr {
                    iface: iface.clone(),
                    ip,
                });
            }
        }
    }
    out
}

/// `interface: en0` from `route -n get default` output.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn parse_route_interface(text: &str) -> Option<String> {
    text.lines()
        .find_map(|line| line.trim().strip_prefix("interface:"))
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
}

const EXPIRED_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>vibe-station</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:"JetBrains Mono","Fira Code","SF Mono",monospace;background:#0f0f0f;color:#e5e5e5;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100svh;padding:24px;gap:32px}
  .wordmark{font-size:13px;font-weight:500;color:#6b6b6b;letter-spacing:0.04em}
  .card{background:#191919;border:1px solid #262626;border-radius:6px;padding:28px 24px;max-width:340px;width:100%;display:flex;flex-direction:column;gap:12px}
  .icon{width:32px;height:32px;border-radius:50%;background:#1c1010;border:1px solid #4a2020;display:flex;align-items:center;justify-content:center;font-size:14px}
  h1{font-size:14px;font-weight:600;color:#e5e5e5}
  p{font-size:12px;color:#6b6b6b;line-height:1.6}
</style>
</head>
<body>
<div class="wordmark">vibe-station</div>
<div class="card">
  <div class="icon">⏱</div>
  <h1>QR code expired</h1>
  <p>This code has already been used or expired. Ask the desktop to regenerate a new QR code and try again.</p>
</div>
</body>
</html>"#;

const SUCCESS_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>vibe-station</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:"JetBrains Mono","Fira Code","SF Mono",monospace;background:#0f0f0f;color:#e5e5e5;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100svh;padding:24px;gap:32px}
  .wordmark{font-size:13px;font-weight:500;color:#6b6b6b;letter-spacing:0.04em}
  .card{background:#191919;border:1px solid #262626;border-radius:6px;padding:28px 24px;max-width:340px;width:100%;display:flex;flex-direction:column;gap:12px}
  .check{width:32px;height:32px;border-radius:50%;background:#14532d;border:1px solid #16a34a;display:flex;align-items:center;justify-content:center;font-size:16px;color:#16a34a}
  h1{font-size:14px;font-weight:600;color:#e5e5e5}
  p{font-size:12px;color:#6b6b6b;line-height:1.6}
  a.btn{display:inline-block;background:transparent;color:#e5e5e5;text-decoration:none;padding:6px 14px;border-radius:6px;border:1px solid #262626;font-size:12px;font-weight:500;font-family:inherit;align-self:flex-start;margin-top:4px}
  a.btn:active{background:#1e1e1e}
</style>
</head>
<body>
<div class="wordmark">vibe-station</div>
<div class="card">
  <div class="check">✓</div>
  <h1>Device connected</h1>
  <p>This device is now authenticated. You can open the dashboard or close this tab.</p>
  <a class="btn" href="/">Open dashboard</a>
</div>
</body>
</html>"#;

#[cfg(test)]
mod network_ip_tests {
    use super::*;
    use std::net::Ipv4Addr;

    fn ip(s: &str) -> Ipv4Addr {
        s.parse().unwrap()
    }

    fn addrs(list: &[(&str, &str)]) -> Vec<IfAddr> {
        list.iter()
            .map(|(iface, a)| IfAddr {
                iface: (*iface).to_string(),
                ip: ip(a),
            })
            .collect()
    }

    fn lan(a: &str) -> (String, ConnectionType) {
        (a.into(), ConnectionType::Lan)
    }

    #[test]
    fn only_tunnel_and_tailscale_pairings_are_saved() {
        let cases = [
            (true, "203.0.113.9", "abc.trycloudflare.com", true),
            (false, "127.0.0.1", "Box.tail1.TS.net", true),
            (false, "127.0.0.1", "box.tail1.ts.net:8443", true),
            (false, "100.101.1.2", "100.64.0.1:7421", true),
            (false, "::ffff:100.101.1.2", "box.tail1.ts.net", true),
            (false, "192.168.1.5", "192.168.1.2:7421", false),
            (false, "192.168.1.5", "box.tail1.ts.net", false),
            (false, "127.0.0.1", "localhost:7421", false),
            (false, "127.0.0.1", "192.168.1.2:5173", false),
            (false, "100.101.1.2", "192.168.1.2", false),
        ];
        for (via_tunnel, peer, host, saved) in cases {
            assert_eq!(
                is_saved_login(via_tunnel, Some(peer), Some(host)),
                saved,
                "{via_tunnel} {peer} {host}"
            );
        }
    }

    #[test]
    fn prefers_tailscale_over_lan() {
        let got = choose_network_ip(
            &addrs(&[("en0", "192.168.1.20"), ("utun3", "100.101.102.103")]),
            Some("en0"),
        );
        assert_eq!(
            got,
            Some(("100.101.102.103".into(), ConnectionType::Tailscale))
        );
    }

    #[test]
    fn prefers_default_route_interface_over_vm_bridge() {
        // A VM/Docker bridge listed before Wi-Fi must not win.
        let got = choose_network_ip(
            &addrs(&[("bridge100", "192.168.64.1"), ("en0", "192.168.100.96")]),
            Some("en0"),
        );
        assert_eq!(got, Some(lan("192.168.100.96")));
    }

    #[test]
    fn prefers_default_route_interface_over_vpn() {
        let got = choose_network_ip(
            &addrs(&[("utun5", "10.8.0.4"), ("en0", "192.168.100.96")]),
            Some("en0"),
        );
        assert_eq!(got, Some(lan("192.168.100.96")));
    }

    #[test]
    fn without_default_route_prefers_private_lan_over_other() {
        let got = choose_network_ip(
            &addrs(&[("en1", "203.0.113.5"), ("en0", "192.168.100.96")]),
            None,
        );
        assert_eq!(got, Some(lan("192.168.100.96")));
    }

    #[test]
    fn skips_loopback_and_link_local() {
        let got = choose_network_ip(
            &addrs(&[
                ("lo0", "127.0.0.1"),
                ("en5", "169.254.10.1"),
                ("en0", "10.0.0.7"),
            ]),
            None,
        );
        assert_eq!(got, Some(lan("10.0.0.7")));
    }

    #[test]
    fn none_when_only_unusable_addresses() {
        let got = choose_network_ip(
            &addrs(&[("lo0", "127.0.0.1"), ("en5", "169.254.1.1")]),
            Some("en0"),
        );
        assert_eq!(got, None);
    }

    const MACOS_IFCONFIG: &str = "\
lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
\tinet6 ::1 prefixlen 128
bridge100: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.64.1 netmask 0xffffff00 broadcast 192.168.64.255
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tether a1:b2:c3:d4:e5:f6
\tinet6 fe80::1c2b:3d4e:5f6a:7b8c%en0 prefixlen 64 secured scopeid 0xe
\tinet 192.168.100.96 netmask 0xffffff00 broadcast 192.168.100.255
";

    const MACOS_ROUTE_DEFAULT: &str = "\
   route to: default
destination: default
       mask: default
    gateway: 192.168.100.1
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>
";

    #[test]
    fn parses_interfaces_and_addresses_from_macos_ifconfig() {
        assert_eq!(
            parse_ifconfig(MACOS_IFCONFIG),
            addrs(&[
                ("lo0", "127.0.0.1"),
                ("bridge100", "192.168.64.1"),
                ("en0", "192.168.100.96"),
            ])
        );
    }

    #[test]
    fn parses_interface_from_route_get_default() {
        assert_eq!(
            parse_route_interface(MACOS_ROUTE_DEFAULT),
            Some("en0".into())
        );
        assert_eq!(
            parse_route_interface("route: writing to routing socket: not in table"),
            None
        );
    }

    #[test]
    fn macos_picks_the_wifi_address_not_loopback_or_vm_bridge() {
        // Regression: on macOS `hostname -I` fails, which left only the
        // 127.0.0.1 fallback, so the phone was sent to itself.
        let got = choose_network_ip(
            &parse_ifconfig(MACOS_IFCONFIG),
            parse_route_interface(MACOS_ROUTE_DEFAULT).as_deref(),
        );
        assert_eq!(got, Some(lan("192.168.100.96")));
    }
}
