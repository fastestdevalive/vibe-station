//! The elements on screen, and `tapElement`: looked up by id here, then tapped
//! like any other tap. Names and ids are screen content: never log them.

use std::sync::Arc;

use vst_types::devices::{DeviceAction, DeviceUiResponse};

use super::DeviceService;
use crate::backend::Session;
use crate::error::{DeviceError, Result};
use crate::ui::number_repeats;

impl DeviceService {
    /// Reading claims nothing. `source_lines` adds files and lines where the
    /// platform can tell, which takes seconds longer.
    pub async fn ui(&self, id: &str, source_lines: bool) -> Result<DeviceUiResponse> {
        let (session, mut tree) = self.tree(id).await?;
        if source_lines {
            session.source_lines(&mut tree).await;
        }
        Ok(tree)
    }

    async fn tree(&self, id: &str) -> Result<(Arc<dyn Session>, DeviceUiResponse)> {
        let (session, _) = self.open(id).await?;
        let mut tree = session.ui().await?;
        number_repeats(&mut tree.elements);
        Ok((session, tree))
    }

    /// `tapElement` as a tap in the middle of that element; other actions as
    /// they are.
    pub(super) async fn resolve(&self, id: &str, action: DeviceAction) -> Result<DeviceAction> {
        let DeviceAction::TapElement { element } = action else {
            return Ok(action);
        };
        let found = self.tree(id).await?.1.elements;
        let rect = found
            .iter()
            .find(|e| e.id.as_deref() == Some(&element))
            .ok_or(DeviceError::NoSuchElement)?
            .rect;
        Ok(DeviceAction::Tap {
            x: rect.x + rect.w / 2.0,
            y: rect.y + rect.h / 2.0,
        })
    }
}
