//! Browser target, asset grant, screenshot and command REST types
//! (`/api/browser/*`). Shared by the daemon routes, `vst-browser` and the web
//! UI/mobile clients.

use serde::{Deserialize, Serialize};

use crate::artifacts::ScopeKind;
use crate::comment_anchor::PathKind;

/// What a browser target serves: a rendered HTML report or a proxied localhost
/// dev app.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrowserTargetKind {
    Report,
    Dev,
}

impl BrowserTargetKind {
    pub fn as_str(self) -> &'static str {
        match self {
            BrowserTargetKind::Report => "report",
            BrowserTargetKind::Dev => "dev",
        }
    }
}

/// One live target in `BrowserRegistry` (`POST/GET /api/browser/targets`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTargetInfo {
    pub target_id: String,
    pub kind: BrowserTargetKind,
    pub scope_kind: ScopeKind,
    pub scope_id: String,
    pub port: u16,
    pub token: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap_url: Option<String>,
    pub path_prefix: String,
    pub blocked_assets: u64,
    /// Distinct files outside the report's folder the page tried to load.
    #[serde(default)]
    pub blocked_outside: u64,
    /// Changes when a file the report used changes. Only on a single-target read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_stamp: Option<String>,
    /// Set by `open: true` when no window showing the scope took the open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued: Option<bool>,
    /// Set by `open: true` for a dev URL nothing is listening on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    /// Resolved asset paths the listener actually blocked (bounded, unique).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocked_asset_paths: Vec<String>,
    pub allow_project: bool,
}

/// `POST /api/browser/targets` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBrowserTargetRequest {
    pub kind: BrowserTargetKind,
    pub scope_kind: ScopeKind,
    pub scope_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_kind: Option<PathKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_host: Option<String>,
    /// When `true`, a UI showing the scope opens the dev URL or report (see
    /// [`BrowserOpen`]). A report then gets no listener of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open: Option<bool>,
}

/// The response to `open: true`: a report's whole body, and the fields a
/// [`BrowserTargetInfo`] shares with it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserOpenAck {
    pub kind: BrowserTargetKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

/// One agent `open`: the `browser:open` event and the items of
/// `POST /api/browser/opens/take`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserOpen {
    pub open_id: String,
    pub scope_kind: ScopeKind,
    pub scope_id: String,
    pub kind: BrowserTargetKind,
    /// The dev URL (`kind: dev`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// The report file: scope-relative, or absolute for an artifact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// The dev target (`kind: dev`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    /// The agent session that ran `vst browser open` (`x-vst-session`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_by: Option<String>,
}

/// `POST /api/browser/opens/take` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeBrowserOpensRequest {
    pub scope_kind: ScopeKind,
    pub scope_id: String,
}

/// `POST /api/browser/opens/take` response: the scope's pending opens, which
/// are removed by this call.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TakeBrowserOpensResponse {
    pub opens: Vec<BrowserOpen>,
}

/// `GET /api/browser/targets` response.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTargetsResponse {
    pub targets: Vec<BrowserTargetInfo>,
}

/// `GET /api/browser/local-addresses` response: this machine's network
/// addresses, which a page URL may use in place of `localhost`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserLocalAddressesResponse {
    pub addresses: Vec<String>,
}

/// `POST /api/browser/targets/:id/allow-project` response.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AllowProjectResponse {
    pub allowed: bool,
}

/// `POST /api/browser/targets/:id/add-assets` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddTargetAssetsRequest {
    pub paths: Vec<String>,
}

/// `POST /api/browser/targets/:id/add-assets` response.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddTargetAssetsResponse {
    pub added: u64,
    pub skipped_denied: u64,
}

/// `POST /api/browser/screenshots` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveScreenshotRequest {
    pub scope_kind: ScopeKind,
    pub scope_id: String,
    /// PNG bytes, base64 encoded (decoded cap: 5 MiB).
    pub png_base64: String,
}

/// `POST /api/browser/screenshots` response.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveScreenshotResponse {
    pub path: String,
}

/// A browser console entry returned by the `console` command.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserConsoleLog {
    pub seq: u64,
    pub level: String,
    pub text: String,
}

/// One agent command driven through the injected bridge.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum BrowserCommandKind {
    Reload,
    Back,
    Forward,
    Url,
    Snapshot {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
    },
    Screenshot {
        #[serde(rename = "refId", default, skip_serializing_if = "Option::is_none")]
        ref_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        full: Option<bool>,
    },
    Console {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        level: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        since: Option<u64>,
    },
    Click {
        #[serde(rename = "refId")]
        ref_id: String,
    },
    Fill {
        #[serde(rename = "refId")]
        ref_id: String,
        text: String,
    },
    Press {
        key: String,
    },
    Scroll {
        #[serde(rename = "refId", default, skip_serializing_if = "Option::is_none")]
        ref_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dy: Option<f64>,
    },
    Wait {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(rename = "timeoutMs", default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
    },
    Eval {
        js: String,
    },
}

