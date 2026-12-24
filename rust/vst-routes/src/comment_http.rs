//! The single `CommentError` -> HTTP mapping.
//!
//! Every route that can surface a comment refusal (comment routes, terminal
//! deliveries, chat / schedule / start / reset) answers through
//! [`comment_error_parts`], so a status or code can never diverge between them.

use serde_json::{json, Map, Value};
use vst_types::CommentError;

/// `(status, code, message, extra)` of a comment refusal.
pub struct CommentHttp {
    pub status: u16,
    pub code: &'static str,
    /// Client-safe text. A store failure is logged here and masked.
    pub message: String,
    /// Machine-readable detail (`remaining`, `limit`, `unit`).
    pub extra: Map<String, Value>,
}

impl CommentHttp {
    /// `{ error: <code>, message, code, ...extra }`.
    pub fn body(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("error".into(), self.code.into());
        obj.insert("message".into(), self.message.clone().into());
        obj.insert("code".into(), self.code.into());
        obj.extend(self.extra.clone());
        Value::Object(obj)
    }
}

/// Map a comment error to its HTTP shape (logs and masks `Internal`).
pub fn comment_error_parts(e: &CommentError) -> CommentHttp {
    let mut message = e.to_string();
    let extra = match e {
        CommentError::Changed { remaining } => json!({ "remaining": remaining }),
        CommentError::TooLarge { limit, unit } => json!({ "limit": limit, "unit": unit }),
        CommentError::Internal(detail) => {
            tracing::warn!("[vst] comment store error: {detail}");
            message = "store error".into();
            Value::Null
        }
        _ => Value::Null,
    };
    CommentHttp {
        status: e.status(),
        code: e.code(),
        message,
        extra: extra.as_object().cloned().unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn internal_is_masked_and_detail_rides_the_body() {
        let p = comment_error_parts(&CommentError::Internal("db at /secret".into()));
        assert_eq!((p.status, p.message.as_str()), (500, "store error"));
        assert!(!p.body().to_string().contains("secret"));
        let b = comment_error_parts(&CommentError::Changed { remaining: 3 }).body();
        assert_eq!(b["error"], "comments_changed");
        assert_eq!(b["remaining"], 3);
    }
}
