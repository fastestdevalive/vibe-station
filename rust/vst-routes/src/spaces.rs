//! Thin REST handlers for Spaces (`/spaces`), delegating business rules
//! and membership resolution to `vst-spaces`.

use axum::http::StatusCode;
use axum::Json;
use serde_json::{json, Value};
use vst_spaces::{SpaceError, SpaceService};
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::rest::sessions::PinResult;
use vst_types::rest::spaces::{
    AddSpaceMemberResponse, CreateSpaceBody, NewSpaceMember, PatchSpaceBody, PinSpaceBody,
    ReorderSpaceMembersBody, Space,
};

use crate::cleanup::{purge_after_delete, DeleteTarget};
use crate::ordered_lists::{pin_to_top, unpin_remove};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceRouteError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub current_rev: Option<i64>,
}

impl SpaceRouteError {
    pub fn into_http_pair(self) -> (StatusCode, Json<Value>) {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut body = json!({ "error": self.code, "message": self.message });
        if let Some(rev) = self.current_rev {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("currentRev".to_string(), json!(rev));
            }
        }
        (status, Json(body))
    }
}

impl From<SpaceError> for SpaceRouteError {
    fn from(err: SpaceError) -> Self {
        match err {
            SpaceError::NotFound(m) => Self {
                status: 404,
                code: "not_found".to_string(),
                message: m,
                current_rev: None,
            },
            SpaceError::UnsupportedKind(m) => Self {
                status: 400,
                code: "space_member_kind_unsupported".to_string(),
                message: m,
                current_rev: None,
            },
            SpaceError::MemberViaRule => Self {
                status: 409,
                code: "member_via_rule".to_string(),
                message: err.to_string(),
                current_rev: None,
            },
            SpaceError::Validation(m) => Self {
                status: 400,
                code: "validation_error".to_string(),
                message: m,
                current_rev: None,
            },
            SpaceError::LayoutVersion => Self {
                status: 400,
                code: "layout_version".to_string(),
                message: err.to_string(),
                current_rev: None,
            },
            SpaceError::Store(e) => Self {
                status: 500,
                code: "internal".to_string(),
                message: e.to_string(),
                current_rev: None,
            },
        }
    }
}

#[derive(Clone)]
pub struct SpaceRoutes {
    pub service: SpaceService,
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
}

impl SpaceRoutes {
    #[must_use]
    pub fn new(store: StoreHandle, broadcaster: Broadcaster) -> Self {
        let service = SpaceService::new(store.clone(), broadcaster.clone());
        Self {
            service,
            store,
            broadcaster,
        }
    }

    pub async fn list(&self) -> Result<Vec<Space>, SpaceRouteError> {
        Ok(self.service.list().await?)
    }

    pub async fn get(&self, id: &str) -> Result<Space, SpaceRouteError> {
        self.service
            .get(id)
            .await?
            .ok_or_else(|| SpaceRouteError::from(SpaceError::NotFound(id.to_string())))
    }

    pub async fn create(&self, body: CreateSpaceBody) -> Result<(Space, bool), SpaceRouteError> {
        Ok(self.service.create(body).await?)
    }

    pub async fn patch(&self, id: &str, body: PatchSpaceBody) -> Result<Space, SpaceRouteError> {
        Ok(self.service.patch(id, body).await?)
    }

    pub async fn delete(&self, id: &str) -> Result<(), SpaceRouteError> {
        self.service.delete(id).await?;
        purge_after_delete(
            &self.store,
            &self.broadcaster,
            DeleteTarget::Space { space_id: id },
        )
        .await;
        Ok(())
    }

    pub async fn pin(&self, id: &str, body: PinSpaceBody) -> Result<PinResult, SpaceRouteError> {
        let pinned_at = self.service.set_pinned(id, body.pinned).await?;
        let pin_key = format!("space:{id}");
        if body.pinned {
            pin_to_top(&self.store, &self.broadcaster, &pin_key).await;
        } else {
            unpin_remove(&self.store, &self.broadcaster, &pin_key).await;
        }
        Ok(PinResult {
            ok: true,
            pinned_at,
        })
    }

    pub async fn add_member(
        &self,
        space_id: &str,
        body: NewSpaceMember,
    ) -> Result<AddSpaceMemberResponse, SpaceRouteError> {
        Ok(self.service.add_member(space_id, body).await?)
    }

    pub async fn remove_member(
        &self,
        space_id: &str,
        member_id: &str,
    ) -> Result<(), SpaceRouteError> {
        Ok(self.service.remove_member(space_id, member_id).await?)
    }

    pub async fn reorder_members(
        &self,
        space_id: &str,
        body: ReorderSpaceMembersBody,
    ) -> Result<(), SpaceRouteError> {
        Ok(self.service.reorder_members(space_id, body.ids).await?)
    }
}
