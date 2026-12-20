//! Permission glue for [`AcpConnection`](super::AcpConnection): maps ACP
//! permission types to the broker's, answers `session/request_permission`,
//! seeds/tracks the current mode and resets Ask-mode drift. Pure move out of
//! `acp_connection.rs` (kept under the repo LOC limit); behaviour unchanged.

use super::*;

/// Handles an agent→client `session/request_permission`: auto-answers when no
/// broker is attached, otherwise registers with the broker and answers from a
/// spawned task so the dispatch loop stays free.
pub(super) fn handle_permission_request(
    shared: &Arc<Shared>,
    request: RequestPermissionRequest,
    responder: Responder<RequestPermissionResponse>,
    cx: ConnectionTo<Agent>,
) -> Result<(), agent_client_protocol::Error> {
    let options = map_broker_options(&request.options);
    let req_kind = request
        .tool_call
        .fields
        .kind
        .as_ref()
        .map(map_acp_tool_kind);
    let Some(broker) = shared.broker.clone() else {
        let outcome = decide_auto_answer(req_kind, &options);
        respond_permission(responder, outcome);
        return Ok(());
    };
    let title = request
        .tool_call
        .fields
        .title
        .clone()
        .unwrap_or_else(|| "Permission request".to_string());
    let preview = extract_permission_preview(&request.tool_call.fields, req_kind);
    let broker_req = BrokerRequest {
        tool_call_id: request.tool_call.tool_call_id.to_string(),
        kind: req_kind,
        title,
        preview,
        options,
    };
    // Return at once so the dispatch loop stays free for other updates
    // and requests; wait for the human answer or $/cancel_request in
    // a spawned task.
    cx.spawn(async move {
        match broker.register(broker_req).await {
            HandleResult::Immediate(outcome) => {
                respond_permission(responder, outcome);
            }
            HandleResult::Pending { request_id, rx } => {
                let cancellation = responder.cancellation();
                tokio::select! {
                    res = rx => {
                        let outcome = res.unwrap_or(BrokerOutcome::Cancelled);
                        respond_permission(responder, outcome);
                    }
                    _ = cancellation.cancelled() => {
                        broker.withdraw(&request_id);
                        let _ = responder.respond_with_error(
                            agent_client_protocol::Error::request_cancelled(),
                        );
                    }
                }
            }
        }
        Ok(())
    })
}

pub(super) fn map_acp_tool_kind(kind: &ToolKind) -> vst_types::ToolKind {
    match kind {
        ToolKind::Read => vst_types::ToolKind::Read,
        ToolKind::Edit => vst_types::ToolKind::Edit,
        ToolKind::Delete => vst_types::ToolKind::Delete,
        ToolKind::Move => vst_types::ToolKind::Move,
        ToolKind::Search => vst_types::ToolKind::Search,
        ToolKind::Execute => vst_types::ToolKind::Execute,
        ToolKind::Think => vst_types::ToolKind::Think,
        ToolKind::Fetch => vst_types::ToolKind::Fetch,
        ToolKind::SwitchMode => vst_types::ToolKind::SwitchMode,
        _ => vst_types::ToolKind::Other,
    }
}

pub(super) fn map_broker_options(
    options: &[agent_client_protocol::schema::v1::PermissionOption],
) -> Vec<BrokerOption> {
    options
        .iter()
        .filter_map(|o| {
            let kind = match o.kind {
                PermissionOptionKind::AllowOnce => BrokerOptionKind::AllowOnce,
                PermissionOptionKind::AllowAlways => BrokerOptionKind::AllowAlways,
                PermissionOptionKind::RejectOnce => BrokerOptionKind::RejectOnce,
                PermissionOptionKind::RejectAlways => BrokerOptionKind::RejectAlways,
                _ => return None,
            };
            Some(BrokerOption {
                option_id: o.option_id.to_string(),
                kind,
            })
        })
        .collect()
}

