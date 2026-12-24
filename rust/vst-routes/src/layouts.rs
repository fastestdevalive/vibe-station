//! Base layout REST handlers (`GET`/`PUT /bases/layout`).

use std::path::{Component, Path};

use vst_store::layouts::LayoutCasOutcome;
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::layouts::{BaseKind, BaseLayoutQuery, LayoutResponse, PutLayoutBody};

const MAX_CLIENT_ID_BYTES: usize = 64;

#[derive(Debug, thiserror::Error)]
pub enum LayoutRouteError {
    #[error("{0}")]
    NotFound(String),
    #[error("{message}")]
    RevConflict { message: String, current_rev: i64 },
    #[error("{0}")]
    LayoutVersion(String),
    #[error("{0}")]
    Validation(String),
    #[error("{0}")]
    Internal(String),
}

impl LayoutRouteError {
    pub fn error_code(&self) -> &'static str {
        match self {
            LayoutRouteError::NotFound(_) => "not_found",
            LayoutRouteError::RevConflict { .. } => "rev_conflict",
            LayoutRouteError::LayoutVersion(_) => "layout_version",
            LayoutRouteError::Validation(_) => "validation_error",
            LayoutRouteError::Internal(_) => "internal_error",
        }
    }
}

#[derive(Clone)]
pub struct LayoutRoutes {
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
}

impl LayoutRoutes {
    pub fn new(store: StoreHandle, broadcaster: Broadcaster) -> Self {
        Self { store, broadcaster }
    }

    /// `GET /bases/layout?baseKind=&baseId=&dir=`
    pub async fn get_base_layout(
        &self,
        query: BaseLayoutQuery,
    ) -> Result<LayoutResponse, LayoutRouteError> {
        self.ensure_base_exists(query.base_kind, &query.base_id)
            .await?;
        let dir = normalize_base_dir(query.base_kind, &query.dir)?;
        get_base_layout_row(&self.store, query.base_kind, &query.base_id, &dir).await
    }

    /// `PUT /bases/layout?baseKind=&baseId=&dir=`
    pub async fn put_base_layout(
        &self,
        query: BaseLayoutQuery,
        body: PutLayoutBody,
    ) -> Result<LayoutResponse, LayoutRouteError> {
        self.ensure_base_exists(query.base_kind, &query.base_id)
            .await?;
        let dir = normalize_base_dir(query.base_kind, &query.dir)?;
        let client_id = body.client_id.clone();
        let resp =
            put_base_layout_row(&self.store, query.base_kind, &query.base_id, &dir, body).await?;
        self.broadcaster.send(ServerEvent::BaseLayout {
            base_kind: query.base_kind,
            base_id: query.base_id,
            dir,
            rev: resp.rev,
            client_id,
        });
        Ok(resp)
    }

    async fn ensure_base_exists(
        &self,
        base_kind: BaseKind,
        base_id: &str,
    ) -> Result<(), LayoutRouteError> {
        match base_kind {
            BaseKind::Space => {
                let exists = self
                    .store
                    .get_space(base_id)
                    .await
                    .map_err(|e| LayoutRouteError::Internal(e.to_string()))?
                    .is_some();
                if !exists {
                    return Err(LayoutRouteError::NotFound(format!(
                        "Space '{base_id}' not found"
                    )));
                }
            }
            BaseKind::Project => {
                if self.store.get_project(base_id).await.is_none() {
                    return Err(LayoutRouteError::NotFound(format!(
                        "Project '{base_id}' not found"
                    )));
                }
            }
            BaseKind::Worktree => {
                let exists = self
                    .store
                    .get_all_projects()
                    .await
                    .into_iter()
                    .any(|p| p.worktrees.iter().any(|w| w.id == base_id));
                if !exists {
                    return Err(LayoutRouteError::NotFound(format!(
                        "Worktree '{base_id}' not found"
                    )));
                }
            }
            BaseKind::Vibe => {
                if self.store.get_vibe(base_id).await.is_none() {
                    return Err(LayoutRouteError::NotFound(format!(
                        "Vibe '{base_id}' not found"
                    )));
                }
            }
        }
        Ok(())
    }
}

