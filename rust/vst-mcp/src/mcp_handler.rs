//! `/mcp`: the token check, then a stateless JSON-only MCP server (rmcp) whose
//! tool calls are forwarded to the daemon. Nothing about a token is remembered:
//! each request is introspected and each tool call is re-checked by the daemon.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, request::Parts, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    JsonObject, ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    ToolAnnotations,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::{ErrorData, ServerHandler};
use schemars::generate::SchemaSettings;
use schemars::JsonSchema;
use serde_json::Value;
use vst_types::mcp_internal::{CallRequest, Secret};

use crate::config::{origin_allowed, read_body, single_header, App, MCP_BODY_LIMIT};
use crate::daemon_client::{DaemonClient, DaemonError};
use crate::oauth_http::{too_many, unavailable};
use crate::tools;

pub(crate) type McpEndpoint = StreamableHttpService<McpHandler, NeverSessionManager>;

/// No access token is longer than this.
const MAX_TOKEN_LEN: usize = 512;

/// Carried from the HTTP request to the tool call.
#[derive(Clone)]
struct CallContext {
    token: Secret,
    /// Set when the daemon says the token stopped being valid mid-request.
    revoked: Arc<AtomicBool>,
}

pub(crate) fn endpoint(daemon: DaemonClient) -> McpEndpoint {
    let config = StreamableHttpServerConfig::default()
        .with_json_response(true)
        .with_legacy_session_mode(false)
        .with_sse_keep_alive(None)
        .with_max_request_body_bytes(MCP_BODY_LIMIT)
        // The public host name is not known in advance; every request is
        // token-checked and `Origin` is checked in `handle`.
        .disable_allowed_hosts();
    StreamableHttpService::new(
        move || {
            Ok(McpHandler {
                daemon: daemon.clone(),
            })
        },
        Arc::new(NeverSessionManager::default()),
        config,
    )
}

/// Order: `Origin`, token, method, body.
pub(crate) async fn handle(app: &App, peer: Option<SocketAddr>, request: Request) -> Response {
    if !origin_allowed(app, request.headers()).await {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(token) = bearer(request.headers()) else {
        return auth_failed(app, peer, request.headers()).await;
    };
    match app.daemon.introspect(token.clone()).await {
        Ok(answer) if answer.active => {}
        // Only a failed check is counted: a valid token is never rate limited.
        Ok(_) => return auth_failed(app, peer, request.headers()).await,
        Err(_) => return unavailable(),
    }
    if request.method() != Method::POST {
        return (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response();
    }
    let headers = request.headers().clone();
    let (mut parts, body) = request.into_parts();
    let body = match read_body(body, MCP_BODY_LIMIT).await {
        Ok(body) => body,
        Err(status) => return status.into_response(),
    };
    let revoked = Arc::new(AtomicBool::new(false));
    parts.extensions.insert(CallContext {
        token,
        revoked: revoked.clone(),
    });
    let response = app
        .mcp
        .handle(Request::from_parts(parts, Body::from(body)))
        .await;
    if revoked.load(Ordering::SeqCst) {
        return auth_failed(app, peer, &headers).await;
    }
    response.map(Body::new)
}

fn bearer(headers: &HeaderMap) -> Option<Secret> {
    let (scheme, token) = single_header(headers, header::AUTHORIZATION)?.split_once(' ')?;
    let token = token.trim();
    let usable = scheme.eq_ignore_ascii_case("bearer")
        && !token.is_empty()
        && token.len() <= MAX_TOKEN_LEN
        && token.bytes().all(|b| b.is_ascii_graphic());
    usable.then(|| Secret::new(token.to_string()))
}

/// 401 with the metadata address, or 429 once the address or the total has
/// failed too often.
async fn auth_failed(app: &App, peer: Option<SocketAddr>, headers: &HeaderMap) -> Response {
    if let Err(retry_after) = app.limits.failed_auth.check(&app.client_ip(headers, peer)) {
        return too_many(retry_after);
    }
    let Some(origin) = app.public_origin().await else {
        return unavailable();
    };
    let challenge =
        format!("Bearer resource_metadata=\"{origin}/.well-known/oauth-protected-resource/mcp\"");
    match HeaderValue::from_str(&challenge) {
        Ok(challenge) => (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, challenge)],
        )
            .into_response(),
        Err(_) => unavailable(),
    }
}

#[derive(Clone)]
pub(crate) struct McpHandler {
    daemon: DaemonClient,
}