pub(super) fn extract_permission_preview(
    fields: &agent_client_protocol::schema::v1::ToolCallUpdateFields,
    kind: Option<vst_types::ToolKind>,
) -> Option<vst_types::PermissionPreview> {
    use vst_types::{PermissionPreview, ToolKind as K};
    if kind == Some(K::Execute) {
        if let Some(cmd) = fields
            .raw_input
            .as_ref()
            .and_then(|v| v.get("command").or_else(|| v.get("cmd")))
            .and_then(|v| v.as_str())
        {
            return Some(PermissionPreview::Command {
                command: cmd.to_string(),
            });
        }
    }
    if let Some(content) = &fields.content {
        for item in content {
            if let ToolCallContent::Diff(diff) = item {
                return Some(PermissionPreview::Diff {
                    path: diff.path.to_string_lossy().to_string(),
                    diff: (!diff.new_text.is_empty()).then(|| diff.new_text.clone()),
                });
            }
        }
    }
    if kind == Some(K::Fetch) {
        if let Some(url) = fields
            .raw_input
            .as_ref()
            .and_then(|v| v.get("url"))
            .and_then(|v| v.as_str())
        {
            return Some(PermissionPreview::Url {
                url: url.to_string(),
            });
        }
    }
    let path = fields
        .locations
        .as_ref()
        .and_then(|locs| locs.first())
        .map(|l| l.path.to_string_lossy().to_string())
        .or_else(|| {
            fields
                .raw_input
                .as_ref()
                .and_then(|v| v.get("file_path").or_else(|| v.get("path")))
                .and_then(|v| v.as_str())
                .map(str::to_string)
        });
    path.map(|path| PermissionPreview::Path { path })
}

pub(super) fn respond_permission(
    responder: Responder<RequestPermissionResponse>,
    outcome: BrokerOutcome,
) {
    let resp = match outcome {
        BrokerOutcome::Selected { option_id } => RequestPermissionResponse::new(
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option_id)),
        ),
        BrokerOutcome::Cancelled => {
            RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
        }
    };
    let _ = responder.respond(resp);
}

pub(super) fn seed_current_mode(
    shared: &Shared,
    modes_current: Option<String>,
    config_options: Option<&[SessionConfigOption]>,
) {
    let mut mode = modes_current;
    if mode.is_none() {
        if let Some(opts) = config_options {
            if let Some(broker) = &shared.broker {
                if let PermissionSwitch::ConfigOption { id, .. } = broker.permission_switch() {
                    for opt in opts {
                        if opt.id.to_string() == id {
                            if let SessionConfigKind::Select(sel) = &opt.kind {
                                mode = Some(sel.current_value.to_string());
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
    *shared.current_mode.lock().unwrap() = mode;
}

pub(super) fn record_update_for_permissions(
    shared: &Arc<Shared>,
    update: &SessionUpdate,
    cx: &ConnectionTo<Agent>,
) {
    match update {
        SessionUpdate::ToolCall(tc) => {
            if let Some(broker) = &shared.broker {
                broker.record_tool_kind(&tc.tool_call_id.to_string(), map_acp_tool_kind(&tc.kind));
            }
        }
        SessionUpdate::ToolCallUpdate(tcu) => {
            if let Some(kind) = tcu.fields.kind.as_ref() {
                if let Some(broker) = &shared.broker {
                    broker.record_tool_kind(&tcu.tool_call_id.to_string(), map_acp_tool_kind(kind));
                }
            }
        }
        SessionUpdate::CurrentModeUpdate(CurrentModeUpdate {
            current_mode_id, ..
        }) => {
            let mode_str = current_mode_id.to_string();
            *shared.current_mode.lock().unwrap() = Some(mode_str.clone());
            let Some(broker) = shared.broker.clone() else {
                return;
            };
            let PermissionSwitch::ConfigOption { id, ask_values, .. } = broker.permission_switch()
            else {
                return;
            };
            if ask_values.contains(&mode_str.as_str()) {
                return;
            }
            let Some(&target) = ask_values.first() else {
                return;
            };
            let cx2 = cx.clone();
            let shared2 = Arc::clone(shared);
            let _ = cx.spawn(async move {
                // Drift is checked against the LIVE level, not the level the
                // connection was set up for.
                if broker.live_level().await != vst_types::PermissionLevel::Ask {
                    return Ok(());
                }
                let res = tokio::time::timeout(
                    SET_CONFIG_OPTION_TIMEOUT,
                    do_set_config_option(&cx2, &shared2, id, target),
                )
                .await;
                match res {
                    Ok(Ok(())) => {
                        *shared2.current_mode.lock().unwrap() = Some(target.to_string());
                    }
                    Ok(Err(e)) => {
                        tracing::error!(error = %e, "permission mode drift reset failed; cancelling turn");
                        do_cancel(&cx2, &shared2);
                    }
                    Err(_) => {
                        tracing::error!("permission mode drift reset timed out; cancelling turn");
                        do_cancel(&cx2, &shared2);
                    }
                }
                Ok(())
            });
        }
        _ => {}
    }
}
