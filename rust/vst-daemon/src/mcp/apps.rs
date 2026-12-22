//! Connected apps: the one-time connect code, list, level changes, Remove and
//! the 30-day expiry sweep. Every change runs under the OAuth
//! service's mutex (see [`super::oauth`]).

use std::sync::{Arc, Weak};
use std::time::Duration;

use async_trait::async_trait;
use vst_store::mcp::{McpClientRow, McpGrantRow};
use vst_store::{StoreError, StoreHandle};
use vst_types::rest::mcp::{McpAccess, McpApp, McpConnectCode, McpHostKind};

use super::contracts::{Apps, McpError};
use super::oauth::{detached, redirect_host, OAuthService, Shared, UNUSED_EXPIRY_SECS};
use super::Notifier;

const SWEEP_EVERY: Duration = Duration::from_secs(3600);

fn internal(e: StoreError) -> McpError {
    tracing::warn!("mcp apps: store failed: {e}");
    McpError::Internal("Couldn't save that. Try again.".to_string())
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

async fn list(shared: &Shared, store: &StoreHandle) -> Result<Vec<McpApp>, StoreError> {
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

    Ok(apps)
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
    shared.revoke(&mut state, client_id).await.map_err(internal)
}

#[async_trait]
impl Apps for AppsService {
    async fn list(&self) -> Vec<McpApp> {
        let shared = self.oauth.shared();
        let store = self.store.clone();
        match detached(async move { list(&shared, &store).await }).await {
            Some(Ok(apps)) => apps,
            Some(Err(e)) => {
                tracing::warn!("mcp apps: list failed: {e}");
                Vec::new()
            }
            None => Vec::new(),
        }
    }

    async fn create_code(&self, access: McpAccess) -> Result<McpConnectCode, McpError> {
        let shared = self.oauth.shared();
        let mut state = shared.state.lock().await;
        // Checked under the lock: turning off clears the code under it too.
        if !self.store.mcp_config().await.map_err(internal)?.enabled {
            return Err(McpError::Conflict("MCP server is off.".to_string()));
        }
        state
            .new_code(access, shared.now())
            .map_err(|_| McpError::Internal("Couldn't create a code. Try again.".to_string()))
    }

    async fn cancel_code(&self) {
        self.oauth.shared().state.lock().await.cancel_code();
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

    async fn cancel_sign_ins(&self) {
        self.oauth.shared().state.lock().await.clear_sign_ins();
    }
}
