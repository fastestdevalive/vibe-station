//! Wire-shape tests for `acp_connection` (split out for the file length limit).

use super::*;
use crate::acp_steer::SteeringRequest;

#[test]
fn launch_spec_debug_hides_env_values() {
    let spec = AcpLaunchSpec {
        command: "agent".into(),
        args: vec![],
        cwd: std::path::PathBuf::from("/tmp"),
        env: [("K".to_string(), "sk-secret".to_string())].into(),
        initialize_timeout_ms: None,
        prompt_timeout_ms: None,
        reap_detached_descendants: false,
        open_tool_idle_timeout_ms: None,
    };
    let shown = format!("{spec:?}");
    assert!(
        shown.contains("\"K\"") && !shown.contains("sk-secret"),
        "{shown}"
    );
}

/// No child of the daemon carries the tag (agent already gone): graceful
/// empty result, not a panic.
#[test]
fn snapshot_with_missing_root_pid_is_a_noop() {
    assert!(snapshot_descendants("no-such-root-tag-0000").is_empty());
    kill_descendants(&[]);
}

/// ACP is camelCase on the wire. A snake_case `session_id` makes the agent
/// reject `_session/steering`, which silently degrades steering to queueing.
#[test]
fn steering_request_serializes_camel_case_session_id() {
    let v = serde_json::to_value(SteeringRequest {
        session_id: "abc".into(),
        prompt: vec![],
        meta: serde_json::json!({ "steering": { "idleBehavior": "promptRequired" } }),
    })
    .unwrap();
    assert_eq!(v["sessionId"], "abc");
    assert!(v.get("session_id").is_none());
    assert_eq!(v["_meta"]["steering"]["idleBehavior"], "promptRequired");
}

// `client_capabilities(...)` is actually reached by `do_initialize` and
// observed on the wire by `initialize_sends_fs_and_terminal_client_capabilities_on_the_wire`
// in tests/acp_transport.rs, rather than re-asserted here against an
// isolated builder call (which would still pass if `do_initialize` never
// called `.client_capabilities(...)` at all).

// ---- extract_usage (typed `response.usage` + `_meta.usage` paths) ----

#[test]
fn extract_usage_typed_path_maps_all_fields() {
    use agent_client_protocol::schema::v1::{StopReason, Usage};
    let resp = PromptResponse::new(StopReason::EndTurn).usage(Usage::new(50, 30, 20));
    let u = extract_usage(&resp).expect("typed usage extracted");
    assert_eq!(
        (
            u.total_tokens,
            u.input_tokens,
            u.output_tokens,
            u.cache_read_tokens,
            u.cache_create_tokens
        ),
        (50, 30, 20, 0, 0)
    );
    assert_eq!(u.context_window, None);
    assert_eq!(u.cost_usd, None);
}

#[test]
fn extract_usage_typed_path_zero_total_sums_parts() {
    use agent_client_protocol::schema::v1::{StopReason, Usage};
    let resp = PromptResponse::new(StopReason::EndTurn).usage(Usage::new(0, 7, 5));
    let u = extract_usage(&resp).expect("typed usage extracted");
    assert_eq!(u.total_tokens, 12, "total 0 falls back to the parts sum");
}

#[test]
fn extract_usage_meta_path_camel_case() {
    let mut meta = serde_json::Map::new();
    meta.insert(
        "usage".to_string(),
        serde_json::json!({
            "inputTokens": 10,
            "outputTokens": 4,
            "cacheReadTokens": 6,
            "cacheCreateTokens": 2,
            "totalTokens": 22,
        }),
    );
    let resp =
        PromptResponse::new(agent_client_protocol::schema::v1::StopReason::EndTurn).meta(meta);
    let u = extract_usage(&resp).expect("_meta.usage extracted");
    assert_eq!(
        (
            u.total_tokens,
            u.input_tokens,
            u.output_tokens,
            u.cache_read_tokens,
            u.cache_create_tokens
        ),
        (22, 10, 4, 6, 2)
    );
}

#[test]
fn extract_usage_meta_path_snake_case_and_total_fallback() {
    let mut meta = serde_json::Map::new();
    meta.insert(
        "usage".to_string(),
        serde_json::json!({
            "input_tokens": 3,
            "output_tokens": 2,
            "cache_read_tokens": 1,
            "cache_create_tokens": 1,
            "total_tokens": 0,
        }),
    );
    let resp =
        PromptResponse::new(agent_client_protocol::schema::v1::StopReason::EndTurn).meta(meta);
    let u = extract_usage(&resp).expect("_meta.usage extracted");
    assert_eq!(u.total_tokens, 7, "snake_case keys + total-0 sum fallback");
    assert_eq!((u.input_tokens, u.output_tokens), (3, 2));
}

#[test]
fn extract_usage_none_when_neither_path_present() {
    let resp = PromptResponse::new(agent_client_protocol::schema::v1::StopReason::EndTurn);
    assert!(extract_usage(&resp).is_none());
}