impl BrowserCommandKind {
    /// Bridge command name (`reload`, `click`, ...).
    pub fn command_name(&self) -> &'static str {
        match self {
            Self::Reload => "reload",
            Self::Back => "back",
            Self::Forward => "forward",
            Self::Url => "url",
            Self::Snapshot { .. } => "snapshot",
            Self::Screenshot { .. } => "screenshot",
            Self::Console { .. } => "console",
            Self::Click { .. } => "click",
            Self::Fill { .. } => "fill",
            Self::Press { .. } => "press",
            Self::Scroll { .. } => "scroll",
            Self::Wait { .. } => "wait",
            Self::Eval { .. } => "eval",
        }
    }

    /// JSON arguments object sent alongside [`Self::command_name`] to the
    /// injected bridge (`vst:cmd { requestId, command, args }`). Optional
    /// fields are omitted when absent (never serialized as `null`).
    pub fn command_args(&self) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        let mut put = |k: &str, v: serde_json::Value| {
            if !v.is_null() {
                map.insert(k.to_string(), v);
            }
        };
        match self {
            Self::Reload | Self::Back | Self::Forward | Self::Url => {}
            Self::Snapshot { selector } => put("selector", serde_json::json!(selector)),
            Self::Screenshot { ref_id, full } => {
                put("refId", serde_json::json!(ref_id));
                put("full", serde_json::json!(full));
            }
            Self::Console { level, since } => {
                put("level", serde_json::json!(level));
                put("since", serde_json::json!(since));
            }
            Self::Click { ref_id } => put("refId", serde_json::json!(ref_id)),
            Self::Fill { ref_id, text } => {
                put("refId", serde_json::json!(ref_id));
                put("text", serde_json::json!(text));
            }
            Self::Press { key } => put("key", serde_json::json!(key)),
            Self::Scroll { ref_id, dy } => {
                put("refId", serde_json::json!(ref_id));
                put("dy", serde_json::json!(dy));
            }
            Self::Wait {
                text,
                selector,
                url,
                timeout_ms,
            } => {
                put("text", serde_json::json!(text));
                put("selector", serde_json::json!(selector));
                put("url", serde_json::json!(url));
                put("timeoutMs", serde_json::json!(timeout_ms));
            }
            Self::Eval { js } => put("js", serde_json::json!(js)),
        }
        serde_json::Value::Object(map)
    }

    /// Optional timeout requested by the command itself (`wait --timeout`).
    pub fn requested_timeout_ms(&self) -> Option<u64> {
        match self {
            Self::Wait { timeout_ms, .. } => *timeout_ms,
            _ => None,
        }
    }
}

/// `POST /api/browser/command` body (CLI -> daemon -> WS -> active pane).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCommandRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_kind: Option<ScopeKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub command: BrowserCommandKind,
}

/// Result data carried by a command response.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCommandResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logs: Option<Vec<BrowserConsoleLog>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

/// `POST /api/browser/command` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCommandResponse {
    pub request_id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<BrowserCommandResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// `POST /api/browser/command-result` body (UI -> daemon).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCommandResultRequest {
    pub request_id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<BrowserCommandResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// `POST /api/browser/command-result` response.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserCommandResultAck {
    pub ok: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_shapes_serialize_camel_case() {
        let info = BrowserTargetInfo {
            target_id: "t1".into(),
            kind: BrowserTargetKind::Report,
            scope_kind: ScopeKind::Worktree,
            scope_id: "w1".into(),
            port: 7422,
            token: "tok".into(),
            url: "http://127.0.0.1:7422/tok/report.html".into(),
            bootstrap_url: None,
            path_prefix: "/tok".into(),
            blocked_assets: 0,
            blocked_outside: 0,
            content_stamp: None,
            queued: None,
            warning: None,
            blocked_asset_paths: Vec::new(),
            allow_project: false,
        };
        let v = serde_json::to_value(&info).unwrap();
        assert_eq!(v["targetId"], "t1");
        assert_eq!(v["scopeKind"], "worktree");
        assert_eq!(v["pathPrefix"], "/tok");
        assert!(v.get("bootstrapUrl").is_none());
        assert!(v.get("blockedAssetPaths").is_none());

        let mut with_blocked = info.clone();
        with_blocked.blocked_asset_paths = vec!["data.json".into()];
        let v = serde_json::to_value(&with_blocked).unwrap();
        assert_eq!(v["blockedAssetPaths"], serde_json::json!(["data.json"]));

        let req: CreateBrowserTargetRequest = serde_json::from_value(serde_json::json!({
            "kind": "report",
            "scopeKind": "project",
            "scopeId": "p1",
            "path": "report.html",
            "pathKind": "repo",
            "clientHost": "localhost"
        }))
        .unwrap();
        assert_eq!(req.path_kind, Some(PathKind::Repo));

        let cmd: BrowserCommandKind = serde_json::from_value(serde_json::json!({
            "type": "click", "refId": "e12"
        }))
        .unwrap();
        assert_eq!(
            cmd,
            BrowserCommandKind::Click {
                ref_id: "e12".into()
            }
        );
        let v = serde_json::to_value(BrowserCommandKind::Screenshot {
            ref_id: Some("e3".into()),
            full: Some(true),
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"type":"screenshot","refId":"e3","full":true})
        );
    }

    #[test]
    fn open_flag_round_trips() {
        let req: CreateBrowserTargetRequest = serde_json::from_value(serde_json::json!({
            "kind": "dev",
            "scopeKind": "worktree",
            "scopeId": "w1",
            "url": "http://localhost:3000",
            "open": true
        }))
        .unwrap();
        assert_eq!(req.open, Some(true));
        let without: CreateBrowserTargetRequest = serde_json::from_value(serde_json::json!({
            "kind": "dev",
            "scopeKind": "worktree",
            "scopeId": "w1",
            "url": "http://localhost:3000"
        }))
        .unwrap();
        assert_eq!(without.open, None);
    }
}

/// `GET /api/browser/ports`. A missing route means an older daemon.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserPorts {
    pub version: u32,
    pub allowed: Vec<u16>,
    pub max_tunnels: u32,
}

/// `PUT` / `DELETE /api/browser/ports/:port`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserAllowedPorts {
    pub allowed: Vec<u16>,
}

/// One listening port of `GET /api/browser/ports/running`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRunningPort {
    pub port: u16,
    /// The page title of `GET /`; only for a port with a session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Short program name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_id: Option<String>,
}

/// `GET /api/browser/ports/running`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserRunningPorts {
    pub ports: Vec<BrowserRunningPort>,
}
