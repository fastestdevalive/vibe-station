//! MCP persistence contract.

use vst_store::mcp::{McpSessionRow, DEFAULT_MCP_PORT};
use vst_store::StoreHandle;
use vst_types::rest::mcp::McpAddressKind;

fn row(session_id: &str) -> McpSessionRow {
    McpSessionRow {
        session_id: session_id.to_string(),
        client_id: "client".to_string(),
        client_name: "Claude".to_string(),
        host_kind: None,
        created_at: 1,
    }
}

#[tokio::test]
async fn reopening_keeps_the_default_config_and_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("vibe-station.db");
    let first = StoreHandle::open(&db).unwrap();
    let config = first.mcp_config().await.unwrap();
    assert!(!config.enabled);
    assert_eq!(config.kind, McpAddressKind::Tailscale);
    assert_eq!(config.port, DEFAULT_MCP_PORT);
    assert!(!config.instance_id.is_empty());
    drop(first);

    let second = StoreHandle::open(&db).unwrap();
    assert_eq!(second.mcp_config().await.unwrap(), config);
}

#[tokio::test]
async fn deleting_a_session_or_worktree_removes_its_mcp_row() {
    let tmp = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(tmp.path().join("vibe-station.db")).unwrap();
    store.put_mcp_session(row("a")).await.unwrap();
    store.copy_mcp_session("a", "b").await.unwrap();
    assert_eq!(store.mcp_sessions_for("client").await.unwrap().len(), 2);

    store.clear_session_permissions("a").await.unwrap();
    assert!(store.mcp_session("a").await.unwrap().is_none());
    store
        .clear_worktree_permissions("wt", &["b".to_string()])
        .await
        .unwrap();
    assert!(store.mcp_session("b").await.unwrap().is_none());
}