impl ServerHandler for McpHandler {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(
                "vibe-station",
                env!("CARGO_PKG_VERSION"),
            ))
            .with_instructions(
                "Drive the coding agents on the user's computer. Start with list_projects or \
                 list_agents. After send_message, call read_replies with the returned cursor.",
            )
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(tool_list()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let call = context
            .extensions
            .get::<Parts>()
            .and_then(|parts| parts.extensions.get::<CallContext>())
            .ok_or_else(|| ErrorData::internal_error("Missing request context.", None))?;
        if !tools::TOOL_NAMES.contains(&request.name.as_ref()) {
            return Err(ErrorData::invalid_params("Unknown tool.", None));
        }
        let body = CallRequest {
            access_token: call.token.clone(),
            tool: request.name.into_owned(),
            arguments: Value::Object(request.arguments.unwrap_or_default()),
        };
        let result = match self.daemon.call(&body).await {
            Ok(answer) if answer.ok => success(answer.result.unwrap_or(Value::Null).to_string()),
            Ok(answer) => failure(
                answer
                    .message
                    .unwrap_or_else(|| "The request was refused.".to_string()),
            ),
            Err(DaemonError::Inactive) => {
                call.revoked.store(true, Ordering::SeqCst);
                failure("Access was removed or has expired.".to_string())
            }
            // Not an HTTP error: an app would retry it, and the call may have run.
            Err(_) => failure(
                "vibe-station didn't answer. Check with list_agents before trying again."
                    .to_string(),
            ),
        };
        Ok(result.into())
    }
}

fn success(text: String) -> CallToolResult {
    CallToolResult::success(vec![ContentBlock::text(text)])
}

fn failure(text: String) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(text)])
}

fn schema<T: JsonSchema>() -> Arc<JsonObject> {
    let mut settings = SchemaSettings::draft2020_12();
    // Not every client follows `$ref`.
    settings.inline_subschemas = true;
    let root = settings.into_generator().into_root_schema_for::<T>();
    let mut object = match serde_json::to_value(root) {
        Ok(Value::Object(object)) => object,
        _ => JsonObject::new(),
    };
    // The wrapper's type name and doc comment say nothing to the model.
    object.remove("title");
    object.remove("description");
    object.remove("$schema");
    object.insert("type".to_string(), Value::from("object"));
    Arc::new(object)
}

/// The same list for every access level; the daemon refuses what a level does
/// not allow.
fn tool_list() -> Vec<Tool> {
    let read = || ToolAnnotations::default().read_only(true);
    let add = || {
        ToolAnnotations::default()
            .read_only(false)
            .destructive(false)
    };
    let change = || {
        ToolAnnotations::default()
            .read_only(false)
            .destructive(true)
    };
    let tool = |name: &'static str,
                description: &'static str,
                input: Arc<JsonObject>,
                annotations: ToolAnnotations| {
        Tool::new(name, description, input).with_annotations(annotations)
    };
    vec![
        tool(
            tools::LIST_PROJECTS,
            "List the projects on the user's computer.",
            schema::<tools::ListProjectsArgs>(),
            read(),
        ),
        tool(
            tools::LIST_VIBES,
            "List Vibes: named places for chats that aren't tied to a code project.",
            schema::<tools::ListVibesArgs>(),
            read(),
        ),
        tool(
            tools::LIST_WORKTREES,
            "List git worktrees, optionally for one project.",
            schema::<tools::ListWorktreesArgs>(),
            read(),
        ),
        tool(
            tools::LIST_AGENTS,
            "List coding agents with their state, and whether you can message each one.",
            schema::<tools::ListAgentsArgs>(),
            read(),
        ),
        tool(
            tools::LIST_MODES,
            "List the modes (harness and model) a new agent can use.",
            schema::<tools::ListModesArgs>(),
            read(),
        ),
        tool(
            tools::CREATE_WORKTREE,
            "Create a git worktree with a new agent and send it the first prompt. An identical \
             call within 2 minutes returns the same agent; change the branch to make another.",
            schema::<tools::CreateWorktreeArgs>(),
            add(),
        ),
        tool(
            tools::START_AGENT,
            "Start a new agent in a project folder, an existing worktree or a Vibe. Give exactly \
             one of projectId, worktreeId and vibeId. An identical call within 2 minutes returns the \
             same agent; change the name to start another.",
            schema::<tools::StartAgentArgs>(),
            add(),
        ),
        tool(
            tools::SEND_MESSAGE,
            "Send a message to an agent. Returns a cursor for read_replies.",
            schema::<tools::SendMessageArgs>(),
            change(),
        ),
        tool(
            tools::READ_REPLIES,
            "Read an agent's replies, waiting up to 50 seconds for new ones.",
            schema::<tools::ReadRepliesArgs>(),
            read(),
        ),
        tool(
            tools::STOP_AGENT,
            "Stop what an agent is doing.",
            schema::<tools::StopAgentArgs>(),
            change(),
        ),
        tool(
            tools::RESUME_AGENT,
            "Resume a stopped agent.",
            schema::<tools::ResumeAgentArgs>(),
            add(),
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_list_matches_the_names_and_needs_no_refs() {
        let list = tool_list();
        let names: Vec<&str> = list.iter().map(|t| t.name.as_ref()).collect();
        assert_eq!(names, tools::TOOL_NAMES);
        let json = serde_json::to_string(&list).unwrap();
        assert!(!json.contains("$ref"));
    }
}