/// Read a base's layout row; returns `{ rev: 0, json: null }` when absent.
pub async fn get_base_layout_row(
    store: &StoreHandle,
    base_kind: BaseKind,
    base_id: &str,
    dir: &str,
) -> Result<LayoutResponse, LayoutRouteError> {
    let row = store
        .get_layout(base_kind.as_str(), base_id, dir)
        .await
        .map_err(|e| LayoutRouteError::Internal(e.to_string()))?;
    match row {
        None => Ok(LayoutResponse {
            rev: 0,
            json: serde_json::Value::Null,
        }),
        Some(r) => {
            let json = serde_json::from_str(&r.json)
                .map_err(|e| LayoutRouteError::Internal(format!("Corrupt layout json: {e}")))?;
            Ok(LayoutResponse { rev: r.rev, json })
        }
    }
}

/// Validate `clientId`, `rev`, and `json.version`, then compare-and-set the
/// layout row in `layouts`.
pub async fn put_base_layout_row(
    store: &StoreHandle,
    base_kind: BaseKind,
    base_id: &str,
    dir: &str,
    body: PutLayoutBody,
) -> Result<LayoutResponse, LayoutRouteError> {
    validate_client_id(&body.client_id)?;
    if body.rev < 0 {
        return Err(LayoutRouteError::Validation("rev must be >= 0".to_string()));
    }
    validate_layout_version(&body.json)?;
    let json_str = serde_json::to_string(&body.json)
        .map_err(|e| LayoutRouteError::Validation(format!("Invalid layout json: {e}")))?;
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    match store
        .compare_and_set_layout(base_kind.as_str(), base_id, dir, body.rev, &json_str, &now)
        .await
        .map_err(|e| LayoutRouteError::Internal(e.to_string()))?
    {
        LayoutCasOutcome::Written(row) => Ok(LayoutResponse {
            rev: row.rev,
            json: body.json,
        }),
        LayoutCasOutcome::Conflict { current_rev } => Err(LayoutRouteError::RevConflict {
            message: format!(
                "Layout revision conflict: expected {}, current is {current_rev}",
                body.rev
            ),
            current_rev,
        }),
    }
}

fn validate_client_id(client_id: &str) -> Result<(), LayoutRouteError> {
    if client_id.trim().is_empty() || client_id.len() > MAX_CLIENT_ID_BYTES {
        return Err(LayoutRouteError::Validation(format!(
            "clientId must be 1..={MAX_CLIENT_ID_BYTES} bytes"
        )));
    }
    Ok(())
}

/// Layouts are opaque to the daemon except for `version`, which must be a
/// positive integer (`>= 1`).
fn validate_layout_version(json: &serde_json::Value) -> Result<(), LayoutRouteError> {
    let Some(obj) = json.as_object() else {
        return Err(LayoutRouteError::LayoutVersion(
            "Layout json must be an object with a positive integer 'version'".to_string(),
        ));
    };
    let Some(ver) = obj.get("version").and_then(|v| v.as_i64()) else {
        return Err(LayoutRouteError::LayoutVersion(
            "Layout json must include an integer 'version' >= 1".to_string(),
        ));
    };
    if ver < 1 {
        return Err(LayoutRouteError::LayoutVersion(
            "Layout 'version' must be >= 1".to_string(),
        ));
    }
    Ok(())
}

/// Lexically validate and normalize `dir` for a base layout.
fn normalize_base_dir(base_kind: BaseKind, raw_dir: &str) -> Result<String, LayoutRouteError> {
    if raw_dir.is_empty() {
        return Ok(String::new());
    }
    if matches!(base_kind, BaseKind::Vibe | BaseKind::Space) {
        return Err(LayoutRouteError::Validation(format!(
            "{} layouts do not support a non-empty dir",
            match base_kind {
                BaseKind::Vibe => "Vibe",
                BaseKind::Space => "Space",
                _ => unreachable!(),
            }
        )));
    }
    if Path::new(raw_dir).is_absolute() || raw_dir.starts_with('/') || raw_dir.starts_with('\\') {
        return Err(LayoutRouteError::Validation(
            "dir must be relative to the scope root".to_string(),
        ));
    }
    let mut parts = Vec::new();
    for comp in Path::new(raw_dir).components() {
        match comp {
            Component::Normal(s) => {
                let s = s.to_str().ok_or_else(|| {
                    LayoutRouteError::Validation("dir must be valid UTF-8".to_string())
                })?;
                if s.contains('\\') {
                    return Err(LayoutRouteError::Validation(
                        "dir cannot contain backslashes".to_string(),
                    ));
                }
                parts.push(s.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(LayoutRouteError::Validation(
                    "dir cannot escape the scope root".to_string(),
                ));
            }
        }
    }
    Ok(parts.join("/"))
}
