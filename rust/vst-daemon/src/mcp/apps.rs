//! Connected apps and their approvals: list, Allow, Deny, level changes,
//! Remove and the 30-day expiry sweep. Every change runs under the OAuth
//! service's mutex (see [`super::oauth`]).

use std::sync::{Arc, Weak};
use std::time::Duration;

use async_trait::async_trait;
use vst_store::mcp::{McpClientRow, McpGrantRow};
use vst_store::{StoreError, StoreHandle};
use vst_types::rest::mcp::{McpAccess, McpApp, McpHostKind, McpPendingRequest};

use super::contracts::{Apps, McpError};
use super::oauth::{detached, redirect_host, Answer, OAuthService, Shared, UNUSED_EXPIRY_SECS};
use super::Notifier;

const SWEEP_EVERY: Duration = Duration::from_secs(3600);

fn internal(e: StoreError) -> McpError {
    tracing::warn!("mcp apps: store failed: {e}");
    McpError::Internal("Couldn't save that. Try again.".to_string())
}

/// The level preselected in the approval prompt. Never Full.
fn preselect(kind: McpHostKind, previous: Option<McpAccess>) -> McpAccess {
    match (kind, previous) {
        (McpHostKind::Unknown, _) => McpAccess::Read,
        (_, Some(McpAccess::Read)) => McpAccess::Read,
        _ => McpAccess::ControlAsk,
    }
}

/// The least trusted of an app's registered redirect addresses.
pub(super) fn app_host(client: &McpClientRow) -> (String, McpHostKind) {
    let rank = |kind| match kind {
        McpHostKind::Unknown => 2,
        McpHostKind::Local => 1,
        McpHostKind::Known => 0,
    };
    client
        .redirect_uris
        .iter()
        .map(|u| redirect_host(u))
        .max_by_key(|(_, kind)| rank(*kind))
        .unwrap_or((String::new(), McpHostKind::Unknown))
}

pub struct AppsService {
    oauth: Arc<OAuthService>,
    store: StoreHandle,
    notify: Notifier,
}

impl AppsService {
    /// Inside a tokio runtime this also starts the hourly expiry sweep.
    pub fn new(oauth: Arc<OAuthService>, store: StoreHandle, notify: Notifier) -> Self {
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::spawn(sweep_task(
                Arc::downgrade(&oauth.shared()),
                store.clone(),
                notify.clone(),
            ));
        }
        Self {
            oauth,
            store,
            notify,
        }
    }

    /// Drop apps unused for 30 days and expired tokens.
    pub async fn sweep(&self) -> Result<(), McpError> {
        sweep(&self.oauth.shared(), &self.store, &self.notify)
            .await
            .map_err(internal)
    }

    /// Run a change to the end even if the request is dropped.
    async fn change<F, Fut>(&self, work: F) -> Result<(), McpError>
    where
        F: FnOnce(Arc<Shared>, StoreHandle, Notifier) -> Fut,
        Fut: std::future::Future<Output = Result<(), McpError>> + Send + 'static,
    {
        detached(work(
            self.oauth.shared(),
            self.store.clone(),
            self.notify.clone(),
        ))
        .await
        .unwrap_or_else(|| Err(McpError::Internal("Something went wrong.".to_string())))
    }
}

async fn sweep_task(shared: Weak<Shared>, store: StoreHandle, notify: Notifier) {
    let mut tick = tokio::time::interval(SWEEP_EVERY);
    loop {
        tick.tick().await;
        let Some(shared) = shared.upgrade() else {
            return;
        };
        if let Err(e) = sweep(&shared, &store, &notify).await {
            tracing::warn!("mcp apps: sweep failed: {e}");
        }
    }
}

async fn sweep(shared: &Shared, store: &StoreHandle, notify: &Notifier) -> Result<(), StoreError> {
    let mut state = shared.state.lock().await;
    let now = shared.now();
    let mut removed = false;
    for grant in store.mcp_grants().await? {
        if now >= grant.last_used_at + UNUSED_EXPIRY_SECS {
            shared.revoke(&mut state, &grant.client_id).await?;
            removed = true;
        }
    }
    store.delete_expired_mcp_tokens(now).await?;
    state.prune(now);
    if removed {
        notify.changed();
    }
    Ok(())
}

async fn list(
    shared: &Shared,
    store: &StoreHandle,
) -> Result<(Vec<McpApp>, Vec<McpPendingRequest>), StoreError> {
    let mut state = shared.state.lock().await;
    let now = shared.now();
    state.prune(now);

    // `None` while MCP is off: no address is old then.
    let address = store.mcp_config().await?.public_url;
    let mut apps = Vec::new();
    for grant in store.mcp_grants().await? {
        if now >= grant.last_used_at + UNUSED_EXPIRY_SECS {
            shared.revoke(&mut state, &grant.client_id).await?;
            continue;
        }
        let Some(client) = store.mcp_client(&grant.client_id).await? else {
            continue;
        };
        let (redirect_host, host_kind) = app_host(&client);
        let has_old_address = matches!(
            (&grant.last_address, &address),
            (Some(used), Some(now)) if used != now
        );
        apps.push(McpApp {
            has_old_address,
            client_id: client.client_id,
            name: client.name,
            redirect_host,
            host_kind,
            access: grant.access,
            created_at: grant.created_at,
            last_used_at: grant.last_used_at,
            expires_at: grant.last_used_at + UNUSED_EXPIRY_SECS,
            waiting_agents: Vec::new(),
        });
    }

    let mut pending = Vec::new();
    for request in state.requests.values().filter(|r| r.answer.is_none()) {
        let previous = store
            .mcp_client(&request.client_id)
            .await?
            .and_then(|c| c.last_access);
        let (host, host_kind) = redirect_host(&request.redirect_uri);
        pending.push(McpPendingRequest {
            id: request.id.clone(),
            client_name: request.client_name.clone(),
            redirect_host: host,
            host_kind,
            code: request.code.clone(),
            preselect: preselect(host_kind, previous),
            created_at: request.created_at,
            expires_at: request.expires_at,
        });
    }
    pending.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
    Ok((apps, pending))
}

