//! Grok's session-scoped context occupancy extension.
use crate::plugin::{AcpContextProbe, ContextSnapshot};

pub const PROBE: AcpContextProbe = AcpContextProbe {
    method: "_x.ai/session/info",
    parse,
};

fn parse(value: &serde_json::Value) -> Option<ContextSnapshot> {
    // The ACP SDK removes the outer JSON-RPC result envelope.
    let context = value.get("result")?.get("context")?;
    let used = context.get("used")?.as_i64()?;
    let capacity = context.get("total")?.as_i64()?;
    (used >= 0 && capacity > 0).then_some(ContextSnapshot { used, capacity })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A captured `_x.ai/session/info` reply, ids and paths removed.
    #[test]
    fn parses_a_captured_session_info_reply() {
        let reply =
            serde_json::from_str(include_str!("../../tests/fixtures/grok/session-info.json"))
                .unwrap();
        assert_eq!(
            parse(&reply),
            Some(ContextSnapshot {
                used: 1325,
                capacity: 256000
            })
        );
    }

    #[test]
    fn accepts_only_valid_context_pairs_in_inner_result() {
        assert_eq!(
            parse(&json!({"result":{"context":{"used":0,"total":256000}}})),
            Some(ContextSnapshot {
                used: 0,
                capacity: 256000
            })
        );
        assert_eq!(
            parse(&json!({"result":{"context":{"used":300000,"total":256000}}}))
                .unwrap()
                .used,
            300000
        );
        for value in [
            json!({"context":{"used":1,"total":2}}),
            json!({"result":{"context":{"used":-1,"total":2}}}),
            json!({"result":{"context":{"used":1,"total":0}}}),
            json!({"result":{"context":{"used":1.5,"total":2}}}),
        ] {
            assert_eq!(parse(&value), None);
        }
    }
}