/// Allow (`Some(level)`) or Deny (`None`) a waiting request. First answer wins.
async fn answer(
    shared: &Shared,
    store: &StoreHandle,
    notify: &Notifier,
    request_id: &str,
    access: Option<McpAccess>,
) -> Result<(), McpError> {
    let mut guard = shared.state.lock().await;
    let state = &mut *guard;
    let now = shared.now();
    let before = state.requests.len();
    state.prune(now);
    if state.requests.len() != before {
        // The list the user is looking at is out of date.
        notify.changed();
    }
    let request = state
        .requests
        .values()
        .find(|r| r.id == request_id)
        .ok_or(McpError::NotFound)?;
    if request.answer.is_some() {
        return Err(McpError::Conflict(
            "This request was already answered.".to_string(),
        ));
    }
    let poll_id = request.poll_id.clone();
    let client_id = request.client_id.clone();
    let address = request.client_ip.clone();

    let answer = match access {
        Some(access) => {
            if store
                .mcp_client(&client_id)
                .await
                .map_err(internal)?
                .is_none()
            {
                return Err(McpError::NotFound);
            }
            // A new approval replaces the old one, tokens and all.
            state.forget_rotations(&client_id);
            store
                .delete_mcp_grant_and_tokens(&client_id)
                .await
                .map_err(internal)?;
            // The sign-in came through the address that is published now.
            let last_address = store.mcp_config().await.map_err(internal)?.public_url;
            store
                .upsert_mcp_grant(McpGrantRow {
                    last_address,
                    client_id: client_id.clone(),
                    access,
                    created_at: now,
                    last_used_at: now,
                })
                .await
                .map_err(internal)?;
            store
                .set_mcp_client_last_access(&client_id, access)
                .await
                .map_err(internal)?;
            state.forget_denials(&address);
            Answer::Approved
        }
        None => {
            state.record_denial(&address, now);
            Answer::Denied
        }
    };
    if let Some(request) = state.requests.get_mut(&poll_id) {
        request.answer_with(answer, now);
    }
    notify.changed();
    Ok(())
}

async fn set_access(
    shared: &Shared,
    store: &StoreHandle,
    notify: &Notifier,
    client_id: &str,
    access: McpAccess,
) -> Result<(), McpError> {
    let mut state = shared.state.lock().await;
    let grant = shared
        .live_grant(&mut state, client_id)
        .await
        .map_err(internal)?
        .ok_or(McpError::NotFound)?;
    store
        .upsert_mcp_grant(McpGrantRow { access, ..grant })
        .await
        .map_err(internal)?;
    store
        .set_mcp_client_last_access(client_id, access)
        .await
        .map_err(internal)?;
    notify.changed();
    Ok(())
}

async fn remove(shared: &Shared, store: &StoreHandle, client_id: &str) -> Result<(), McpError> {
    let mut state = shared.state.lock().await;
    if store
        .mcp_grant(client_id)
        .await
        .map_err(internal)?
        .is_none()
    {
        return Err(McpError::NotFound);
    }
    state
        .requests
        .retain(|_, r| r.client_id != client_id || r.answer != Some(Answer::Approved));
    shared.revoke(&mut state, client_id).await.map_err(internal)
}

#[async_trait]
impl Apps for AppsService {
    async fn list(&self) -> (Vec<McpApp>, Vec<McpPendingRequest>) {
        let shared = self.oauth.shared();
        let store = self.store.clone();
        match detached(async move { list(&shared, &store).await }).await {
            Some(Ok(lists)) => lists,
            Some(Err(e)) => {
                tracing::warn!("mcp apps: list failed: {e}");
                (Vec::new(), Vec::new())
            }
            None => (Vec::new(), Vec::new()),
        }
    }

    async fn approve(&self, request_id: &str, access: McpAccess) -> Result<(), McpError> {
        let id = request_id.to_string();
        self.change(move |shared, store, notify| async move {
            answer(&shared, &store, &notify, &id, Some(access)).await
        })
        .await
    }

    async fn deny(&self, request_id: &str) -> Result<(), McpError> {
        let id = request_id.to_string();
        self.change(move |shared, store, notify| async move {
            answer(&shared, &store, &notify, &id, None).await
        })
        .await
    }

    async fn set_access(&self, client_id: &str, access: McpAccess) -> Result<(), McpError> {
        let id = client_id.to_string();
        self.change(move |shared, store, notify| async move {
            set_access(&shared, &store, &notify, &id, access).await
        })
        .await
    }

    async fn remove(&self, client_id: &str) -> Result<(), McpError> {
        let id = client_id.to_string();
        self.change(move |shared, store, _| async move { remove(&shared, &store, &id).await })
            .await
    }

    async fn cancel_pending(&self) {
        let shared = self.oauth.shared();
        let mut state = shared.state.lock().await;
        if !state.requests.is_empty() {
            state.requests.clear();
            self.notify.changed();
        }
    }
}
